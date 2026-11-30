import type { BepFileInfo } from "../core/protocol/bep.js";
import { RemoteFs } from "../core/model/remoteFs.js";
import type { FileDownloadSink } from "../transfer/stream.js";
import { planReplicaMerge, replicaContentSignature } from "./replicaMerge.js";
import { compareVersionVectors } from "./folderSync.js";
import type { ReplicaBlockReader, ReplicaIndex, ReplicaSource } from "./replicaIndex.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";
import { CaseCollisionError, caseCollisionPairs, caseCollisionPairsBetween,
  uniqueCaseCollisions, type CaseSensitivity } from "./pathCaseCollisions.js";

export interface ReplicaDestination extends ReplicaSource {
  createSink: (file: BepFileInfo) => Promise<FileDownloadSink>;
  archive: (path: string) => Promise<void>;
  makeDirectory: (path: string) => Promise<void>;
  remove: (path: string, directory: boolean) => Promise<void>;
  saveIndex: (index: ReplicaIndex) => Promise<void>;
  /** Flush changed bytes and namespace entries before publishing the completed version. */
  flushChanges: (paths: readonly string[]) => Promise<void>;
}

const normalizeInfo = (file: BepFileInfo): BepFileInfo => {
  assertReplicaPath(file.name);
  if (isInternalReplicaPath(file.name)) throw new Error("Internal replica path in remote update.");
  const type = Number(file.type ?? 0);
  const size = Number(file.size ?? 0);
  if ((type !== 0 && type !== 1) || !Number.isSafeInteger(size) || size < 0) throw new Error("Unsupported replica entry.");
  return { name: file.name, type, size, deleted: !!file.deleted, invalid: !!file.invalid,
    permissions: file.permissions, no_permissions: file.no_permissions,
    modified_by: file.modified_by, block_size: Number(file.block_size ?? 0),
    modified_s: Number(file.modified_s ?? 0), modified_ns: Number(file.modified_ns ?? 0),
    version: { counters: file.version?.counters?.map(counter => ({ id: String(counter.id), value: String(counter.value) })) ?? [] },
    blocks: (file.blocks ?? []).map(block => ({ offset: Number(block.offset), size: Number(block.size), hash: block.hash })),
  };
};

export async function receiveReplicaFiles(
  folderId: string,
  previous: ReplicaIndex,
  remoteFiles: BepFileInfo[],
  storage: ReplicaDestination,
  request: ReplicaBlockReader,
  hash: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>,
  coalesceReadRanges = false,
  restoreEvicted = false,
  caseSensitivity?: CaseSensitivity,
): Promise<boolean> {
  const files = remoteFiles.map(normalizeInfo).sort((a, b) => {
    if (!!a.deleted !== !!b.deleted) return a.deleted ? 1 : -1;
    return a.deleted ? b.name.length - a.name.length : a.name.length - b.name.length;
  });
  if (caseSensitivity === "insensitive") {
    // Plan the whole batch before the first write. Conflict names are derived
    // from the same merge rule that execution will use.
    const localEntries = (await storage.listEntries())
      .map(entry => entry.path).filter(path => !isInternalReplicaPath(path));
    const indexPath = Object.keys(previous.files).filter(path => !isInternalReplicaPath(path));
    const incoming = files.filter(remote => !isInternalReplicaPath(remote.name)).map(remote => remote.name);
    const conflicts: string[] = [];
    for (const remote of files) {
      if (remote.invalid && !remote.deleted) continue;
      const plan = planReplicaMerge(previous.files[remote.name]?.info, remote);
      if (plan.conflict) {
        if (plan.conflict.type === 1) throw new Error("Directory conflict requires resolution.");
        conflicts.push(plan.conflict.name);
      }
    }
    const projected = [...incoming, ...conflicts];
    const collisions = uniqueCaseCollisions([
      ...caseCollisionPairs(localEntries),
      ...caseCollisionPairs(indexPath),
      ...caseCollisionPairs(projected),
      ...caseCollisionPairsBetween(localEntries, indexPath),
      ...caseCollisionPairsBetween(localEntries, projected),
      ...caseCollisionPairsBetween(indexPath, projected),
    ]);
    if (collisions.length) {
      throw new CaseCollisionError("Incoming update contains case-insensitive paths", collisions);
    }
  }
  const index: ReplicaIndex = { ...previous, files: Object.assign(Object.create(null), previous.files) };
  let changed = false;
  const install = async (info: BepFileInfo, sourceInfo: BepFileInfo, source: "local" | "remote") => {
    const old = index.files[info.name];
    const checkLocal = async () => {
      const entry = (await storage.listEntries()).find(entry => entry.path === info.name);
      if (entry?.revision !== (old?.cacheEvicted || old?.info.deleted ? undefined : old?.revision)) throw new Error("Local replica changed during receive.");
    };
    await checkLocal();
    if (info.deleted) {
      index.pending = info;
      await storage.saveIndex(index);
      if (old && !old.info.deleted) {
        if (old.info.type !== 1 && !old.cacheEvicted) await storage.archive(info.name);
        await checkLocal();
        if (!old.cacheEvicted) await storage.remove(info.name, old.info.type === 1);
      }
    } else if (info.type === 1) {
      index.pending = info;
      await storage.saveIndex(index);
      await storage.makeDirectory(info.name);
    } else {
      const sink = await storage.createSink(info);
      const view = new RemoteFs(new Map([[folderId, { id: folderId, label: folderId, readOnly: false,
        advertisedDevices: [], encrypted: false, needsPassword: false, indexReceived: true,
        files: new Map([[info.name, { indexFile: info }]]),
      }]]), (_folder, _name, offset, size, options) => source === "remote"
        ? request(sourceInfo.name, offset, size, options?.hash) : storage.readRange(sourceInfo.name, offset, size),
      async () => {}, () => {}, undefined, undefined, undefined, undefined, hash,
      undefined, undefined, new Set(), coalesceReadRanges);
      try {
        await view.readFileToSink(folderId, info.name, { ...sink, commit: async () => {
          await checkLocal();
          if (old && !old.info.deleted && !old.cacheEvicted) await storage.archive(info.name);
          await checkLocal();
          index.pending = info;
          await storage.saveIndex(index);
          await checkLocal();
          await sink.commit();
        } });
      } catch (error) { await sink.abort(error); throw error; }
    }
    await storage.flushChanges([info.name]);
    const entry = (await storage.listEntries()).find(entry => entry.path === info.name);
    index.files[info.name] = { revision: entry?.revision ?? "deleted", info: { ...info, sequence: ++index.sequence } };
    delete index.pending;
    await storage.saveIndex(index);
    changed = true;
  };
  for (const remote of files) {
    // A peer may withdraw cached bytes and advertise the same version as
    // invalid/unavailable. This is not a deletion or a merge candidate.
    if (remote.invalid && !remote.deleted) continue;
    const record = index.files[remote.name];
    const local = record?.info;
    const plan = planReplicaMerge(local, remote);
    if (restoreEvicted && plan.action === "keep" && record?.cacheEvicted && !remote.deleted &&
      compareVersionVectors(local?.version, remote.version) === "equal" &&
      replicaContentSignature(local!) === replicaContentSignature(remote)) {
      // Fetch matching bytes from an authenticated peer without advancing the
      // file version: withdrawal was not a deletion or content change.
      await install(remote, remote, "remote");
      continue;
    }
    if (!restoreEvicted && record?.cacheEvicted && !remote.deleted) {
      // A remote index refresh must never cause a discarded manual download
      // to be fetched again. Track an accepted newer version as unavailable.
      if (plan.action === "receive" && plan.source === "remote") {
        index.files[remote.name] = { ...record, revision: "deleted", cacheEvicted: true,
          info: { ...remote, sequence: ++index.sequence } };
        await storage.saveIndex(index);
        changed = true;
      }
      continue;
    }
    if (plan.action === "keep") continue;
    if (plan.conflict) {
      if (plan.conflict.type === 1) throw new Error("Directory conflict requires resolution.");
      const loser = plan.source === "local" ? remote : local!;
      const existing = index.files[plan.conflict.name]?.info;
      if (!existing || planReplicaMerge(existing, plan.conflict).action !== "keep") {
        await install(plan.conflict, loser, plan.source === "local" ? "remote" : "local");
      }
    }
    if (plan.source === "local") {
      index.files[remote.name] = { ...index.files[remote.name], info: { ...plan.winner, sequence: ++index.sequence } };
      await storage.saveIndex(index);
      changed = true;
    } else await install(plan.winner, remote, "remote");
  }
  return changed;
}

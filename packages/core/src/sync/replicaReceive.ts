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
  // A missing permissions field means mode 0 on the wire. Do not store or
  // re-advertise that; use the receiver's default instead.
  const hadPermissions = typeof file.permissions === "number" && file.permissions !== 0;
  const permissions = hadPermissions ? file.permissions! : type === 1 ? 0o755 : 0o644;
  const noPermissions = file.no_permissions ?? !hadPermissions;
  return { name: file.name, type, size, deleted: !!file.deleted, invalid: !!file.invalid,
    permissions, no_permissions: noPermissions,
    modified_by: file.modified_by, block_size: Number(file.block_size ?? 0),
    modified_s: Number(file.modified_s ?? 0), modified_ns: Number(file.modified_ns ?? 0),
    version: { counters: file.version?.counters?.map(counter => ({ id: String(counter.id), value: String(counter.value) })) ?? [] },
    blocks: (file.blocks ?? []).map(block => ({ offset: Number(block.offset), size: Number(block.size), hash: block.hash })),
  };
};

/** Independent files may download together, but index commits stay ordered. */
const SMALL_FILE_CONCURRENCY = 12;
const MEDIUM_FILE_CONCURRENCY = 6;
const LARGE_FILE_CONCURRENCY = 3;
const MEDIUM_FILE_THRESHOLD_BYTES = 1024 * 1024;
const LARGE_FILE_THRESHOLD_BYTES = 4 * 1024 * 1024;
const BLOCK_REQUEST_CONCURRENCY = 12;
const LARGE_FILE_STAGGER_MS = 200;
const delayMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const createLimit = (limit: number) => {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>(resolve => waiters.push(resolve));
    else active++;
    try {
      return await work();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
};

const createSerial = () => {
  let tail = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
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
  const commit = createSerial();
  const blockLimit = createLimit(BLOCK_REQUEST_CONCURRENCY);
  const controller = new AbortController();

  const statEntry = storage.statEntry ??
    (async (path: string) => (await storage.listEntries()).find(entry => entry.path === path) ?? null);
  const localCheck = (info: BepFileInfo, old: ReplicaIndex["files"][string] | undefined) => async () => {
    const entry = await statEntry(info.name);
    if (entry?.revision !== (old?.cacheEvicted || old?.info.deleted ? undefined : old?.revision)) {
      throw new Error("Local replica changed during receive.");
    }
  };

  const completedPaths = new Set<string>();
  const finish = async (info: BepFileInfo, defer = false) => {
    if (!defer) await storage.flushChanges([info.name]);
    const entry = await statEntry(info.name);
    index.files[info.name] = { revision: entry?.revision ?? "deleted",
      info: { ...info, sequence: ++index.sequence } };
    changed = true;
    if (defer) {
      completedPaths.add(info.name);
      return;
    }
    delete index.pending;
    await storage.saveIndex(index);
  };

  const installMetadata = async (info: BepFileInfo) => {
    if (!info.deleted && info.type !== 1) throw new Error("Metadata install requires a deletion or directory.");
    const old = index.files[info.name];
    const checkLocal = localCheck(info, old);
    await commit(async () => {
      controller.signal.throwIfAborted();
      await checkLocal();
      if (info.deleted) {
        index.pending = info;
        await storage.saveIndex(index);
        if (old && !old.info.deleted) {
          if (old.info.type !== 1 && !old.cacheEvicted) await storage.archive(info.name);
          await checkLocal();
          if (!old.cacheEvicted) await storage.remove(info.name, old.info.type === 1);
        }
      } else {
        index.pending = info;
        await storage.saveIndex(index);
        await storage.makeDirectory(info.name);
      }
      await finish(info);
    });
  };

  const installFile = async (info: BepFileInfo, sourceInfo: BepFileInfo, source: "local" | "remote",
    blockConcurrency: number) => {
    controller.signal.throwIfAborted();
    const old = index.files[info.name];
    const checkLocal = localCheck(info, old);
    await checkLocal();
    const sink = await storage.createSink(info);
    const requestBlock = (_folder: string, _name: string, offset: number, size: number,
      options?: { hash?: Uint8Array }) => {
      controller.signal.throwIfAborted();
      return source === "remote"
        ? blockLimit(() => request(sourceInfo.name, offset, size, options?.hash))
        : storage.readRange(sourceInfo.name, offset, size);
    };
    const view = new RemoteFs(new Map([[folderId, { id: folderId, label: folderId, readOnly: false,
      advertisedDevices: [], encrypted: false, needsPassword: false, indexReceived: true,
      files: new Map([[info.name, { indexFile: info }]]),
    }]]), requestBlock,
    async () => {}, () => {}, undefined, undefined, undefined, undefined, hash,
    undefined, undefined, new Set(), coalesceReadRanges, blockConcurrency);
    try {
      await view.readFileToSink(folderId, info.name, { ...sink, commit: () => commit(async () => {
        controller.signal.throwIfAborted();
        await checkLocal();
        if (old && !old.info.deleted && !old.cacheEvicted) await storage.archive(info.name);
        await checkLocal();
        await sink.commit();
        await finish(info, true);
      }) });
    } catch (error) {
      await Promise.resolve(sink.abort(error)).catch(() => undefined);
      throw error;
    }
  };

  const fileTasks: Array<{ info: BepFileInfo; sourceInfo: BepFileInfo; source: "local" | "remote" }> = [];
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
      if (remote.deleted || remote.type === 1) await installMetadata(remote);
      else fileTasks.push({ info: remote, sourceInfo: remote, source: "remote" });
      continue;
    }
    if (!restoreEvicted && record?.cacheEvicted && !remote.deleted) {
      // A remote index refresh must never cause a discarded manual download
      // to be fetched again. Track an accepted newer version as unavailable.
      if (plan.action === "receive" && plan.source === "remote") {
        await commit(async () => {
          index.files[remote.name] = { ...record, revision: "deleted", cacheEvicted: true,
            info: { ...remote, sequence: ++index.sequence } };
          await storage.saveIndex(index);
          changed = true;
        });
      }
      continue;
    }
    if (plan.action === "keep") continue;
    if (plan.conflict) {
      if (plan.conflict.type === 1) throw new Error("Directory conflict requires resolution.");
      const loser = plan.source === "local" ? remote : local!;
      const existing = index.files[plan.conflict.name]?.info;
      if (!existing || planReplicaMerge(existing, plan.conflict).action !== "keep") {
        fileTasks.push({ info: plan.conflict, sourceInfo: loser,
          source: plan.source === "local" ? "remote" : "local" });
      }
    }
    if (plan.source === "local") {
      await commit(async () => {
        index.files[remote.name] = { ...index.files[remote.name],
          info: { ...plan.winner, sequence: ++index.sequence } };
        await storage.saveIndex(index);
        changed = true;
      });
    } else if (plan.winner.deleted || plan.winner.type === 1) await installMetadata(plan.winner);
    else fileTasks.push({ info: plan.winner, sourceInfo: remote, source: "remote" });
  }

  if (fileTasks.length > 0) {
    await commit(async () => {
      index.pendingBatch = fileTasks.map(task => task.info);
      await storage.saveIndex(index);
    });
  }

  let failure: unknown;
  const runPool = async (tasks: typeof fileTasks, concurrency: number, blockConcurrency: number,
    staggerMs = 0) => {
    const queue = [...tasks];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async (_, workerIndex) => {
      if (staggerMs > 0 && workerIndex > 0) await delayMs(workerIndex * staggerMs);
      for (;;) {
        if (controller.signal.aborted) return;
        const task = queue.shift();
        if (!task) return;
        try {
          await installFile(task.info, task.sourceInfo, task.source, blockConcurrency);
        } catch (error) {
          failure ??= error;
          controller.abort();
          return;
        }
      }
    });
    await Promise.all(workers);
  };
  const sizeOf = (task: typeof fileTasks[number]) => Number(task.info.size ?? 0);
  await Promise.all([
    runPool(fileTasks.filter(task => sizeOf(task) >= LARGE_FILE_THRESHOLD_BYTES),
      LARGE_FILE_CONCURRENCY, Math.max(2, Math.floor(BLOCK_REQUEST_CONCURRENCY / LARGE_FILE_CONCURRENCY)),
      LARGE_FILE_STAGGER_MS),
    runPool(fileTasks.filter(task => sizeOf(task) >= MEDIUM_FILE_THRESHOLD_BYTES &&
      sizeOf(task) < LARGE_FILE_THRESHOLD_BYTES),
      MEDIUM_FILE_CONCURRENCY, Math.max(2, Math.floor(BLOCK_REQUEST_CONCURRENCY / MEDIUM_FILE_CONCURRENCY))),
    runPool(fileTasks.filter(task => sizeOf(task) < MEDIUM_FILE_THRESHOLD_BYTES),
      SMALL_FILE_CONCURRENCY, Math.max(2, Math.floor(BLOCK_REQUEST_CONCURRENCY / SMALL_FILE_CONCURRENCY))),
  ]);
  if (failure) {
    // A rejected transfer must not leave a durable pending version that a
    // later scan could adopt from matching old bytes. Completed files remain
    // published; the failed batch intent is withdrawn before rethrowing.
    await commit(async () => {
      index.pendingBatch = undefined;
      await storage.saveIndex(index);
    }).catch(() => undefined);
    throw failure;
  }
  if (fileTasks.length > 0) {
    await storage.flushChanges([...completedPaths]);
    await commit(async () => {
      index.pendingBatch = undefined;
      await storage.saveIndex(index);
    });
  }
  return changed;
}

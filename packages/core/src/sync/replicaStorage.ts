import type { BepFileInfo } from "../core/protocol/bep.js";
import { hashReplicaEntry, readReplicaBlock, scanReplicaIndex, type LocalReplicaEdit, type ReplicaBlockReader, type ReplicaIndex } from "./replicaIndex.js";
import { receiveReplicaFiles, type ReplicaDestination } from "./replicaReceive.js";
import { advanceVersionVector, compareConcurrentVersionCounters } from "../core/protocol/versionVector.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";
import { compareVersionVectors } from "./folderSync.js";
import { planReplicaMerge } from "./replicaMerge.js";
import { equalHash, validateBlockPlan } from "../transfer/blockReuse.js";
import { CaseCollisionError, type CaseSensitivity } from "./pathCaseCollisions.js";

export interface ReplicaStorage extends ReplicaDestination {
  loadIndex: () => Promise<ReplicaIndex | null>;
  withLock: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Native plaintext backends must report this; encrypted virtual storage is sensitive. */
  caseSensitivity?: CaseSensitivity;
  caseSensitivityAssumed?: boolean;
}

/** One owner for replica transactions, independent of native storage mechanics. */
export function createFolderReplica(
  storage: ReplicaStorage,
  deviceCounterId: string,
  hash: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>,
) {
  const scan = async () => {
    const previous = await storage.loadIndex();
    // Complete a previously journaled eviction on restart. If ciphertext
    // changed after withdrawal, fail closed instead of deleting local edits.
    if (previous && Object.values(previous.files).some(entry => entry.cacheEvicted)) {
      const present = new Map((await storage.listEntries()).map(entry => [entry.path, entry]));
      for (const [path, entry] of Object.entries(previous.files)) {
        if (!entry.cacheEvicted || !present.has(path) ||
            (previous.pending?.name === path && !previous.pending.deleted)) continue;
        const actual = present.get(path)!;
        if (actual.type !== "file" || actual.revision !== entry.revision) {
          throw new Error("Interrupted cache eviction found changed bytes; recovery required.");
        }
        await storage.remove(path, false);
        await storage.flushChanges([path]);
      }
    }
    const index = await scanReplicaIndex(storage, deviceCounterId, previous, hash, undefined,
      storage.caseSensitivity);
    if (previous?.pending) await storage.flushChanges([previous.pending.name]);
    await storage.saveIndex(index);
    return index;
  };
  const visibleInfo = (entry: ReplicaIndex["files"][string]): BepFileInfo =>
    entry.cacheEvicted ? { ...entry.info, invalid: true } : entry.info;
  return {
    edit: (edit: LocalReplicaEdit) => storage.withLock(async () => {
      assertReplicaPath(edit.path);
      if (isInternalReplicaPath(edit.path)) throw new Error("Internal replica path cannot be edited.");
      if ((edit.method === "write" && (!Number.isSafeInteger(edit.source.size) || edit.source.size < 0)) ||
        !Number.isSafeInteger(edit.modifiedMs) || edit.modifiedMs < 0) throw new Error("Invalid local file metadata.");
      const index = await scan();
      const old = index.files[edit.path]?.info;
      if (edit.expectedVersion === null ? !!old : !old ||
        compareConcurrentVersionCounters(old.version ?? {}, edit.expectedVersion) !== 0) {
        throw new Error("Replica file changed since editing began.");
      }
      const parent = edit.path.slice(0, edit.path.lastIndexOf("/") + 1).replace(/\/$/, "");
      if (edit.method !== "delete" && parent && (!index.files[parent] || index.files[parent].info.deleted || index.files[parent].info.type !== 1)) {
        const caseParent = storage.caseSensitivity === "insensitive"
          ? Object.entries(index.files).find(([name, entry]) => name.toLowerCase() === parent.toLowerCase() &&
            !entry.info.deleted && entry.info.type === 1)?.[0]
          : undefined;
        if (caseParent && caseParent !== parent) {
          throw new CaseCollisionError("Local edit contains case-insensitive paths",
            [{ left: parent, right: caseParent }]);
        }
        throw new Error("Local file parent directory is unavailable.");
      }
      const info: BepFileInfo = { name: edit.path, type: 0, size: 0, blocks: [],
        modified_s: Math.floor(edit.modifiedMs / 1000), modified_ns: (edit.modifiedMs % 1000) * 1000000,
        permissions: old?.permissions ?? 0o600, no_permissions: old?.no_permissions,
        modified_by: deviceCounterId, block_size: 131072,
        version: advanceVersionVector(old?.version, deviceCounterId) };
      switch (edit.method) {
        case "write": {
          if (old && !old.deleted && old.type === 1) throw new Error("Cannot replace a directory with a file.");
          info.size = edit.source.size;
          if (edit.blocks) {
            validateBlockPlan(edit.blocks, edit.source.size);
            info.blocks = edit.blocks.map(block => ({ ...block, hash: block.hash.slice() }));
          } else {
            info.blocks = await hashReplicaEntry({ path: edit.path, type: "file", size: edit.source.size,
              modifiedMs: edit.modifiedMs, revision: "local-edit" },
            { readRange: (_path, offset, size) => edit.source.readRange(offset, size) }, hash);
          }
          break;
        }
        case "mkdir":
          if (old && !old.deleted) throw new Error("Local entry already exists.");
          info.type = 1; info.permissions = 0o700;
          break;
        case "delete":
          if (!old || old.deleted) throw new Error("Local entry is unavailable.");
          if (old.type === 1 && Object.values(index.files).some(entry =>
            !entry.info.deleted && entry.info.name.startsWith(edit.path + "/"))) throw new Error("Directory is not empty.");
          info.type = old.type; info.deleted = true;
          break;
        default: throw new Error("Unsupported local edit method.");
      }
      await receiveReplicaFiles(edit.folderId, index, [info], storage,
        (_path, offset, size) => {
          if (edit.method !== "write") throw new Error("Metadata edit must not request file contents.");
          return edit.source.readRange(offset, size);
        }, hash, edit.method === "write", false, storage.caseSensitivity);
      return (await storage.loadIndex())!.files[edit.path].info;
    }),
    evictCachedFile: (path: string, expectedVersion: BepFileInfo["version"]) => storage.withLock(async () => {
      assertReplicaPath(path);
      if (isInternalReplicaPath(path) || !expectedVersion) throw new Error("Invalid cache eviction target.");
      const index = await scan(), current = index.files[path];
      if (!current || current.info.deleted || current.info.invalid ||
          Number(current.info.type ?? 0) !== 0 ||
          compareConcurrentVersionCounters(current.info.version ?? {}, expectedVersion) !== 0) {
        throw new Error("Cached file changed before eviction.");
      }
      const physical = (await storage.listEntries()).find(entry => entry.path === path);
      if (!physical) {
        if (current.cacheEvicted) return false;
        throw new Error("Cached file disappeared before eviction.");
      }
      if (physical.type !== "file" || physical.revision !== current.revision) {
        throw new Error("Cached file changed before eviction.");
      }
      if (!current.cacheEvicted) {
        const next: ReplicaIndex = { ...index, sequence: index.sequence + 1,
          files: { ...index.files, [path]: { ...current, cacheEvicted: true,
            info: { ...current.info, sequence: index.sequence + 1 } } } };
        // Durable withdrawal FIRST, physical unlink second. A crash in between
        // can leave extra bytes, never an undeclared remote deletion.
        await storage.saveIndex(next);
      }
      await storage.remove(path, false);
      await storage.flushChanges([path]);
      return true;
    }),
    publishedFiles: async () => Object.values((await storage.loadIndex())?.files ?? {}).map(visibleInfo),
    hasPendingPublication: async () => (await storage.loadIndex())?.pending !== undefined,
    readCapturedBlock: async (path: string, offset: number, size: number, expectedHash?: Uint8Array) => {
      // A local reader holds an authenticated descriptor from a committed index.
      // Read the ciphertext directly rather than reloading the complete index
      // for every block. A changed path can still resolve to a conflict copy.
      assertReplicaPath(path);
      if (isInternalReplicaPath(path) || !expectedHash || expectedHash.length !== 32)
        throw new Error("Invalid captured block.");
      const current = (await storage.loadIndex())?.files[path];
      if (current?.cacheEvicted) throw new Error("Evicted replica has no locally available blocks.");
      const data = await storage.readRange(path, offset, size).catch(() => undefined);
      if (data) {
        if (data.length === size && equalHash(await hash(data), expectedHash)) return data;
        data.fill(0);
      }
      return readReplicaBlock(await storage.loadIndex(), storage.readRange, { path, offset, size, hash: expectedHash }, hash);
    },
    scan: () => storage.withLock(async () => Object.values((await scan()).files).map(visibleInfo)),
    receive: (folderId: string, files: BepFileInfo[], request: ReplicaBlockReader) => storage.withLock(async () =>
      receiveReplicaFiles(folderId, await scan(), files, storage, request, hash, false, false,
        storage.caseSensitivity)),
    rehydrateCachedFile: (folderId: string, file: BepFileInfo, request: ReplicaBlockReader) =>
      storage.withLock(async () => {
        assertReplicaPath(file.name);
        const index = await scan(), record = index.files[file.name];
        if (!record?.cacheEvicted || file.deleted || file.invalid ||
            compareVersionVectors(record.info.version, file.version) !== "equal" ||
            planReplicaMerge(record.info, file).action !== "keep") {
          throw new Error("Requested cache restore is not the previously withdrawn file.");
        }
        return receiveReplicaFiles(folderId, index, [file], storage, request, hash, false, true,
          storage.caseSensitivity);
      }),
    // Serving blocks must not wait on a receive lock: both peers may pull concurrently.
    readBlock: async (path: string, offset: number, size: number, expectedHash?: Uint8Array) =>
      readReplicaBlock(await storage.loadIndex(), storage.readRange, { path, offset, size, hash: expectedHash }, hash),
  };
}

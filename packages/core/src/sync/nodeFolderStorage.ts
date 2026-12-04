import { copyFile, lstat, open, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import type { FileEntry } from "../core/model/remoteFs.js";
import { digestRanges } from "../transfer/nodeStorage.js";
import { fingerprintForBlocks, type RangeDigest } from "../transfer/blockReuse.js";
import type { ReplicaEntry } from "./replicaIndex.js";
import { isInternalReplicaPath } from "./replicaPaths.js";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createNodeMetadataStorage } from "./nodeMetadataStorage.js";
import { initializeNodeMarker, readLegacyMetadata } from "./nodeReplicaMetadata.js";
import {
  planVersionRemovals,
  type FolderSyncBaseline,
  type FolderSyncPolicy,
  type FolderSyncStorage,
  type LocalSyncFile,
} from "./folderSync.js";

export interface NodeFolderSyncStorageOptions {
  stateRoot?: string;
  /** Legacy JSON location, imported once into SQLite. */
  statePath?: string;
  versionRoot?: string;
  trashRoot?: string;
}

export interface NodeFolderSyncStorage extends FolderSyncStorage {
  metadata: Awaited<ReturnType<typeof createNodeMetadataStorage>>;
  checkHealth: () => Promise<void>;
  listVersions: (relativePath?: string) => Promise<Array<{ archivePath: string; path: string; modifiedMs: number }>>;
  restoreVersion: (archivePath: string, targetPath?: string) => Promise<void>;
}

function decodeBaselineRecords(records: { id: string; value: Uint8Array }[]): FolderSyncBaseline | null {
  if (!records.length) return null;
  if (!records.some(record => record.id === "header" && new TextDecoder().decode(record.value) === "1")) throw new Error("Folder baseline header missing or invalid.");
  const files = Object.fromEntries(records.filter(record => record.id !== "header").map(record => {
    if (!record.id.startsWith("file/")) throw new Error("Invalid folder baseline key.");
    return [safePath(record.id.slice(5)), JSON.parse(new TextDecoder().decode(record.value))];
  }));
  return { format: 1, files };
}

function baselineRecords(state: FolderSyncBaseline) {
  if (state?.format !== 1 || !state.files || typeof state.files !== "object" || Array.isArray(state.files)) throw new Error("Invalid folder baseline.");
  return [{ id: "header", value: new TextEncoder().encode("1") }, ...Object.entries(state.files)
    .map(([name, value]) => ({ id: `file/${safePath(name)}`, value: new TextEncoder().encode(JSON.stringify(value)) }))];
}

const normalizePath = (value: string): string => value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");

export const safePath = (value: string): string => {
  const normalized = normalizePath(value);
  if (!normalized || normalized.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Folder sync paths must stay inside the selected root.");
  }
  return normalized;
};

export const assertNoSymlinks = async (root: string, target: string): Promise<void> => {
  const relative = path.relative(root, target);
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) throw new Error("Path is outside the selected root.");
  let current = root;
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error("Folder storage refuses symlink paths.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
};

export const metadataKey = (entry: Awaited<ReturnType<typeof stat>>) => `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`;

const fingerprintFile = async (absolute: string, size: number, blocks?: FileEntry["blocks"]) => {
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const ranges = blocks ?? Array.from({ length: Math.ceil(size / 131072) }, (_, i) => ({ offset: i * 131072, size: Math.min(131072, size - i * 131072) }));
    const digests: RangeDigest[] = [];
    for (let start = 0; start < ranges.length; start += 256) {
      digests.push(...await digestRanges(file, ranges.slice(start, start + 256), false));
    }
    return digests.length ? fingerprintForBlocks(digests, size) : `empty:${size}`;
  } finally { await file.close(); }
};

export const listNodeReplicaEntries = async (root: string, directory: string, stateName: string): Promise<ReplicaEntry[]> => {
  const absolute = path.join(root, directory);
  await assertNoSymlinks(root, absolute);
  const entries = await readdir(absolute, { withFileTypes: true });
  const files: ReplicaEntry[] = [];
  for (const entry of entries) {
    const relative = normalizePath(directory ? `${directory}/${entry.name}` : entry.name);
    if (entry.name === stateName || isInternalReplicaPath(relative)) continue;
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const metadata = await lstat(path.join(root, relative));
    if (metadata.isSymbolicLink()) throw new Error("Folder storage refuses symlink paths.");
    files.push({ path: relative, type: entry.isDirectory() ? "directory" : "file",
      size: entry.isDirectory() ? 0 : metadata.size, modifiedMs: metadata.mtimeMs, revision: metadataKey(metadata) });
    if (entry.isDirectory()) {
      files.push(...await listNodeReplicaEntries(root, relative, stateName));
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
};

const listDirectory = async (root: string, directory: string, stateName: string, remote: readonly FileEntry[], cache: Map<string, { key: string; fingerprint: string; layout?: string; remoteFingerprint?: string }>): Promise<LocalSyncFile[]> => {
  const files: LocalSyncFile[] = [];
  for (const entry of await listNodeReplicaEntries(root, directory, stateName)) {
    if (entry.type !== "file") continue;
    const relative = entry.path;
    const absolutePath = path.join(root, relative);
    const metadata = await stat(absolutePath);
    const key = metadataKey(metadata);
    let cached = cache.get(relative);
    if (cached?.key !== key) {
      cached = { key, fingerprint: await fingerprintFile(absolutePath, metadata.size) };
      cache.set(relative, cached);
    }
    const counterpart = remote.find(file => file.path === relative && !file.deleted && file.size === metadata.size);
    const layout = counterpart?.blocks?.map(block => `${block.offset}:${block.size}`).join("|");
    if (counterpart?.blocks && cached.layout !== layout) {
      cached.remoteFingerprint = await fingerprintFile(absolutePath, metadata.size, counterpart.blocks);
      cached.layout = layout;
    }
    if (metadataKey(await stat(absolutePath)) !== key) throw new Error("Local file changed during hashing.");
    files.push({
      path: relative,
      size: metadata.size,
      modifiedMs: metadata.mtimeMs,
      fingerprint: cached.fingerprint,
      matchesRemote: counterpart?.fingerprint != null && (cached.remoteFingerprint ?? cached.fingerprint) === counterpart.fingerprint,
    });
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
};

const archiveName = (relativePath: string, nowMs: number): string => {
  const stamp = new Date(nowMs).toISOString().replaceAll(/[^0-9]/g, "").slice(0, 17);
  return `${relativePath}.${stamp}`;
};

const pruneVersions = async (root: string, relativePath: string, policy: FolderSyncPolicy, nowMs: number): Promise<void> => {
  const directory = path.dirname(relativePath);
  const name = path.basename(relativePath);
  const archiveDirectory = path.join(root, directory === "." ? "" : directory);
  await assertNoSymlinks(root, archiveDirectory);
  let entries;
  try {
    entries = await readdir(archiveDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const matches = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(`${name}.`) && /^\d{17}$/.test(entry.name.slice(name.length + 1)))
    .sort((left, right) => right.name.localeCompare(left.name));
  const versions = matches.map(entry => {
    const stamp = entry.name.slice(name.length + 1);
    return { id: entry.name, createdMs: Date.UTC(+stamp.slice(0,4), +stamp.slice(4,6)-1,
      +stamp.slice(6,8), +stamp.slice(8,10), +stamp.slice(10,12), +stamp.slice(12,14), +stamp.slice(14)) };
  });
  for (const name of planVersionRemovals(versions, policy, nowMs)) {
    await rm(path.join(archiveDirectory, name));
  }
};

export const createNodeFolderSyncStorage = async (
  rootPath: string,
  options: NodeFolderSyncStorageOptions = {},
): Promise<NodeFolderSyncStorage> => {
  const root = path.resolve(rootPath);
  await assertNoSymlinks(path.parse(root).root, root);
  await mkdir(root, { recursive: true });
  const statePath = path.resolve(options.statePath ?? path.join(root, ".syncpeer-folder-state.json"));
  const metadata = await createNodeMetadataStorage(root, options.stateRoot);
  const checkHealth = await initializeNodeMarker(root, metadata);
  const versionRoot = path.resolve(options.versionRoot ?? path.join(root, ".stversions"));
  const trashRoot = path.resolve(options.trashRoot ?? path.join(root, ".syncpeer-trash"));
  const cache = new Map<string, { key: string; fingerprint: string; layout?: string; remoteFingerprint?: string }>();
  const writeAtomically = async (target: string, bytes: Uint8Array): Promise<void> => {
    await assertNoSymlinks(root, target);
    const identity = async () => {
      try { return metadataKey(await lstat(target)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    };
    const before = await identity();
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.syncpeer-write-${process.pid}-${Date.now()}`;
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    try {
      await assertNoSymlinks(root, target);
      if (await identity() !== before) throw new Error("Local file changed before replacement.");
      await rename(temporary, target);
    }
    finally { await rm(temporary, { force: true }); }
  };
  const listVersions = async (relativePath?: string) => {
    const normalized = relativePath ? normalizePath(relativePath) : "";
    const output: Array<{ archivePath: string; path: string; modifiedMs: number }> = [];
    const walk = async (directory: string, storeRoot: string): Promise<void> => {
      await assertNoSymlinks(root, directory);
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(absolute, storeRoot);
        else if (entry.isFile()) {
          const relativeArchive = normalizePath(path.relative(root, absolute));
          const original = normalizePath(path.relative(storeRoot, absolute)).replace(/\.[0-9]{17}$/, "");
          if (!normalized || original === normalized) {
            output.push({ archivePath: relativeArchive, path: original, modifiedMs: (await stat(absolute)).mtimeMs });
          }
        }
      }
    };
    await walk(versionRoot, versionRoot);
    await walk(trashRoot, trashRoot);
    return output.sort((left, right) => right.modifiedMs - left.modifiedMs);
  };
  const restoreVersion = async (archivePath: string, targetPath?: string): Promise<void> => {
    const normalizedArchive = normalizePath(archivePath);
    const absoluteArchive = path.resolve(root, normalizedArchive);
    const allowed = [path.resolve(versionRoot), path.resolve(trashRoot)]
      .some((directory) => absoluteArchive === directory || absoluteArchive.startsWith(`${directory}${path.sep}`));
    if (!allowed) throw new Error("Archive path is outside the version store.");
    await assertNoSymlinks(root, absoluteArchive);
    await stat(absoluteArchive);
    const archiveRoot = absoluteArchive.startsWith(`${versionRoot}${path.sep}`) ? versionRoot : trashRoot;
    const relativeTarget = safePath(
      targetPath ?? path.relative(archiveRoot, absoluteArchive).replace(/\.[0-9]{17}$/, ""),
    );
    if (!relativeTarget) throw new Error("Restore target must not be empty.");
    await writeAtomically(path.join(root, relativeTarget), new Uint8Array(await readFile(absoluteArchive)));
  };
  return {
    metadata,
    checkHealth,
    listFiles: (remote = []) => listDirectory(root, "", path.basename(statePath), remote, cache),
    readFile: async (relativePath) => {
      const target = path.join(root, safePath(relativePath));
      await assertNoSymlinks(root, target);
      return new Uint8Array(await readFile(target));
    },
    writeFile: async (relativePath, bytes, modifiedMs) => {
      const normalized = safePath(relativePath);
      const target = path.join(root, normalized);
      await writeAtomically(target, bytes);
      if (Number.isFinite(modifiedMs)) {
        const date = new Date(modifiedMs!);
        await utimes(target, date, date);
      }
    },
    removeFile: async (relativePath) => {
      const target = path.join(root, safePath(relativePath));
      await assertNoSymlinks(root, target);
      await rm(target, { force: true });
    },
    archiveFile: async (relativePath, reason, policy, nowMs) => {
      if (policy.versioning === "disabled") return null;
      const normalized = safePath(relativePath);
      const source = path.join(root, normalized);
      await assertNoSymlinks(root, source);
      try {
        await stat(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const base = policy.versioning === "trash" ? trashRoot : versionRoot;
      const target = path.join(base, archiveName(normalized, nowMs));
      await assertNoSymlinks(root, target);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target, constants.COPYFILE_EXCL);
      if (policy.versioning === "simple" || policy.versioning === "staggered") {
        await pruneVersions(
          versionRoot,
          normalized,
          policy,
          nowMs,
        );
      }
      return target;
    },
    loadState: async () => {
      await checkHealth();
      let records = metadata.entries("baseline");
      const legacy = await readLegacyMetadata(statePath);
      if (legacy) {
        const parsed = JSON.parse(new TextDecoder().decode(legacy)) as FolderSyncBaseline;
        const imported = baselineRecords(parsed);
        if (records.length && !isDeepStrictEqual(decodeBaselineRecords(records), parsed)) throw new Error("Legacy folder baseline differs from SQLite.");
        if (!records.length) { records = imported; metadata.replace("baseline", records); }
      }
      if (legacy) await rm(statePath);
      return decodeBaselineRecords(records);
    },
    saveState: async (state) => {
      await checkHealth();
      metadata.replace("baseline", baselineRecords(state));
    },
    listVersions,
    restoreVersion,
    setSubscribed: async (subscribed) => {
      metadata.replace("subscription", [{ id: "active", value: new Uint8Array([Number(subscribed)]) }]);
      await rm(path.join(root, ".syncpeer-unsubscribed"), { force: true });
    },
    isSubscribed: async () => {
      const stored = metadata.entries("subscription")[0];
      if (stored) return stored.value[0] === 1;
      const legacy = await readLegacyMetadata(path.join(root, ".syncpeer-unsubscribed"));
      metadata.replace("subscription", [{ id: "active", value: new Uint8Array([Number(!legacy)]) }]);
      if (legacy) await rm(path.join(root, ".syncpeer-unsubscribed"));
      return !legacy;
    },
    withLock: async (operation) => {
      await checkHealth();
      // An older process must not run alongside the migrated storage owner.
      if (await readLegacyMetadata(path.join(root, ".syncpeer-folder-lock"))) throw new Error("Legacy folder lock exists; stop old Syncpeer processes before migration.");
      const lockPath = path.join(metadata.directory, "operation.lock");
      const deadline = Date.now() + 120000;
      let lock;
      while (!lock) {
        try { lock = await open(lockPath, "wx", 0o600); await lock.writeFile(String(process.pid)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const pid = Number(await readFile(lockPath, "utf8").catch(() => ""));
          if (Number.isSafeInteger(pid) && pid > 0) {
            try { process.kill(pid, 0); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ESRCH") {
                throw new Error("Folder lock belongs to a stopped process. Verify no sync is active before removing the metadata operation.lock.", { cause: error });
              }
            }
          }
          if (Date.now() > deadline) throw new Error("Folder is busy; wait for the active operation to finish.", { cause: error });
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
      try { return await operation(); }
      finally { await lock.close(); await rm(lockPath, { force: true }); }
    },
  };
};

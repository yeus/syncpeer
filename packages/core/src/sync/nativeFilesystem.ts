import type { ReplicaEntry } from "./replicaIndex.js";
import type { FileDownloadSink } from "../transfer/stream.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";
import { caseSensitivityReportOf } from "./pathCaseCollisions.js";

/** Byte-storage command contract; no keys or plaintext metadata cross this boundary. */
export type NativeFilesystemRequest =
  | { operation: "register"; rootPath: string; metadataPrefixes: string[]; readOnly?: boolean }
  | { operation: "release"; rootId: number }
  | { operation: "backupMetadata"; rootId: number }
  | { operation: "initializeReplica"; rootId: number; adoptExisting?: boolean }
  | { operation: "checkHealth" | "acquire" | "unlock"; rootId: number }
  | { operation: "list"; rootId: number; path: string }
  | { operation: "stat"; rootId: number; path: string }
  | { operation: "read"; rootId: number; path: string; offset: number; size: number }
  | { operation: "begin"; rootId: number; path: string; size: number }
  | { operation: "write"; writerId: number; offset: number; bytes: number[] }
  | { operation: "commit"; writerId: number; modifiedMs?: number }
  | { operation: "abort"; writerId: number }
  | { operation: "makeDirectory"; rootId: number; path: string }
  | { operation: "remove"; rootId: number; path: string; directory: boolean }
  | { operation: "removeFiles"; rootId: number; paths: string[] }
  | { operation: "copy"; rootId: number; source: string; target: string }
  | { operation: "flush"; rootId: number; paths: string[] };

export interface NativeFilesystemBinaryIo {
  read: (request: { rootId: number; path: string; offset: number; size: number }) => Promise<Uint8Array>;
  write: (request: { writerId: number; offset: number; bytes: Uint8Array }) => Promise<void>;
  readFile?: (request: { rootId: number; path: string; maxSize: number }) => Promise<Uint8Array>;
  writeFile?: (request: { rootId: number; path: string; bytes: Uint8Array }) => Promise<void>;
  readFiles?: (request: { rootId: number; paths: readonly string[]; maxTotalSize: number }) => Promise<Uint8Array[]>;
  writeFiles?: (request: { rootId: number; files: readonly { path: string; bytes: Uint8Array }[] }) => Promise<void>;
}
const unsigned = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const handle = (value: unknown): number => {
  if (!unsigned(value) || value === 0) throw new Error("Invalid native storage handle.");
  return value;
};

const nativeEntry = (value: unknown, parent: string): ReplicaEntry => {
  if (!value || typeof value !== "object") throw new Error("Invalid native directory entry.");
  const raw = value as Record<string, unknown>;
  if (typeof raw.name !== "string" || raw.name.includes("/") ||
      (raw.kind !== "file" && raw.kind !== "directory") || !unsigned(raw.size) || !unsigned(raw.modifiedMs) ||
      typeof raw.revision !== "string" || !raw.revision) throw new Error("Invalid or unsupported native directory entry.");
  assertReplicaPath(raw.name);
  return { path: parent ? `${parent}/${raw.name}` : raw.name, type: raw.kind,
    size: raw.kind === "directory" ? 0 : raw.size, modifiedMs: raw.modifiedMs, revision: raw.revision };
};

/** Adapt native handles to the shared core storage contract. */
export async function createNativeFilesystem(
  request: (request: NativeFilesystemRequest) => Promise<unknown>,
  rootPath: string,
  binary?: NativeFilesystemBinaryIo,
  options?: {
    caseSensitivity?: unknown;
    /** Inspect an existing directory without adopting, marking or writing it. */
    readOnly?: boolean;
  },
) {
  // Callers that cannot establish a capability get conservative case checks.
  const sensitivity = caseSensitivityReportOf(options?.caseSensitivity);
  // Core declares private metadata; native storage packs the opaque bytes into SQLite.
  // File content, scratch data, and archived versions continue to use file storage.
  const rootId = handle(await request({ operation: "register", rootPath, metadataPrefixes: [
    ".syncpeer-vault-record", ".syncpeer-document-folders", ".syncpeer-replica-index",
    ".syncpeer-ciphertext-index", ".syncpeer-baseline-", ".syncpeer-directory-catalog", ".syncpeer-cache-access",
    ".syncpeer-favorite-sync",
  ], ...(options?.readOnly ? { readOnly: true } : {}) }));
  const active = new Set<Promise<unknown>>();
  let closing = false;
  let closeTask: Promise<void> | undefined;
  let transaction = Promise.resolve();
  const track = <T>(task: Promise<T>) => {
    active.add(task);
    void task.then(() => active.delete(task), () => active.delete(task));
    return task;
  };
  const run = (command: NativeFilesystemRequest) => {
    if (closing) return Promise.reject(new Error("Native filesystem is closed."));
    return track(Promise.resolve().then(() => request(command)));
  };
  const runBinary = <T>(operation: () => Promise<T>) => {
    if (closing) return Promise.reject(new Error("Native filesystem is closed."));
    return track(Promise.resolve().then(operation));
  };
  const close = () => {
    closing = true;
    closeTask ??= (async () => {
      await Promise.allSettled([...active]);
      await request({ operation: "release", rootId });
    })().catch(error => { closeTask = undefined; throw error; });
    return closeTask;
  };
  const listDirectory = async (parent: string) => {
    const children = await run({ operation: "list", rootId, path: parent });
    if (!Array.isArray(children)) throw new Error("Invalid native directory listing.");
    const seen = new Set<string>();
    return children.map(raw => {
      const entry = nativeEntry(raw, parent);
      if (seen.has(entry.path)) throw new Error("Duplicate native directory entry.");
      seen.add(entry.path);
      return entry;
    });
  };
  return {
    caseSensitivity: sensitivity.caseSensitivity,
    caseSensitivityAssumed: sensitivity.assumed,
    close,
    backupMetadata: async () => {
      const filename = await run({ operation: "backupMetadata", rootId });
      if (typeof filename !== "string" || !filename) throw new Error("Invalid metadata backup response.");
      return filename;
    },
    listDirectory: async (path: string) => {
      if (path) assertReplicaPath(path);
      return listDirectory(path);
    },
    initializeReplica: async (options?: { adoptExisting?: boolean }) => {
      await run({ operation: "initializeReplica", rootId,
        ...(options?.adoptExisting ? { adoptExisting: true } : {}) });
    },
    checkHealth: async () => { await run({ operation: "checkHealth", rootId }); },
    withLock: <T>(operation: () => Promise<T>): Promise<T> => {
      if (closing) return Promise.reject(new Error("Native filesystem is closed."));
      const task = transaction.then(async () => {
        await run({ operation: "acquire", rootId });
        try { return await operation(); }
        finally { await request({ operation: "unlock", rootId }); }
      });
      transaction = task.then(() => {}, () => {});
      return track(task);
    },
    stat: async (path: string) => {
      assertReplicaPath(path);
      const raw = await run({ operation: "stat", rootId, path });
      if (raw === null) return null;
      const entry = nativeEntry(raw, path.slice(0, Math.max(0, path.lastIndexOf("/"))));
      if (entry.path !== path) throw new Error("Native stat returned a different path.");
      return entry;
    },
    listEntries: async (): Promise<ReplicaEntry[]> => {
      const directories = [""];
      const entries: ReplicaEntry[] = [];
      while (directories.length) {
        const parent = directories.pop()!;
        for (const entry of await listDirectory(parent)) {
          if (isInternalReplicaPath(entry.path)) continue;
          entries.push(entry);
          if (entry.type === "directory") directories.push(entry.path);
        }
      }
      return entries.sort((a, b) => a.path.localeCompare(b.path));
    },
    readRange: async (path: string, offset: number, size: number): Promise<Uint8Array> => {
      assertReplicaPath(path);
      if (!unsigned(offset) || !unsigned(size) || size > 131072 || !unsigned(offset + size)) throw new Error("Invalid native read range.");
      if (closing) throw new Error("Native filesystem is closed.");
      if (!size) return new Uint8Array();
      if (binary) {
        const bytes = await runBinary(() => binary.read({ rootId, path, offset, size }));
        if (!(bytes instanceof Uint8Array) || bytes.length !== size) throw new Error("Invalid native file bytes.");
        return bytes;
      }
      const bytes = await run({ operation: "read", rootId, path, offset, size });
      if (!Array.isArray(bytes) || bytes.length !== size || bytes.some(value => !unsigned(value) || value > 255)) throw new Error("Invalid native file bytes.");
      return new Uint8Array(bytes);
    },
    createSink: async (path: string, size: number, modifiedMs?: number): Promise<Pick<FileDownloadSink, "write" | "commit" | "abort" | "maxWriteSize">> => {
      assertReplicaPath(path);
      if (!unsigned(size) || (modifiedMs !== undefined && !unsigned(modifiedMs))) throw new Error("Invalid native file metadata.");
      const writerId = handle(await run({ operation: "begin", rootId, path, size }));
      let ended = false;
      return {
        ...(binary ? { maxWriteSize: 1024 * 1024 } : {}),
        write: async (offset: number, bytes: Uint8Array) => {
          if (ended) throw new Error("Native file writer is closed.");
          const maxWriteSize = binary ? 1024 * 1024 : 131072;
          if (!unsigned(offset) || bytes.length > maxWriteSize || offset > size || bytes.length > size - offset) throw new Error("Invalid native write range.");
          if (binary) await runBinary(() => binary.write({ writerId, offset, bytes }));
          else await run({ operation: "write", writerId, offset, bytes: Array.from(bytes) });
        },
        commit: async () => {
          if (ended) throw new Error("Native file writer is closed.");
          await run({ operation: "commit", writerId, modifiedMs });
          ended = true;
        },
        abort: async () => {
          if (ended) return;
          if (closing) await close();
          else await run({ operation: "abort", writerId });
          ended = true;
        },
      };
    },
    ...(binary?.readFile ? { readFile: async (path: string, maxSize: number) => {
      assertReplicaPath(path);
      if (!Number.isSafeInteger(maxSize) || maxSize < 0 || maxSize > 2 * 1024 * 1024) throw new Error("Invalid native file read limit.");
      return runBinary(() => binary.readFile!({ rootId, path, maxSize }));
    } } : {}),
    ...(binary?.writeFile ? { writeFile: async (path: string, bytes: Uint8Array) => {
      assertReplicaPath(path);
      if (bytes.length > 2 * 1024 * 1024) throw new Error("Native whole-file write is too large.");
      await runBinary(() => binary.writeFile!({ rootId, path, bytes }));
    } } : {}),
    ...(binary?.readFiles ? { readFiles: async (paths: readonly string[], maxTotalSize: number) => {
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 8 ||
        !Number.isSafeInteger(maxTotalSize) || maxTotalSize < 0 || maxTotalSize > 2 * 1024 * 1024) {
        throw new Error("Invalid native whole-file read batch.");
      }
      paths.forEach(assertReplicaPath);
      const result = await runBinary(() => binary.readFiles!({ rootId, paths, maxTotalSize }));
      if (!Array.isArray(result) || result.length !== paths.length || result.some(value => !(value instanceof Uint8Array))) {
        throw new Error("Invalid native whole-file read batch response.");
      }
      if (result.reduce((total, value) => total + value.length, 0) > maxTotalSize) {
        throw new Error("Native whole-file read batch exceeded its limit.");
      }
      return result;
    } } : {}),
    ...(binary?.writeFiles ? { writeFiles: async (files: readonly { path: string; bytes: Uint8Array }[]) => {
      if (!Array.isArray(files) || files.length < 1 || files.length > 8 ||
        files.reduce((total, file) => total + file.bytes.length, 0) > 2 * 1024 * 1024) {
        throw new Error("Invalid native whole-file write batch.");
      }
      for (const file of files) {
        assertReplicaPath(file.path);
        if (file.bytes.length > 2 * 1024 * 1024) throw new Error("Native whole-file write is too large.");
      }
      await runBinary(() => binary.writeFiles!({ rootId, files }));
    } } : {}),
    makeDirectory: async (path: string) => { assertReplicaPath(path); await run({ operation: "makeDirectory", rootId, path }); },
    remove: async (path: string, directory: boolean) => { assertReplicaPath(path); await run({ operation: "remove", rootId, path, directory }); },
    removeFiles: async (paths: readonly string[]) => {
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 4096) throw new Error("Invalid native removal batch.");
      const batch = paths.map(path => { assertReplicaPath(path); return path; });
      if (new Set(batch).size !== batch.length) throw new Error("Duplicate native removal path.");
      await run({ operation: "removeFiles", rootId, paths: batch });
    },
    copy: async (source: string, target: string) => {
      assertReplicaPath(source); assertReplicaPath(target);
      await run({ operation: "copy", rootId, source, target });
    },
    flushChanges: async (paths: string[]) => {
      paths.forEach(assertReplicaPath);
      await run({ operation: "flush", rootId, paths });
    },
  };
}

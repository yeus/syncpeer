import type { FileDownloadSink } from "../transfer/stream.js";
import type { ReplicaEntry, ReplicaSource } from "./replicaIndex.js";

/** Byte mechanics a replica storage adapter may rely on; no keys or plaintext semantics. */
export interface ReplicaByteStorage extends ReplicaSource {
  stat: (path: string) => Promise<ReplicaEntry | null>;
  createSink: (path: string, size: number, modifiedMs?: number) => Promise<Pick<FileDownloadSink, "write" | "commit" | "abort" | "maxWriteSize">>;
  /** Fast paths for bounded private records; native adapters keep atomic per-file replacement semantics. */
  readFile?: (path: string, maxSize: number) => Promise<Uint8Array>;
  writeFile?: (path: string, bytes: Uint8Array) => Promise<void>;
  readFiles?: (paths: readonly string[], maxTotalSize: number) => Promise<Uint8Array[]>;
  writeFiles?: (files: readonly { path: string; bytes: Uint8Array }[]) => Promise<void>;
  makeDirectory: (path: string) => Promise<void>;
  remove: (path: string, directory: boolean) => Promise<void>;
  /** Delete a validated set of regular files with one durability barrier when supported. */
  removeFiles?: (paths: readonly string[]) => Promise<void>;
  flushChanges: (paths: string[]) => Promise<void>;
}

/**
 * Read a file only if its revision stays stable. Replica bytes may be replaced
 * concurrently by a local edit or a peer; a torn read must never be parsed as
 * metadata, so changed revisions are retried from a fresh snapshot.
 */
export function createStableByteReader(
  bytes: ReplicaByteStorage,
  checkHealth: () => Promise<void>,
  attempts = 5,
) {
  return async <T>(path: string, operation: (source: { size: number; readRange: (offset: number, size: number) => Promise<Uint8Array> }) => Promise<T>): Promise<T> => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      await checkHealth();
      const before = await bytes.stat(path);
      if (!before || before.type !== "file") throw new Error("Replica file unavailable.");
      const source = { size: before.size, readRange: (offset: number, size: number) => bytes.readRange(path, offset, size) };
      const outcome = await operation(source).then(value => ({ value }), error => ({ error }));
      const after = await bytes.stat(path);
      if (!after || after.revision !== before.revision || after.size !== before.size || after.type !== "file") {
        if ("value" in outcome && outcome.value instanceof Uint8Array) outcome.value.fill(0);
        if (attempt < attempts - 1) continue;
        throw new Error("Replica file changed during read.");
      }
      if ("error" in outcome) throw outcome.error;
      await checkHealth();
      return outcome.value;
    }
    throw new Error("Replica file changed during read.");
  };
}

import { encryptUntrustedFilename } from "../core/model/untrusted.js";
import { createEncryptedDownloadSink, loadEncryptedDiskMetadata, readEncryptedDiskRange } from "./encryptedFilesystem.js";
import { readEncryptedNamespace } from "./encryptedNamespace.js";
import { createEncryptedReplicaIndexStorage } from "./encryptedReplicaPersistence.js";
import type { ReplicaStorage } from "./replicaStorage.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";
import { createStableByteReader, type ReplicaByteStorage } from "./replicaByteStorage.js";

export type { ReplicaByteStorage } from "./replicaByteStorage.js";

/** Encryption and replica semantics stay in core; adapters own byte mechanics. */
export function createEncryptedReplicaStorage(bytes: ReplicaByteStorage, options: {
  folderKey: Uint8Array;
  randomBytes: (size: number) => Uint8Array | Promise<Uint8Array>;
  withLock: ReplicaStorage["withLock"];
  checkHealth: () => Promise<void>;
  /** Archive the supplied ciphertext path durably, without removing the source. */
  archive: (storedPath: string, path: string) => Promise<void>;
}): ReplicaStorage {
  const index = createEncryptedReplicaIndexStorage(bytes, {
    ...options,
    hasContentEntries: async () => (await bytes.listEntries()).some(entry => !isInternalReplicaPath(entry.path)),
  });
  const storedPath = async (path: string) => {
    assertReplicaPath(path);
    if (isInternalReplicaPath(path)) throw new Error("Internal encrypted replica path.");
    return encryptUntrustedFilename(options.folderKey, path);
  };
  const readStored = createStableByteReader(bytes, options.checkHealth);
  const loadIndex = index.loadIndex;
  return {
    caseSensitivity: "sensitive",
    caseSensitivityAssumed: false,
    withLock: operation => options.withLock(async () => { await options.checkHealth(); return operation(); }),
    loadIndex,
    saveIndex: index.saveIndex,
    listEntries: async () => {
      await options.checkHealth();
      const namespace = await readEncryptedNamespace(bytes, options.folderKey);
      const index = await loadIndex();
      return [...namespace].filter(([path]) => path !== "").map(([path, entry]) => {
        // On-disk placeholders alone cannot distinguish directories from symlinks.
        // A journaled deletion has not removed the existing directory yet.
        const known = index?.pending?.name === path && !index.pending.deleted ? index.pending : index?.files[path]?.info;
        if (entry.metadata === "name-only" && (known?.type !== 1 || known.deleted)) {
          throw new Error("Encrypted directory metadata is unavailable; import its authenticated index first.");
        }
        return { path, type: entry.fileInfo.type === 1 ? "directory" : "file",
          size: Number(entry.fileInfo.size ?? 0), revision: entry.revision ?? "inferred-directory",
          modifiedMs: Number(entry.fileInfo.modified_s ?? 0) * 1000 + Number(entry.fileInfo.modified_ns ?? 0) / 1000000 };
      });
    },
    readRange: async (path, offset, size) => {
      const encrypted = await storedPath(path);
      return readStored(encrypted, async source => {
        const metadata = await loadEncryptedDiskMetadata(source, encrypted, options.folderKey);
        try { return await readEncryptedDiskRange(source, metadata, offset, size); }
        finally { metadata.fileKey.fill(0); }
      });
    },
    createSink: async info => {
      await storedPath(info.name);
      await options.checkHealth();
      const { sink } = await createEncryptedDownloadSink({ fileInfo: info, folderKey: options.folderKey, randomBytes: options.randomBytes,
        createSink: (encrypted, size) => bytes.createSink(encrypted.name, size) });
      return { ...sink, commit: async () => { await options.checkHealth(); await sink.commit(); } };
    },
    archive: async path => { await options.checkHealth(); await options.archive(await storedPath(path), path); },
    makeDirectory: async path => { await options.checkHealth(); await bytes.makeDirectory(await storedPath(path)); },
    remove: async (path, directory) => {
      await options.checkHealth();
      if (directory) {
        const entries = await readEncryptedNamespace(bytes, options.folderKey);
        if ([...entries.keys()].some(name => name.startsWith(`${path}/`))) throw new Error("Encrypted directory is not empty.");
        const physical = entries.get(path)?.storedPath;
        if (physical) await bytes.remove(physical, true);
      } else await bytes.remove(await storedPath(path), false);
    },
    flushChanges: async paths => {
      await options.checkHealth();
      await bytes.flushChanges(await Promise.all(paths.map(storedPath)));
    },
  };
}

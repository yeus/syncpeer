import type { BepFileInfo } from "../core/protocol/bep.js";
import { encryptUntrustedFilename } from "../core/model/untrusted.js";
import { createEncryptedDownloadSink, loadEncryptedDiskMetadata, readEncryptedDiskRange } from "./encryptedFilesystem.js";
import { readEncryptedNamespace } from "./encryptedNamespace.js";
import type { ReplicaByteStorage } from "./replicaByteStorage.js";
import { createStableByteReader } from "./replicaByteStorage.js";
import type { MigrationDestination } from "./folderMigration.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";

/**
 * Migration destination for the encrypted virtual backend.
 *
 * Composed from the same primitives the replica backend uses, so a migrated
 * file is byte-for-byte the same ciphertext a normal receive would produce.
 * Only content, names and directories cross this seam; the replica index stays
 * untouched in the private store.
 */
export const createEncryptedMigrationDestination = (bytes: ReplicaByteStorage, options: {
  folderKey: Uint8Array;
  randomBytes: (size: number) => Uint8Array | Promise<Uint8Array>;
  checkHealth: () => Promise<void>;
}): MigrationDestination => {
  const storedPath = async (path: string) => {
    assertReplicaPath(path);
    if (isInternalReplicaPath(path)) throw new Error("Internal encrypted replica path.");
    return encryptUntrustedFilename(options.folderKey, path);
  };
  const readStored = createStableByteReader(bytes, options.checkHealth);
  return {
    listEntries: async () => {
      await options.checkHealth();
      const namespace = await readEncryptedNamespace(bytes, options.folderKey);
      return [...namespace].filter(([path]) => path !== "").map(([path, entry]) => ({
        path,
        type: entry.fileInfo.type === 1 ? "directory" as const : "file" as const,
        size: Number(entry.fileInfo.size ?? 0),
      }));
    },
    createSink: async (path: string, size: number, modifiedMs?: number,
      blocks: readonly { offset: number; size: number; hash: Uint8Array }[] = []) => {
      await storedPath(path);
      await options.checkHealth();
      // The sink derives the encrypted file name itself; passing an already
      // encrypted name would store the file where nothing can find it.
      const info: BepFileInfo = { name: path, type: 0, size,
        blocks: blocks.map(block => ({ offset: block.offset, size: block.size, hash: block.hash })),
        modified_s: Math.floor((modifiedMs ?? 0) / 1000), modified_ns: 0,
        permissions: 0o600, no_permissions: true };
      const { sink } = await createEncryptedDownloadSink({ fileInfo: info, folderKey: options.folderKey,
        randomBytes: options.randomBytes, createSink: (encrypted, length) => bytes.createSink(encrypted.name, length) });
      return { ...sink, commit: async () => { await options.checkHealth(); await sink.commit(); } };
    },
    makeDirectory: async (path: string) => {
      await options.checkHealth();
      await bytes.makeDirectory(await storedPath(path));
    },
    readRange: async (path: string, offset: number, size: number) => {
      const encrypted = await storedPath(path);
      return readStored(encrypted, async source => {
        const metadata = await loadEncryptedDiskMetadata(source, encrypted, options.folderKey);
        try { return await readEncryptedDiskRange(source, metadata, offset, size); }
        finally { metadata.fileKey.fill(0); }
      });
    },
  };
};

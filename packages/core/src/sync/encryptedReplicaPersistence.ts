import type { writeEncryptedDiskFile, EncryptedFileSource } from "./encryptedFilesystem.js";
import { readEncryptedRecord, writeEncryptedRecord } from "./encryptedRecord.js";
import { encodeReplicaIndex, decodeReplicaIndex } from "./replicaPersistence.js";
import type { ReplicaIndex } from "./replicaIndex.js";
import { createStableByteReader, type ReplicaByteStorage } from "./replicaByteStorage.js";

/** Private record: never include this file in the replicated namespace. */
export async function saveEncryptedReplicaIndex(args: Pick<Parameters<typeof writeEncryptedDiskFile>[0], "folderKey" | "randomBytes" | "createSink" | "signal"> & {
  index: ReplicaIndex;
  writeFile?: (path: string, bytes: Uint8Array) => Promise<void>;
}) {
  const bytes = encodeReplicaIndex(args.index);
  try {
    return await writeEncryptedRecord({ ...args, name: ".syncpeer-replica-index", bytes });
  } finally { bytes.fill(0); }
}
/** Read from a stable storage snapshot; authentication failure must not become an empty index. */
export async function loadEncryptedReplicaIndex(source: EncryptedFileSource, folderKey: Uint8Array, signal?: AbortSignal) {
  const bytes = await readEncryptedRecord(source, folderKey, ".syncpeer-replica-index", signal);
  try {
    return decodeReplicaIndex(bytes);
  } finally { bytes.fill(0); }
}

/**
 * The replica index is private state for every backend. Native content is plain
 * bytes, but its causal history stays encrypted in the private store so both
 * backends share one index format, one conflict rule and one recovery policy.
 */
export function createEncryptedReplicaIndexStorage(bytes: ReplicaByteStorage, options: {
  folderKey: Uint8Array;
  randomBytes: (size: number) => Uint8Array | Promise<Uint8Array>;
  checkHealth: () => Promise<void>;
  /** Probe the content store that this index describes; it may differ from the index store. */
  hasContentEntries: () => Promise<boolean>;
  /** Explicit, short-lived user confirmation to adopt existing plaintext files. */
  mayAdoptExisting?: () => Promise<boolean>;
}) {
  const indexPath = ".syncpeer-replica-index";
  const readStable = createStableByteReader(bytes, options.checkHealth);
  return {
    indexPath,
    loadIndex: async (): Promise<ReplicaIndex | null> => {
      await options.checkHealth();
      if (!await bytes.stat(indexPath)) {
        // Content without history cannot be adopted safely: minting fresh
        // versions for existing files would look like a concurrent edit to
        // every peer. Fail closed and let the owner import or confirm a reset.
        if (await options.hasContentEntries()) {
          // Adoption mints local versions for files that already exist, which is
          // how an initial merge becomes explicit instead of overwriting either side.
          if (await options.mayAdoptExisting?.()) return { format: 1, sequence: 0, files: {} };
          throw new Error("Replica index is missing; recover or import its history before synchronizing.");
        }
        return null;
      }
      return readStable(indexPath, source => loadEncryptedReplicaIndex(source, options.folderKey));
    },
    saveIndex: async (index: ReplicaIndex) => {
      await options.checkHealth();
      await saveEncryptedReplicaIndex({ index, folderKey: options.folderKey, randomBytes: options.randomBytes,
        createSink: (_info, size) => bytes.createSink(indexPath, size), writeFile: bytes.writeFile });
      await bytes.flushChanges([indexPath]);
    },
  };
}

import type { ReplicaStorage } from "./replicaStorage.js";
import type { ReplicaByteStorage } from "./replicaByteStorage.js";
import type { CaseSensitivity } from "./pathCaseCollisions.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";
import { knownIndexPaths, planBulkLoss, type BulkLossPlan, type BulkLossPolicy } from "./replicaBulkLoss.js";

const modifiedMsFor = (info: { modified_s?: number; modified_ns?: number }): number | undefined => {
  const seconds = Number(info.modified_s ?? 0);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  return seconds * 1000 + Math.floor(Number(info.modified_ns ?? 0) / 1_000_000);
};

/**
 * Plaintext local-directory content backend for the shared replica engine.
 * File bytes keep their real names and paths so other tools can use the folder
 * directly; causal history, conflicts and versions are still decided in core.
 * The index never lives in this directory: callers pass the private store.
 */
export function createDirectoryReplicaStorage(bytes: ReplicaByteStorage, options: {
  loadIndex: ReplicaStorage["loadIndex"];
  saveIndex: ReplicaStorage["saveIndex"];
  withLock: ReplicaStorage["withLock"];
  checkHealth: () => Promise<void>;
  /** Archive the previous plaintext file durably, without removing the source. */
  archive: (path: string) => Promise<void>;
  /** Explicit confirmation for a scan that would withdraw an unusual number of files. */
  confirmBulkLoss?: (plan: BulkLossPlan) => Promise<boolean>;
  bulkLossPolicy?: BulkLossPolicy;
  /** Required for native plaintext folders; the encrypted backend is separate. */
  caseSensitivity: CaseSensitivity;
  caseSensitivityAssumed?: boolean;
}): ReplicaStorage {
  const inspect = async <T>(operation: () => Promise<T>): Promise<T> => {
    await options.checkHealth();
    return operation();
  };
  /** A nested remote file must not fail only because its plaintext parent is absent. */
  const ensureParents = async (path: string): Promise<void> => {
    const parts = path.split("/").slice(0, -1);
    for (let depth = 1; depth <= parts.length; depth++) {
      const parent = parts.slice(0, depth).join("/");
      if (!await bytes.stat(parent)) await bytes.makeDirectory(parent);
    }
  };
  return {
    caseSensitivity: options.caseSensitivity,
    caseSensitivityAssumed: options.caseSensitivityAssumed === true,
    withLock: operation => options.withLock(async () => { await options.checkHealth(); return operation(); }),
    loadIndex: options.loadIndex,
    saveIndex: index => inspect(() => options.saveIndex(index)),
    statEntry: path => inspect(() => bytes.stat(path)),
    listEntries: () => inspect(async () => {
      const entries = await bytes.listEntries();
      const previous = await options.loadIndex();
      const plan = planBulkLoss({ known: knownIndexPaths(previous),
        present: new Set(entries.map(entry => entry.path)), policy: options.bulkLossPolicy });
      if (plan.blocked && !await options.confirmBulkLoss?.(plan)) {
        throw new Error(
          `Native folder lost ${plan.missing} of ${plan.known} known files; ` +
          "confirm this deletion in Syncpeer before synchronizing.");
      }
      return entries;
    }),
    readRange: (path, offset, size) => {
      assertReplicaPath(path);
      if (isInternalReplicaPath(path)) throw new Error("Internal replica path cannot be read.");
      return bytes.readRange(path, offset, size);
    },
    createSink: async info => {
      assertReplicaPath(info.name);
      if (isInternalReplicaPath(info.name)) throw new Error("Internal replica path cannot be written.");
      await options.checkHealth();
      await ensureParents(info.name);
      const sink = await bytes.createSink(info.name, Number(info.size ?? 0), modifiedMsFor(info));
      return { ...sink, begin: async () => {}, commit: async () => { await options.checkHealth(); await sink.commit(); } };
    },
    archive: path => inspect(() => options.archive(path)),
    makeDirectory: path => inspect(() => bytes.makeDirectory(path)),
    remove: (path, directory) => inspect(async () => {
      assertReplicaPath(path);
      if (!directory) return bytes.remove(path, false);
      const children = (await bytes.listEntries()).filter(entry => entry.path.startsWith(`${path}/`));
      if (children.length) throw new Error("Local directory is not empty.");
      await bytes.remove(path, true);
    }),
    flushChanges: paths => inspect(() => bytes.flushChanges([...paths])),
  };
}

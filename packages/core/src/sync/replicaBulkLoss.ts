import type { ReplicaIndex } from "./replicaIndex.js";
import { isInternalReplicaPath } from "./replicaPaths.js";

export interface BulkLossPolicy {
  /** Always require confirmation when at least this many known files disappeared. */
  minimumMissing: number;
  /** Require confirmation when this percentage of known files disappeared. */
  fractionPercent: number;
}

export const defaultBulkLossPolicy: BulkLossPolicy = { minimumMissing: 8, fractionPercent: 25 };

export interface BulkLossPlan {
  blocked: boolean;
  missing: number;
  known: number;
}

/** Known, still-present files an index expects on disk. Tombstones and evictions are not expected. */
export const knownIndexPaths = (index: ReplicaIndex | null): string[] =>
  Object.entries(index?.files ?? {})
    .filter(([path, entry]) => !entry.info.deleted && !entry.cacheEvicted && !isInternalReplicaPath(path))
    .map(([path]) => path);

/**
 * A native directory can disappear, unmount or lose its grant while the engine
 * still holds a complete history. Treating that as "every file was deleted"
 * would propagate tombstones to every peer, so bulk loss needs an explicit
 * confirmation instead of a silent inference.
 */
export const planBulkLoss = (args: {
  known: readonly string[];
  present: ReadonlySet<string>;
  policy?: BulkLossPolicy;
}): BulkLossPlan => {
  const policy = args.policy ?? defaultBulkLossPolicy;
  if (!Number.isSafeInteger(policy.minimumMissing) || policy.minimumMissing < 1 ||
    !Number.isSafeInteger(policy.fractionPercent) || policy.fractionPercent < 1 || policy.fractionPercent > 100) {
    throw new Error("Invalid bulk deletion policy.");
  }
  const known = [...new Set(args.known)].filter(path => !isInternalReplicaPath(path));
  const missing = known.filter(path => !args.present.has(path)).length;
  const threshold = Math.max(policy.minimumMissing, Math.ceil(known.length * policy.fractionPercent / 100));
  return { blocked: missing > 0 && missing >= threshold, missing, known: known.length };
};

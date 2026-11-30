import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { BepBlockInfo, BepFileInfo } from "../core/protocol/bep.js";
import type { FolderStorageBinding, MigrationFile, MigrationPlan, MigrationRecord } from "./folderMigration.js";
import { hashReplicaEntry, type ReplicaEntry, type ReplicaSource } from "./replicaIndex.js";
import { replicaConflictName, replicaContentSignature } from "./replicaMerge.js";
import { assertReplicaPath, isInternalReplicaPath, parentDirectories } from "./replicaPaths.js";
import { caseCollisionRefusals, crossSideCaseRefusals, firstCaseCollision, foldedPaths, pathPrefixes,
  type CaseSensitivity } from "./pathCaseCollisions.js";

export interface ConversionCounts {
  localEntries: number;
  remoteEntries: number;
  identicalFiles: number;
  identicalDirectories: number;
  conflicts: number;
  localOnlyFiles: number;
  localOnlyDirectories: number;
  uploads: number;
  remoteOnlyFiles: number;
  remoteOnlyDirectories: number;
  downloads: number;
  resurrects: number;
  conflictCopies: number;
  preparedConflictCopies: number;
  unavailableRemote: number;
  directoriesToCreate: number;
  requiredBytes: number;
}

export interface ConversionPlan extends MigrationPlan {
  counts: ConversionCounts;
  /** Stable digest of the preview; execution refuses a changed plan. */
  planHash: string;
}

export const DEFAULT_MAX_CONVERSION_ENTRIES = 250_000;

const isDirectory = (info: BepFileInfo): boolean => Number(info.type ?? 0) === 1;
const isFile = (info: BepFileInfo): boolean => Number(info.type ?? 0) === 0;

const blocksOf = (info: BepFileInfo): BepBlockInfo[] =>
  (info.blocks ?? info.Blocks ?? []).map(block => ({
    offset: Number(block.offset), size: Number(block.size), hash: block.hash,
  }));

const modifiedMsFor = (info: BepFileInfo): number =>
  Number(info.modified_s ?? 0) * 1000 + Math.floor(Number(info.modified_ns ?? 0) / 1_000_000);

const infoMap = (entries: readonly BepFileInfo[], label: string): Map<string, BepFileInfo> => {
  const result = new Map<string, BepFileInfo>();
  for (const info of entries) {
    if (!info || typeof info.name !== "string") throw new Error(`Invalid ${label} entry.`);
    if (isInternalReplicaPath(info.name)) continue;
    assertReplicaPath(info.name);
    const type = Number(info.type ?? 0);
    const size = Number(info.size ?? 0);
    if ((type !== 0 && type !== 1) || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid ${label} entry.`);
    }
    if (result.has(info.name)) throw new Error(`Duplicate ${label} path.`);
    result.set(info.name, info);
  }
  return result;
};

const replicaEntryMap = (entries: readonly ReplicaEntry[]): Map<string, ReplicaEntry> => {
  const result = new Map<string, ReplicaEntry>();
  for (const entry of entries) {
    if (isInternalReplicaPath(entry.path)) continue;
    assertReplicaPath(entry.path);
    if ((entry.type !== "file" && entry.type !== "directory") ||
      !Number.isSafeInteger(entry.size) || entry.size < 0 ||
      !Number.isSafeInteger(entry.modifiedMs) || entry.modifiedMs < 0 ||
      typeof entry.revision !== "string" || !entry.revision) {
      throw new Error("Invalid local directory entry.");
    }
    if (result.has(entry.path)) throw new Error("Duplicate local directory path.");
    result.set(entry.path, entry);
  }
  return result;
};

const ancestorFile = (path: string, entries: Map<string, BepFileInfo>): string | null => {
  for (const parent of parentDirectories(path)) {
    const entry = entries.get(parent);
    if (entry && !isDirectory(entry)) return parent;
  }
  return null;
};

const ancestorLiveFile = (path: string, entries: Map<string, BepFileInfo>): string | null => {
  for (const parent of parentDirectories(path)) {
    const entry = entries.get(parent);
    if (entry && !entry.deleted && !isDirectory(entry)) return parent;
  }
  return null;
};

const normalizedVersion = (info: BepFileInfo) => [...(info.version?.counters ?? [])]
  .map(counter => ({ id: String(counter.id), value: String(counter.value) }))
  .sort((left, right) => left.id.localeCompare(right.id));

const normalizedBlocks = (blocks: readonly BepBlockInfo[]) => blocks.map(block => ({
  offset: Number(block.offset), size: Number(block.size), hash: bytesToHex(block.hash),
}));

const normalizedInfo = (info: BepFileInfo) => ({
  name: info.name,
  type: Number(info.type ?? 0),
  size: Number(info.size ?? 0),
  deleted: !!info.deleted,
  invalid: !!info.invalid,
  modified_s: Number(info.modified_s ?? 0),
  modified_ns: Number(info.modified_ns ?? 0),
  sequence: info.sequence === undefined ? null : String(info.sequence),
  version: normalizedVersion(info),
  blocks: normalizedBlocks(blocksOf(info)),
});

const planHashOf = (args: {
  folderId: string;
  from: FolderStorageBinding;
  to: FolderStorageBinding;
  remote: Map<string, BepFileInfo>;
  localRevisions: Readonly<Record<string, string>>;
  files: readonly MigrationFile[];
  directories: readonly string[];
  refusals: readonly string[];
  counts: ConversionCounts;
  caseSensitivity?: CaseSensitivity;
}): string => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify({
  format: 1,
  folderId: args.folderId,
  from: args.from,
  to: args.to,
  remote: [...args.remote.values()].sort((left, right) => left.name.localeCompare(right.name)).map(normalizedInfo),
  localRevisions: Object.entries(args.localRevisions).sort(([left], [right]) => left.localeCompare(right)),
  files: args.files.map(file => ({
    path: file.path,
    sourcePath: file.sourcePath ?? file.path,
    size: file.size,
    modifiedMs: file.modifiedMs,
    blocks: normalizedBlocks(file.blocks),
  })),
  directories: args.directories,
  refusals: args.refusals,
  counts: args.counts,
  caseSensitivity: args.caseSensitivity ?? "insensitive",
}))));

/**
 * Classify a virtual-to-native conversion without touching either store.
 * Callers must provide local content blocks for every same-size comparison;
 * this is what planFolderConversion's read-only target scan does.
 */
export const classifyFolderConversion = (args: {
  folderId: string;
  from: FolderStorageBinding;
  to: FolderStorageBinding;
  remoteFiles: readonly BepFileInfo[];
  localEntries: readonly BepFileInfo[];
  localRevisions: Readonly<Record<string, string>>;
  pendingPublication?: boolean;
  availableBytes?: number | null;
  nowMs?: number;
  caseSensitivity?: CaseSensitivity;
}): ConversionPlan => {
  const refusals: string[] = [];
  const files: MigrationFile[] = [];
  const directories = new Set<string>();
  const counts: ConversionCounts = {
    localEntries: 0, remoteEntries: 0, identicalFiles: 0, identicalDirectories: 0,
    conflicts: 0, localOnlyFiles: 0, localOnlyDirectories: 0, uploads: 0, remoteOnlyFiles: 0,
    remoteOnlyDirectories: 0, downloads: 0, resurrects: 0, conflictCopies: 0, preparedConflictCopies: 0,
    unavailableRemote: 0, directoriesToCreate: 0, requiredBytes: 0,
  };
  let requiredBytes = 0;

  const remoteMap = infoMap(args.remoteFiles, "remote");
  const localMap = infoMap(args.localEntries, "local");
  counts.remoteEntries = remoteMap.size;
  counts.localEntries = localMap.size;
  const caseSensitive = args.caseSensitivity === "sensitive";
  const localFolded = foldedPaths(localMap.keys());
  const remoteFolded = foldedPaths(remoteMap.keys());
  const scheduledDestinations = new Set<string>();
  const scheduledFolded = new Map<string, string>();
  if (!caseSensitive) {
    refusals.push(...caseCollisionRefusals(remoteMap.keys(), "remote index"),
      ...caseCollisionRefusals(localMap.keys(), "local directory"),
      ...crossSideCaseRefusals(remoteMap.keys(), "remote index", localFolded, "local directory"));
  }

  const addDirectory = (path: string) => {
    for (const directory of [...parentDirectories(path), path]) {
      const local = localMap.get(directory);
      if (local) {
        if (!isDirectory(local)) {
          refusals.push(`Destination path is a file where a directory is expected: ${directory}`);
        }
        continue;
      }
      directories.add(directory);
    }
  };
  const addParents = (path: string) => {
    for (const parent of parentDirectories(path)) addDirectory(parent);
  };
  const addCopy = (source: BepFileInfo, destinationPath: string) => {
    const size = Number(source.size ?? 0);
    files.push({ path: destinationPath, sourcePath: source.name, size,
      modifiedMs: modifiedMsFor(source), blocks: blocksOf(source) });
    requiredBytes += size;
    addParents(destinationPath);
  };
  const addConflictCopy = (remote: BepFileInfo) => {
    const conflictPath = replicaConflictName(remote.name, remote);
    const caseCollision = caseSensitive ? null : (
      firstCaseCollision(conflictPath, localFolded) ??
      firstCaseCollision(conflictPath, remoteFolded) ??
      firstCaseCollision(conflictPath, scheduledFolded));
    if (remoteMap.has(conflictPath) || scheduledDestinations.has(conflictPath)) {
      refusals.push(`Conflict copy path is already scheduled or present remotely: ${conflictPath}`);
      return;
    }
    if (caseCollision) {
      refusals.push(`Conflict copy path collides on a case-insensitive folder: ${conflictPath} / ${caseCollision}`);
      return;
    }
    const existing = localMap.get(conflictPath);
    if (existing) {
      if (!isFile(existing)) {
        refusals.push(`Conflict copy path is a directory: ${conflictPath}`);
      } else if (Number(existing.size ?? 0) === Number(remote.size ?? 0) &&
        replicaContentSignature(existing) === replicaContentSignature(remote)) {
        counts.preparedConflictCopies += 1;
      } else {
        refusals.push(`Conflict copy path already exists with different content: ${conflictPath}`);
      }
      return;
    }
    if (ancestorFile(conflictPath, localMap)) {
      refusals.push(`Conflict copy path has a file parent: ${conflictPath}`);
      return;
    }
    counts.conflictCopies += 1;
    addCopy(remote, conflictPath);
    scheduledDestinations.add(conflictPath);
    for (const prefix of pathPrefixes(conflictPath)) {
      const key = prefix.toLowerCase();
      if (!scheduledFolded.has(key)) scheduledFolded.set(key, prefix);
    }
  };

  if (!args.folderId) refusals.push("Folder identity is missing.");
  if (args.from.storageBackend !== "virtual") {
    refusals.push("Only a virtual folder can be converted to an existing local directory.");
  }
  if (args.to.storageBackend !== "native" || !args.to.nativeRootId) {
    refusals.push("A native destination root is required.");
  }
  if (args.pendingPublication) refusals.push("Resolve the unfinished file publication before converting.");

  for (const remote of [...remoteMap.values()].sort((left, right) => left.name.localeCompare(right.name))) {
    const local = localMap.get(remote.name);
    if (remote.deleted) {
      if (local) counts.resurrects += 1;
      continue;
    }
    if (remote.invalid) {
      if (!local) {
        counts.unavailableRemote += 1;
        refusals.push(`Remote file is not available locally: ${remote.name}`);
      } else if (isDirectory(remote)) {
        if (isDirectory(local)) counts.identicalDirectories += 1;
        else refusals.push(`Destination type does not match the remote directory: ${remote.name}`);
      } else if (!isFile(local)) {
        refusals.push(`Destination type does not match the remote file: ${remote.name}`);
      } else if (Number(local.size ?? 0) === Number(remote.size ?? 0) &&
        blocksOf(local).length > 0 &&
        replicaContentSignature(local) === replicaContentSignature(remote)) {
        counts.identicalFiles += 1;
      } else {
        counts.unavailableRemote += 1;
        refusals.push(`Remote file is not available locally: ${remote.name}`);
      }
      continue;
    }
    if (!local) {
      // The cross-side case refusal already names the colliding component; do
      // not schedule a copy that could alias the user's differently-cased path.
      if (!caseSensitive && firstCaseCollision(remote.name, localFolded)) continue;
      if (ancestorFile(remote.name, localMap)) {
        refusals.push(`Destination path has a file parent: ${remote.name}`);
      } else if (isDirectory(remote)) {
        counts.remoteOnlyDirectories += 1;
        addDirectory(remote.name);
      } else {
        counts.remoteOnlyFiles += 1;
        counts.downloads += 1;
        addCopy(remote, remote.name);
      }
      continue;
    }
    if (isDirectory(remote) !== isDirectory(local)) {
      refusals.push(`Destination type does not match the remote entry: ${remote.name}`);
      continue;
    }
    if (isDirectory(remote)) {
      counts.identicalDirectories += 1;
      continue;
    }
    if (Number(local.size ?? 0) !== Number(remote.size ?? 0)) {
      counts.conflicts += 1;
      addConflictCopy(remote);
      continue;
    }
    if (blocksOf(local).length === 0 && Number(local.size ?? 0) > 0) {
      refusals.push(`Local file content is unavailable for comparison: ${remote.name}`);
      continue;
    }
    if (replicaContentSignature(local) === replicaContentSignature(remote)) {
      counts.identicalFiles += 1;
    } else {
      counts.conflicts += 1;
      addConflictCopy(remote);
    }
  }

  for (const local of localMap.values()) {
    if (remoteMap.has(local.name)) continue;
    if (ancestorLiveFile(local.name, remoteMap)) {
      refusals.push(`Remote file is a parent of a local entry: ${local.name}`);
      continue;
    }
    if (isDirectory(local)) counts.localOnlyDirectories += 1;
    else {
      counts.localOnlyFiles += 1;
      counts.uploads += 1;
    }
  }

  counts.requiredBytes = requiredBytes;
  counts.directoriesToCreate = directories.size;
  const uniqueRefusals = [...new Set(refusals)];
  if (typeof args.availableBytes === "number" && args.availableBytes < requiredBytes) {
    uniqueRefusals.push("The destination does not have enough free space.");
  }
  const record: MigrationRecord = {
    format: 1, folderId: args.folderId, from: args.from, to: args.to,
    phase: "copying", startedAtMs: args.nowMs ?? Date.now(), verifiedFiles: 0,
  };
  const sortedFiles = files.sort((left, right) => left.path.localeCompare(right.path));
  const sortedDirectories = [...directories].sort((left, right) =>
    left.split("/").length - right.split("/").length || left.localeCompare(right));
  return {
    record,
    files: sortedFiles,
    directories: sortedDirectories,
    refusals: uniqueRefusals,
    counts,
    planHash: planHashOf({ folderId: args.folderId, from: args.from, to: args.to,
      remote: remoteMap, localRevisions: args.localRevisions, files: sortedFiles,
      directories: sortedDirectories, refusals: uniqueRefusals, counts,
      caseSensitivity: args.caseSensitivity }),
  };
};

/**
 * Read the target directory without modifying it, hash only files whose content
 * must be compared, and then classify the merge.
 */
export const planFolderConversion = async (args: {
  folderId: string;
  from: FolderStorageBinding;
  to: FolderStorageBinding;
  remoteFiles: readonly BepFileInfo[];
  source: ReplicaSource;
  hash: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  pendingPublication?: boolean;
  availableBytes?: number | null;
  nowMs?: number;
  signal?: AbortSignal;
  maxEntries?: number;
  caseSensitivity?: CaseSensitivity;
}): Promise<ConversionPlan> => {
  const maxEntries = args.maxEntries ?? DEFAULT_MAX_CONVERSION_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new Error("Invalid conversion entry limit.");
  }
  const entries = replicaEntryMap(await args.source.listEntries());
  if (entries.size > maxEntries) {
    throw new Error("Selected folder has too many entries for a conversion preview.");
  }
  const remoteMap = infoMap(args.remoteFiles, "remote");
  const candidates = new Set<string>();
  for (const [path, entry] of entries) {
    if (entry.type !== "file") continue;
    const remote = remoteMap.get(path);
    if (remote && !remote.deleted && isFile(remote) &&
      Number(remote.size ?? 0) === entry.size) candidates.add(path);
  }
  for (const remote of remoteMap.values()) {
    if (remote.deleted || remote.invalid || !isFile(remote)) continue;
    const local = entries.get(remote.name);
    if (local?.type !== "file") continue;
    const conflictPath = replicaConflictName(remote.name, remote);
    if (entries.get(conflictPath)?.type === "file") candidates.add(conflictPath);
  }

  const blocks = new Map<string, BepBlockInfo[]>();
  for (const path of [...candidates].sort()) {
    args.signal?.throwIfAborted();
    const entry = entries.get(path)!;
    blocks.set(path, await hashReplicaEntry(entry, args.source, args.hash, args.signal));
    args.signal?.throwIfAborted();
  }

  const localEntries: BepFileInfo[] = [...entries.values()].map(entry => ({
    name: entry.path,
    type: entry.type === "file" ? 0 : 1,
    size: entry.size,
    blocks: blocks.get(entry.path) ?? [],
    modified_s: Math.floor(entry.modifiedMs / 1000),
    modified_ns: Math.floor(entry.modifiedMs % 1000) * 1_000_000,
    version: { counters: [] },
  }));

  const after = replicaEntryMap(await args.source.listEntries());
  if (after.size !== entries.size) {
    throw new Error("Selected folder changed while it was being inspected. Run the preview again.");
  }
  for (const [path, entry] of entries) {
    const current = after.get(path);
    if (!current || current.revision !== entry.revision ||
      current.size !== entry.size || current.type !== entry.type) {
      throw new Error("Selected folder changed while it was being inspected. Run the preview again.");
    }
  }
  const localRevisions = Object.fromEntries([...entries].map(([path, entry]) => [path, entry.revision]));

  return classifyFolderConversion({
    folderId: args.folderId,
    from: args.from,
    to: args.to,
    remoteFiles: args.remoteFiles,
    localEntries,
    localRevisions,
    pendingPublication: args.pendingPublication,
    availableBytes: args.availableBytes,
    nowMs: args.nowMs,
    caseSensitivity: args.caseSensitivity,
  });
};

import type { BepFileInfo } from "../core/protocol/bep.js";
import { isInternalReplicaPath, parentDirectories } from "./replicaPaths.js";

/** Where a folder's content bytes live. The private index is shared by both. */
export type FolderStorageBinding =
  | { storageBackend: "virtual" }
  | { storageBackend: "native"; nativeRootId: string };

export interface MigrationRecord {
  format: 1;
  folderId: string;
  from: FolderStorageBinding;
  to: FolderStorageBinding;
  phase: "copying" | "verifying" | "committed";
  startedAtMs: number;
  verifiedFiles: number;
}

export interface MigrationFile {
  path: string;
  /** Source path when the destination path differs, such as a conflict copy. */
  sourcePath?: string;
  size: number;
  modifiedMs: number;
  blocks: readonly { offset: number; size: number; hash: Uint8Array }[];
}

export interface MigrationSource {
  readRange: (path: string, offset: number, size: number) => Promise<Uint8Array>;
}

export interface MigrationDestination {
  listEntries: () => Promise<Array<{ path: string; type: "file" | "directory"; size: number }>>;
  createSink: (path: string, size: number, modifiedMs?: number,
    blocks?: readonly { offset: number; size: number; hash: Uint8Array }[]) =>
    Promise<{ write: (offset: number, bytes: Uint8Array) => Promise<void> | void;
      commit: () => Promise<void> | void; abort: (error: unknown) => Promise<void> | void }>;
  makeDirectory: (path: string) => Promise<void>;
  readRange: (path: string, offset: number, size: number) => Promise<Uint8Array>;
}

export interface MigrationPlan {
  record: MigrationRecord;
  files: MigrationFile[];
  directories: string[];
  refusals: string[];
}

const bindingKey = (binding: FolderStorageBinding): string =>
  binding.storageBackend === "native" ? `native:${binding.nativeRootId}` : "virtual";

/**
 * Plan a backend switch without touching either store.
 *
 * The causal index is deliberately not migrated or rewritten: both backends read
 * the same private index, so carrying it over cannot manufacture a newer version
 * and therefore cannot produce a remote tombstone.
 */
export const planFolderMigration = (args: {
  folderId: string;
  from: FolderStorageBinding;
  to: FolderStorageBinding;
  /** Published files of the folder; the causal index itself is never rewritten. */
  files: readonly BepFileInfo[];
  pendingPublication?: boolean;
  destinationEntries: readonly { path: string; type: "file" | "directory"; size: number }[];
  availableBytes?: number | null;
  nowMs?: number;
}): MigrationPlan => {
  const refusals: string[] = [];
  const record: MigrationRecord = { format: 1, folderId: args.folderId, from: args.from, to: args.to,
    phase: "copying", startedAtMs: args.nowMs ?? Date.now(), verifiedFiles: 0 };
  if (!args.folderId) refusals.push("Folder identity is missing.");
  if (bindingKey(args.from) === bindingKey(args.to)) refusals.push("This folder already uses the selected storage.");
  if (args.pendingPublication) refusals.push("Resolve the unfinished file publication before moving storage.");

  const files: MigrationFile[] = [];
  const directories = new Set<string>();
  for (const info of args.files) {
    const path = info.name;
    if (info.deleted || info.invalid || isInternalReplicaPath(path)) continue;
    parentDirectories(path).forEach(parent => directories.add(parent));
    if (Number(info.type ?? 0) === 1) { directories.add(path); continue; }
    files.push({ path, size: Number(info.size ?? 0),
      modifiedMs: Number(info.modified_s ?? 0) * 1000 + Math.floor(Number(info.modified_ns ?? 0) / 1e6),
      blocks: info.blocks ?? [] });
  }

  const existing = new Map(args.destinationEntries
    .filter(entry => !isInternalReplicaPath(entry.path))
    .map(entry => [entry.path, entry]));
  for (const file of files) {
    const current = existing.get(file.path);
    if (current?.type === "directory") refusals.push(`Destination path is a directory: ${file.path}`);
    // Same-size files are compared byte for byte while copying; a differing size
    // is already a conflict this workflow must not resolve silently.
    if (current?.type === "file" && current.size !== file.size) {
      refusals.push(`Destination file differs in size: ${file.path}`);
    }
  }
  for (const directory of directories) {
    if (existing.get(directory)?.type === "file") {
      refusals.push(`Destination path is a file where a directory is expected: ${directory}`);
    }
  }

  const required = files.reduce((total, file) => total + file.size, 0);
  if (typeof args.availableBytes === "number" && args.availableBytes < required) {
    refusals.push("The destination does not have enough free space.");
  }
  return { record, files: files.sort((left, right) => left.path.localeCompare(right.path)),
    directories: [...directories].sort((left, right) => left.split("/").length - right.split("/").length ||
      left.localeCompare(right)), refusals };
};

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
};

const equalsHash = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && sameBytes(left, right);

/** Read the destination back and prove every block matches the causal index. */
const verifyFile = async (args: {
  file: MigrationFile;
  destination: MigrationDestination;
  hash: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
}): Promise<void> => {
  for (const block of args.file.blocks) {
    const bytes = await args.destination.readRange(args.file.path, Number(block.offset), block.size);
    if (bytes.length !== block.size || !equalsHash(await args.hash(bytes), block.hash)) {
      throw new Error(`Copied file failed verification: ${args.file.path}`);
    }
  }
};

const destinationHasFile = async (
  destination: MigrationDestination,
  file: MigrationFile,
): Promise<boolean> => {
  const entry = (await destination.listEntries()).find(value => value.path === file.path);
  return entry?.type === "file" && entry.size === file.size;
};

/**
 * Copy, then verify, then commit. Any refusal, interruption or verification
 * failure leaves the previous binding authoritative because the caller only
 * rebinds after this resolves.
 */
export const runFolderMigration = async (args: {
  plan: MigrationPlan;
  source: MigrationSource;
  destination: MigrationDestination;
  hash: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  saveRecord: (record: MigrationRecord) => Promise<void>;
  /** Leave the record in "verifying" so the caller can commit after rebind. */
  commitOnSuccess?: boolean;
  chunkSize?: number;
  signal?: AbortSignal;
}): Promise<MigrationRecord> => {
  if (args.plan.refusals.length) throw new Error(args.plan.refusals[0]);
  const chunkSize = args.chunkSize ?? 512 * 1024;
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > 4 * 1024 * 1024) {
    throw new Error("Invalid migration chunk size.");
  }
  const record: MigrationRecord = { ...args.plan.record };
  for (const directory of args.plan.directories) {
    args.signal?.throwIfAborted();
    const existing = (await args.destination.listEntries()).find(entry => entry.path === directory);
    if (!existing) await args.destination.makeDirectory(directory);
  }
  for (const file of args.plan.files) {
    args.signal?.throwIfAborted();
    const reuse = await destinationHasFile(args.destination, file);
    if (reuse) {
      // An interrupted run may already have written this file; verification below
      // decides whether the bytes are actually identical.
      await verifyFile({ file, destination: args.destination, hash: args.hash });
    } else {
      const sink = await args.destination.createSink(file.path, file.size, file.modifiedMs, file.blocks);
      try {
        for (let offset = 0; offset < file.size; offset += chunkSize) {
          args.signal?.throwIfAborted();
          const size = Math.min(chunkSize, file.size - offset);
          const sourcePath = file.sourcePath ?? file.path;
          const bytes = await args.source.readRange(sourcePath, offset, size);
          if (bytes.length !== size) throw new Error(`Source file changed during migration: ${sourcePath}`);
          await sink.write(offset, bytes);
        }
        await sink.commit();
      } catch (error) { await sink.abort(error); throw error; }
      await verifyFile({ file, destination: args.destination, hash: args.hash });
    }
    record.verifiedFiles += 1;
    await args.saveRecord({ ...record });
  }
  record.phase = "verifying";
  await args.saveRecord({ ...record });
  if (args.commitOnSuccess !== false) {
    record.phase = "committed";
    await args.saveRecord({ ...record });
  }
  return record;
};

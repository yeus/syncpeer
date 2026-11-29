import { sha256 } from "@noble/hashes/sha2.js";
import { readEncryptedRecord, writeEncryptedRecord } from "./encryptedRecord.js";
import type { ReplicaByteStorage } from "./replicaByteStorage.js";
import { assertReplicaPath } from "./replicaPaths.js";

/**
 * Read-through cache for provider previews of remote-only files.
 *
 * A released (browse-only) folder has no local replica, but a file manager may
 * still open one of its files. Those bytes are cached here as bounded encrypted
 * records instead of re-attaching the folder, which would restore a local copy
 * the user explicitly released. Nothing here makes a file a favorite.
 */
export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

const INDEX_NAME = ".syncpeer-provider-previews";
const BLOB_PREFIX = ".syncpeer-provider-preview-";
const MAX_ENTRIES = 32;
const MAX_INDEX_BYTES = 256 * 1024;

export interface PreviewEntry {
  folderId: string;
  path: string;
  size: number;
  modifiedMs: number;
  cachedAtMs: number;
  blob: string;
}

interface PreviewIndex {
  format: 1;
  entries: PreviewEntry[];
}

const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");

const blobNameFor = (folderId: string, path: string) =>
  `${BLOB_PREFIX}${hex(sha256(new TextEncoder().encode(`syncpeer.provider-preview.v1:${folderId}:${path}`))).slice(0, 32)}`;

const text = (value: unknown, label: string, maximum = 8192): string => {
  if (typeof value !== "string" || !value || value.length > maximum) throw new Error(`Invalid ${label}.`);
  return value;
};

const safeEntry = (value: unknown): PreviewEntry => {
  const entry = value as Partial<PreviewEntry>;
  if (!entry || typeof entry !== "object") throw new Error("Invalid provider preview entry.");
  const folderId = text(entry.folderId, "preview folder");
  const path = text(entry.path, "preview path", 4096);
  assertReplicaPath(path);
  if (!Number.isSafeInteger(entry.size) || entry.size! < 0 ||
    !Number.isSafeInteger(entry.modifiedMs) || entry.modifiedMs! < 0 ||
    !Number.isSafeInteger(entry.cachedAtMs) || entry.cachedAtMs! < 0) {
    throw new Error("Invalid provider preview entry.");
  }
  const blob = text(entry.blob, "preview record", 256);
  if (blob !== blobNameFor(folderId, path)) throw new Error("Invalid provider preview entry.");
  return { folderId, path, size: entry.size!, modifiedMs: entry.modifiedMs!, cachedAtMs: entry.cachedAtMs!, blob };
};

const readIndex = async (bytes: ReplicaByteStorage, folderKey: Uint8Array): Promise<PreviewIndex> => {
  const entry = await bytes.stat(INDEX_NAME);
  if (!entry) return { format: 1, entries: [] };
  if (entry.type !== "file" || entry.size > MAX_INDEX_BYTES) throw new Error("Invalid provider preview index.");
  const clear = await readEncryptedRecord({ size: entry.size,
    readRange: (offset, size) => bytes.readRange(INDEX_NAME, offset, size) }, folderKey, INDEX_NAME);
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clear)) as PreviewIndex;
    if (value?.format !== 1 || !Array.isArray(value.entries)) throw new Error("Invalid provider preview index.");
    return { format: 1, entries: value.entries.map(safeEntry).slice(0, MAX_ENTRIES * 4) };
  } finally { clear.fill(0); }
};

const writeIndex = async (bytes: ReplicaByteStorage, folderKey: Uint8Array,
  randomBytes: (size: number) => Uint8Array | Promise<Uint8Array>, index: PreviewIndex) => {
  const clear = new TextEncoder().encode(JSON.stringify({ format: 1, entries: index.entries }));
  try {
    await writeEncryptedRecord({ name: INDEX_NAME, bytes: clear, folderKey, randomBytes,
      createSink: (_info, size) => bytes.createSink(INDEX_NAME, size) });
    await bytes.flushChanges([INDEX_NAME]);
  } finally { clear.fill(0); }
};

/** A cached preview is only trusted when the remote metadata still matches it. */
export const readProviderPreview = async (bytes: ReplicaByteStorage, folderKey: Uint8Array,
  folderId: string, path: string, expected: { size: number; modifiedMs: number }) => {
  const index = await readIndex(bytes, folderKey);
  const entry = index.entries.find(value => value.folderId === folderId && value.path === path);
  if (!entry || entry.size !== expected.size || entry.modifiedMs !== expected.modifiedMs) return null;
  const blob = await bytes.stat(entry.blob);
  if (!blob || blob.type !== "file" || blob.size > PREVIEW_MAX_BYTES + 4096) return null;
  const clear = await readEncryptedRecord({ size: blob.size,
    readRange: (offset, size) => bytes.readRange(entry.blob, offset, size) }, folderKey, entry.blob);
  if (clear.length !== expected.size) { clear.fill(0); return null; }
  return { entry, bytes: clear };
};

/** Cache one preview and keep the cache bounded; the oldest record is evicted first. */
export const writeProviderPreview = async (bytes: ReplicaByteStorage, args: {
  folderKey: Uint8Array;
  randomBytes: (size: number) => Uint8Array | Promise<Uint8Array>;
  folderId: string;
  path: string;
  modifiedMs: number;
  bytes: Uint8Array;
}) => {
  assertReplicaPath(args.path);
  if (!args.bytes.length || args.bytes.length > PREVIEW_MAX_BYTES) {
    throw new Error("Only files up to 8 MiB can be opened without a local copy.");
  }
  const entry: PreviewEntry = { folderId: args.folderId, path: args.path, size: args.bytes.length,
    modifiedMs: args.modifiedMs, cachedAtMs: Date.now(), blob: blobNameFor(args.folderId, args.path) };
  await writeEncryptedRecord({ name: entry.blob, bytes: args.bytes, folderKey: args.folderKey,
    randomBytes: args.randomBytes, createSink: (_info, size) => bytes.createSink(entry.blob, size) });
  const index = await readIndex(bytes, args.folderKey);
  const entries = [entry, ...index.entries.filter(value =>
    value.folderId !== entry.folderId || value.path !== entry.path)];
  const evicted = entries.slice(MAX_ENTRIES);
  const kept = entries.slice(0, MAX_ENTRIES);
  await writeIndex(bytes, args.folderKey, args.randomBytes, { format: 1, entries: kept });
  for (const value of evicted) await bytes.remove(value.blob, false).catch(() => undefined);
  await bytes.flushChanges([entry.blob]);
  return entry;
};

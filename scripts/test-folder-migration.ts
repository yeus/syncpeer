import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "@noble/hashes/sha2.js";
import type { BepFileInfo } from "@syncpeer/core/filesystem";
import { planFolderMigration, runFolderMigration, type MigrationRecord } from "@syncpeer/core/filesystem";
import { randomBytes } from "node:crypto";
import { createDocumentFilesystem } from "@syncpeer/core/filesystem";
import { encodeDocumentId } from "@syncpeer/core/filesystem";
import { memoryDocumentStorage } from "./lan-test/replica-storage.ts";

const bytesOf = (size: number, seed: number) =>
  Uint8Array.from({ length: size }, (_, index) => (index * 7 + seed) % 251);

const blocksOf = (bytes: Uint8Array) =>
  Array.from({ length: Math.ceil(bytes.length / 131072) }, (_, index) => {
    const offset = index * 131072;
    const size = Math.min(131072, bytes.length - offset);
    return { offset, size, hash: sha256(bytes.slice(offset, offset + size)) };
  });

const publishedOf = (files: Record<string, Uint8Array>, directory = "dir"): BepFileInfo[] => ([
  { name: directory, type: 1, size: 0, blocks: [], modified_s: 1, modified_ns: 0,
    version: { counters: [{ id: "1", value: "1" }] } },
  ...Object.entries(files).map(([path, bytes]) => ({ name: path, type: 0, size: bytes.length,
    blocks: blocksOf(bytes), modified_s: 1000, modified_ns: 0,
    version: { counters: [{ id: "1", value: "2" }] } })),
  { name: "gone.txt", type: 0, size: 0, deleted: true, blocks: [], modified_s: 1, modified_ns: 0,
    version: { counters: [{ id: "1", value: "3" }] } },
]);

const memoryDestination = (options: { corrupt?: string } = {}) => {
  const files = new Map<string, Uint8Array>();
  const directories = new Set<string>();
  const writes: string[] = [];
  return {
    files, directories, writes,
    listEntries: async () => [
      ...[...directories].map(path => ({ path, type: "directory" as const, size: 0 })),
      ...[...files].map(([path, bytes]) => ({ path, type: "file" as const, size: bytes.length })),
    ],
    createSink: async (path: string, size: number) => {
      writes.push(path);
      const buffer = new Uint8Array(size);
      return {
        write: (offset: number, chunk: Uint8Array) => { buffer.set(chunk, offset); },
        commit: () => {
          if (options.corrupt === path && size > 0) buffer[0] = (buffer[0] + 1) % 256;
          files.set(path, buffer);
        },
        abort: () => {},
      };
    },
    makeDirectory: async (path: string) => { directories.add(path); },
    readRange: async (path: string, offset: number, size: number) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error("missing destination file");
      return bytes.slice(offset, offset + size);
    },
  };
};

const memorySource = (files: Map<string, Uint8Array>) => ({
  readRange: async (path: string, offset: number, size: number) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error("missing source file");
    return bytes.slice(offset, offset + size);
  },
});

const sourceFiles = () => new Map(Object.entries({
  "dir/a.txt": bytesOf(300, 1),
  "dir/nested/b.bin": bytesOf(200_000, 2),
}));

const nativeBinding = { storageBackend: "native" as const, nativeRootId: "native-1" };
const virtualBinding = { storageBackend: "virtual" as const };

test("virtual to native copies plaintext content and keeps the causal index untouched", async () => {
  const files = sourceFiles();
  const published = publishedOf(Object.fromEntries(files));
  const destination = memoryDestination();
  const records: MigrationRecord[] = [];
  const plan = planFolderMigration({ folderId: "photos", from: virtualBinding, to: nativeBinding,
    files: published, destinationEntries: [], availableBytes: 10_000_000 });
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(plan.files.map(file => file.path), ["dir/a.txt", "dir/nested/b.bin"]);
  assert.deepEqual(plan.directories, ["dir", "dir/nested"]);
  const record = await runFolderMigration({ plan, source: memorySource(files), destination,
    hash: sha256, saveRecord: value => { records.push(value); } });
  assert.equal(record.phase, "committed");
  assert.equal(record.verifiedFiles, 2);
  assert.deepEqual([...destination.files.keys()].sort(), ["dir/a.txt", "dir/nested/b.bin"]);
  assert.deepEqual([...destination.files.get("dir/a.txt")!], [...files.get("dir/a.txt")!],
    "Native content is the plaintext source, not a re-encryption");
  assert.deepEqual(records.map(value => value.phase), ["copying", "copying", "verifying", "committed"],
    "Every verified file is durable before the switch is committed");
  assert.equal(published.find(info => info.name === "dir/a.txt")!.version!.counters![0].value, "2",
    "Migration must not advance versions or create tombstones");
});

test("native to virtual copies through the encrypting destination", async () => {
  const files = sourceFiles();
  const destination = memoryDestination();
  const plan = planFolderMigration({ folderId: "photos", from: nativeBinding, to: virtualBinding,
    files: publishedOf(Object.fromEntries(files)), destinationEntries: [] });
  await runFolderMigration({ plan, source: memorySource(files), destination, hash: sha256,
    saveRecord: async () => {} });
  assert.equal(destination.files.size, 2);
});

test("insufficient space, conflicting destinations and unfinished publication are refused", () => {
  const published = publishedOf(Object.fromEntries(sourceFiles()));
  const base = { folderId: "photos", from: virtualBinding, to: nativeBinding, files: published };
  assert.match(planFolderMigration({ ...base, destinationEntries: [], availableBytes: 10 }).refusals[0]!,
    /enough free space/);
  assert.match(planFolderMigration({ ...base, availableBytes: null,
    destinationEntries: [{ path: "dir/a.txt", type: "directory", size: 0 }] }).refusals[0]!,
  /is a directory/);
  assert.match(planFolderMigration({ ...base, availableBytes: null,
    destinationEntries: [{ path: "dir/a.txt", type: "file", size: 9 }] }).refusals[0]!,
  /differs in size/);
  assert.match(planFolderMigration({ ...base, availableBytes: null, destinationEntries: [],
    pendingPublication: true }).refusals[0]!, /unfinished file publication/);
  assert.match(planFolderMigration({ ...base, to: virtualBinding, destinationEntries: [] }).refusals[0]!,
    /already uses the selected storage/);
});

test("a verification failure leaves the previous binding authoritative", async () => {
  const files = sourceFiles();
  const destination = memoryDestination({ corrupt: "dir/a.txt" });
  const plan = planFolderMigration({ folderId: "photos", from: virtualBinding, to: nativeBinding,
    files: publishedOf(Object.fromEntries(files)), destinationEntries: [] });
  const records: MigrationRecord[] = [];
  await assert.rejects(runFolderMigration({ plan, source: memorySource(files), destination, hash: sha256,
    saveRecord: value => { records.push(value); } }), /failed verification/);
  assert.ok(records.every(value => value.phase !== "committed"), "An unverified copy is never committed");
});

test("an interrupted copy resumes without rewriting correct files", async () => {
  const files = sourceFiles();
  const published = publishedOf(Object.fromEntries(files));
  const destination = memoryDestination();
  const first = planFolderMigration({ folderId: "photos", from: virtualBinding, to: nativeBinding,
    files: published, destinationEntries: [] });
  await assert.rejects(runFolderMigration({ plan: first, source: memorySource(files), destination,
    hash: sha256, saveRecord: async () => { throw new Error("interrupted"); } }), /interrupted/);
  const written = destination.writes.length;
  assert.equal(written, 1, "Exactly one file was durable before the interruption");
  const resumed = planFolderMigration({ folderId: "photos", from: virtualBinding, to: nativeBinding,
    files: published, destinationEntries: await destination.listEntries() });
  assert.deepEqual(resumed.refusals, []);
  const record = await runFolderMigration({ plan: resumed, source: memorySource(files), destination,
    hash: sha256, saveRecord: async () => {} });
  assert.equal(record.phase, "committed");
  assert.equal(record.verifiedFiles, 2);
  assert.deepEqual([...new Set(destination.writes)].sort(), ["dir/a.txt", "dir/nested/b.bin"],
    "Each file is written once across both runs");
});

test("a revoked destination grant aborts before any binding changes", async () => {
  const files = sourceFiles();
  const plan = planFolderMigration({ folderId: "photos", from: virtualBinding, to: nativeBinding,
    files: publishedOf(Object.fromEntries(files)), destinationEntries: [] });
  const destination = {
    listEntries: async () => { throw new Error("Selected folder permission was revoked."); },
    createSink: async () => { throw new Error("must not write"); },
    makeDirectory: async () => { throw new Error("must not write"); },
    readRange: async () => { throw new Error("must not read"); },
  };
  const records: MigrationRecord[] = [];
  await assert.rejects(runFolderMigration({ plan, source: memorySource(files), destination, hash: sha256,
    saveRecord: value => { records.push(value); } }), /permission was revoked/);
  assert.deepEqual(records, [], "nothing is recorded when the destination cannot be inspected");
});

test("an open document blocks a backend switch instead of losing its edits", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "migration-open-handle-fixture", deviceCounterId: "25", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const fileId = (await documents.create(rootId, "open.txt", false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, new TextEncoder().encode("unsaved edit"));
    await assert.rejects(documents.migrateFolderBackend("notes",
      { storageBackend: "native", nativeRootId: "notes-directory" }), /Close this folder's open documents/);
    await documents.flush(handle);
    await documents.release(handle);
    assert.equal((await documents.providerStat(fileId)).id, fileId, "the folder stayed on its original backend");
  } finally { await documents.close(); }
});

test("finalizing a switch removes only the previous encrypted copy", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "migration-finalize-fixture", deviceCounterId: "26", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const encoder = new TextEncoder();
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const fileId = (await documents.create(rootId, "entry.txt", false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, encoder.encode("kept content"));
    await documents.flush(handle);
    await documents.release(handle);
    const folder = (await documents.status()).folders.find(value => value.id === "notes")!;
    const privateFiles = () => roots.get(folder.storageId)!.files;
    const contentBefore = [...privateFiles().keys()].filter(name =>
      !name.startsWith(".syncpeer-") && name !== ".stfolder" && name !== ".stversions");
    assert.ok(contentBefore.length > 0, "the encrypted backend stored content before the switch");

    await documents.migrateFolderBackend("notes", { storageBackend: "native", nativeRootId: "notes-directory" });
    const record = await documents.folderMigrationStatus("notes");
    assert.equal(record?.phase, "committed");
    assert.equal(record?.from.storageBackend, "virtual");
    await assert.rejects(documents.finalizeFolderMigration("notes", false), /Confirm removing/);
    const outcome = await documents.finalizeFolderMigration("notes", true);
    assert.equal(outcome.kind, "encrypted-removed");

    const leftover = [...privateFiles().keys()].filter(name =>
      !name.startsWith(".syncpeer-") && name !== ".stfolder" && name !== ".stversions");
    assert.deepEqual(leftover, [], "the previous ciphertext content is gone");
    assert.ok(privateFiles().has(".syncpeer-replica-index"), "the causal index is kept");
    assert.equal(await documents.folderMigrationStatus("notes"), null, "the finished record is cleared");
    const read = await documents.open(fileId, "r");
    assert.equal(new TextDecoder().decode(await documents.read(read, 0, 12)), "kept content");
    await documents.release(read);
    assert.ok(roots.get("notes-directory")!.files.has("entry.txt"));
  } finally { await documents.close(); }
});

test("finalizing a switch to encrypted storage keeps the user's directory", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "migration-finalize-native-fixture", deviceCounterId: "27", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const encoder = new TextEncoder();
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "notes-directory" });
    const fileId = (await documents.create(encodeDocumentId("notes", ""), "entry.txt", false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, encoder.encode("native content"));
    await documents.flush(handle);
    await documents.release(handle);
    await documents.migrateFolderBackend("notes", { storageBackend: "virtual" });
    const outcome = await documents.finalizeFolderMigration("notes", true);
    assert.equal(outcome.kind, "directory-kept");
    assert.ok(roots.get("notes-directory")!.files.has("entry.txt"),
      "Syncpeer never deletes files from a directory the user selected");
    await assert.rejects(documents.finalizeFolderMigration("notes", true),
      /no completed storage migration/);
  } finally { await documents.close(); }
});

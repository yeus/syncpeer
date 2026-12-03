import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "@noble/hashes/sha2.js";
import type { BepFileInfo } from "@syncpeer/core/filesystem";
import { deriveUntrustedFolderCrypto, planFolderMigration, runFolderMigration, type MigrationRecord } from "@syncpeer/core/filesystem";
import { saveMigrationRecord } from "../packages/core/dist/sync/documentPrivateRecords.js";
import { randomBytes } from "node:crypto";
import { createDocumentFilesystem, peerListingFromEntries } from "@syncpeer/core/filesystem";
import { fingerprintForBlocks } from "../packages/core/dist/transfer/blockReuse.js";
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

test("a migration file can copy from a different source path and defer commit", async () => {
  const files = new Map([["remote/conflict.txt", bytesOf(5, 30)]]);
  const destination = memoryDestination();
  const source = files.get("remote/conflict.txt")!;
  const plan = {
    record: { format: 1 as const, folderId: "photos", from: virtualBinding, to: nativeBinding,
      phase: "copying" as const, startedAtMs: 1, verifiedFiles: 0 },
    files: [{ path: "local/conflict.txt.sync-conflict-fixture", sourcePath: "remote/conflict.txt",
      size: source.length, modifiedMs: 1000, blocks: blocksOf(source) }],
    directories: ["local"],
    refusals: [],
  };
  const records: MigrationRecord[] = [];
  const record = await runFolderMigration({ plan, source: memorySource(files), destination, hash: sha256,
    commitOnSuccess: false, saveRecord: value => { records.push(value); } });
  assert.equal(record.phase, "verifying");
  assert.ok(records.every(value => value.phase !== "committed"));
  assert.deepEqual([...destination.files.get("local/conflict.txt.sync-conflict-fixture")!], [...source]);
});

test("document conversion previews and merges an existing native directory", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-existing-directory-fixture", deviceCounterId: "28", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const writeVirtual = async (path: string, text: string) => {
    const fileId = (await documents.create(encodeDocumentId("camera", ""), path, false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, encoder.encode(text));
    await documents.flush(handle);
    await documents.release(handle);
    return fileId;
  };
  const writeNative = async (storage: Awaited<ReturnType<typeof openStorage>>, path: string, text: string) => {
    const bytes = encoder.encode(text);
    const sink = await storage.createSink(path, bytes.length);
    await sink.write(0, bytes);
    await sink.commit();
  };
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "camera", label: "Camera", password: "synthetic-camera-password" });
    const identicalId = await writeVirtual("identical.txt", "same");
    const conflictId = await writeVirtual("conflict.txt", "remote");
    await writeVirtual("remote-only.txt", "remote-only");

    const target = await openStorage("camera-native");
    await target.initializeReplica({ adoptExisting: true });
    await writeNative(target, "identical.txt", "same");
    await writeNative(target, "conflict.txt", "local");
    await writeNative(target, "local-only.txt", "local-only");

    const preview = await documents.folderConversionPreview("camera", "camera-native");
    assert.deepEqual(preview.refusals, []);
    assert.equal(preview.counts.identicalFiles, 1);
    assert.equal(preview.counts.conflicts, 1);
    assert.equal(preview.counts.conflictCopies, 1);
    assert.equal(preview.counts.localOnlyFiles, 1);
    assert.equal(preview.counts.remoteOnlyFiles, 1);
    assert.equal(preview.counts.uploads, 1);
    assert.equal(preview.counts.downloads, 1);

    await documents.startFolderConversion("camera", "camera-native", preview.planHash);
    const record = await documents.folderMigrationStatus("camera");
    assert.equal(record?.phase, "committed");
    assert.equal(record?.from.storageBackend, "virtual");
    assert.equal(record?.to.storageBackend, "native");
    const folder = (await documents.status()).folders.find(value => value.id === "camera")!;
    assert.equal(folder.storageBackend, "native");

    // A crash after rebind but before the committed record is written must be
    // promoted from the native binding without re-copying or losing cleanup.
    const crypto = await deriveUntrustedFolderCrypto("camera", "synthetic-camera-password");
    try {
      await saveMigrationRecord(roots.get(folder.storageId)!.storage, { folderKey: crypto.folderKey,
        randomBytes, record: { format: 1, folderId: "camera", from: { storageBackend: "virtual" },
          to: { storageBackend: "native", nativeRootId: "camera-native" }, phase: "verifying",
          startedAtMs: 1, verifiedFiles: 2 } });
    } finally { crypto.folderKey.fill(0); }
    assert.equal((await documents.folderMigrationStatus("camera"))?.phase, "committed",
      "a native binding with a verifying record is promoted after a crash");

    const nativeFiles = roots.get("camera-native")!.files;
    assert.equal(decoder.decode(nativeFiles.get("identical.txt")!.bytes), "same");
    assert.equal(decoder.decode(nativeFiles.get("conflict.txt")!.bytes), "local",
      "the local original keeps its path");
    assert.equal(decoder.decode(nativeFiles.get("local-only.txt")!.bytes), "local-only");
    assert.equal(decoder.decode(nativeFiles.get("remote-only.txt")!.bytes), "remote-only");
    const conflictCopy = [...nativeFiles.keys()].find(name => name.startsWith("conflict.txt.sync-conflict-"))!;
    assert.ok(conflictCopy, "the remote conflict content is preserved");
    assert.equal(decoder.decode(nativeFiles.get(conflictCopy)!.bytes), "remote");

    const read = await documents.open(encodeDocumentId("camera", "conflict.txt"), "r");
    assert.equal(decoder.decode(await documents.read(read, 0, 5)), "local");
    await documents.release(read);
    assert.equal((await documents.providerStat(encodeDocumentId("camera", "conflict.txt"))).id,
      encodeDocumentId("camera", "conflict.txt"));
    assert.equal((await documents.providerStat(identicalId)).id, identicalId);
    assert.equal((await documents.providerStat(conflictId)).id, conflictId);

    await assert.rejects(documents.cancelFolderConversion("camera"), /already completed/);
    assert.equal((await documents.folderMigrationStatus("camera"))?.phase, "committed",
      "cancelling a completed conversion must not clear its cleanup record");
    const outcome = await documents.finalizeFolderMigration("camera", true);
    assert.equal(outcome.kind, "encrypted-removed");
    assert.ok(nativeFiles.has("conflict.txt"), "cleanup never deletes the user's directory");
    assert.equal((await documents.providerStat(conflictId)).id, conflictId);
  } finally { await documents.close(); }
});

test("routine folder reconnection after a conversion keeps the native binding", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-reconnect-fixture", deviceCounterId: "33", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const credential = { id: "camera", label: "Camera", password: "synthetic-camera-password" };
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register(credential);
    const fileId = (await documents.create(encodeDocumentId("camera", ""), "photo.txt", false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, new TextEncoder().encode("photo"));
    await documents.flush(handle);
    await documents.release(handle);
    await (await openStorage("camera-native")).initializeReplica({ adoptExisting: true });
    const preview = await documents.folderConversionPreview("camera", "camera-native");
    await documents.startFolderConversion("camera", "camera-native", preview.planHash);

    // The shared-folder observer reconnects with the peer credential only; it
    // does not know (and must not need to know) the local storage binding.
    await documents.register(credential);
    const folder = (await documents.status()).folders.find(value => value.id === "camera")!;
    assert.equal(folder.storageBackend, "native");
    assert.equal(folder.nativeRootId, "camera-native");
    assert.ok(roots.get("camera-native")!.files.has("photo.txt"), "reconnecting leaves the directory intact");

    await assert.rejects(documents.register({ ...credential, storageBackend: "virtual" }),
      /storage backend requires migration/, "an explicit different backend is still refused");
    await assert.rejects(documents.register({ ...credential, storageBackend: "native", nativeRootId: "elsewhere" }),
      /storage backend requires migration/, "an explicit different directory is still refused");

    const outcome = await documents.finalizeFolderMigration("camera", true);
    assert.equal(outcome.kind, "encrypted-removed");
  } finally { await documents.close(); }
});

test("the conversion preview inspects a markerless direct directory read-only", async () => {
  const { openStorage: openBacking, roots } = memoryDocumentStorage();
  const direct = "camera-direct";
  const modes: string[] = [];
  // Production direct roots are registered read-only for a preview: they have no
  // replica marker yet, so a writable open fails its health check.
  const openStorage = async (id: string, mode?: "readOnly") => {
    const storage = await openBacking(id);
    const readOnly = mode === "readOnly";
    modes.push(`${id}:${readOnly ? "readOnly" : "writable"}`);
    if (id !== direct) return storage;
    const writable = () => { if (readOnly) throw new Error("Selected folder is read-only"); };
    return { ...storage,
      checkHealth: async () => {
        if (readOnly) return;
        if (!roots.get(direct)!.files.has(".stfolder")) {
          throw new Error("Replica folder marker unavailable or replaced");
        }
      },
      initializeReplica: async (options?: { adoptExisting?: boolean }) => {
        writable(); await storage.initializeReplica(options);
      },
      createSink: async (path: string, size: number) => { writable(); return storage.createSink(path, size); },
      makeDirectory: async (path: string) => { writable(); await storage.makeDirectory(path); },
      remove: async (path: string) => { writable(); await storage.remove(path); } };
  };
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-direct-path-fixture", deviceCounterId: "30", openStorage,
    profile: await openBacking("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const writeTarget = async (storage: Awaited<ReturnType<typeof openBacking>>, path: string, text: string) => {
    const bytes = encoder.encode(text);
    const sink = await storage.createSink(path, bytes.length);
    await sink.write(0, bytes);
    await sink.commit();
  };
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "camera", label: "Camera", password: "synthetic-camera-password" });
    for (const [path, text] of [["identical.txt", "same"], ["remote-only.txt", "remote"]] as const) {
      const fileId = (await documents.create(encodeDocumentId("camera", ""), path, false)).id;
      const handle = await documents.open(fileId, "w");
      await documents.write(handle, 0, encoder.encode(text));
      await documents.flush(handle);
      await documents.release(handle);
    }
    const existing = await openBacking(direct);
    await writeTarget(existing, "identical.txt", "same");
    await writeTarget(existing, "local-only.txt", "local");
    const before = [...roots.get(direct)!.files.keys()].sort();
    assert.equal(before.some(name => name.startsWith(".stfolder")), false,
      "an existing Downloads-like directory has no Syncpeer marker");
    modes.length = 0;

    const preview = await documents.folderConversionPreview("camera", direct);
    assert.deepEqual(preview.refusals, []);
    assert.equal(preview.counts.identicalFiles, 1);
    assert.equal(preview.counts.localOnlyFiles, 1);
    assert.equal(preview.counts.remoteOnlyFiles, 1);
    assert.deepEqual(modes.filter(value => value.startsWith(direct)), [`${direct}:readOnly`],
      "the preview opens the selected directory for inspection only");
    assert.deepEqual([...roots.get(direct)!.files.keys()].sort(), before,
      "a preview never writes, marks or adopts the selected directory");

    await documents.startFolderConversion("camera", direct, preview.planHash);
    assert.ok(modes.filter(value => value.startsWith(direct)).includes(`${direct}:writable`),
      "the confirmed conversion opens the directory for writing");
    assert.ok(roots.get(direct)!.files.has(".stfolder"),
      "the confirmed conversion adopts the directory through the normal scan");
    assert.equal((await documents.status()).folders.find(value => value.id === "camera")!.storageBackend,
      "native");
    assert.equal(decoder.decode(roots.get(direct)!.files.get("local-only.txt")!.bytes), "local",
      "the user's existing file keeps its path");
  } finally { await documents.close(); }
});

test("a changed target invalidates the confirmed conversion plan", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-stale-plan-fixture", deviceCounterId: "29", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const encoder = new TextEncoder();
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "camera", label: "Camera", password: "synthetic-camera-password" });
    await documents.create(encodeDocumentId("camera", ""), "remote.txt", false);
    const target = await openStorage("camera-native");
    await target.initializeReplica({ adoptExisting: true });
    const preview = await documents.folderConversionPreview("camera", "camera-native");
    const bytes = encoder.encode("changed after preview");
    const sink = await target.createSink("later.txt", bytes.length);
    await sink.write(0, bytes);
    await sink.commit();
    await assert.rejects(documents.startFolderConversion("camera", "camera-native", preview.planHash),
      /changed since the preview|preview again/i);
    assert.equal((await documents.status()).folders.find(value => value.id === "camera")!.storageBackend,
      undefined, "a stale confirmation never switches the binding");
  } finally { await documents.close(); }
});

test("the conversion preview compares a peer list and falls back to the last saved one", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-peer-listing-fixture", deviceCounterId: "29", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "camera", label: "Camera", password: "synthetic-camera-password" });
    const target = await openStorage("camera-native");
    await target.initializeReplica({ adoptExisting: true });
    const bytes = new TextEncoder().encode("already on the phone");
    const sink = await target.createSink("photo.jpg", bytes.length);
    await sink.write(0, bytes);
    await sink.commit();

    const none = await documents.folderConversionPreview("camera", "camera-native");
    assert.equal(none.peerComparison, null, "no peer list has been seen for this folder yet");

    const blocks = [{ offset: 0, size: bytes.length, hash: sha256(bytes) }];
    const listing = peerListingFromEntries("synthetic-phone", 1700000000000, [{ name: "photo.jpg",
      path: "photo.jpg", type: "file", size: bytes.length, modifiedMs: 1000, blocks,
      fingerprint: fingerprintForBlocks(blocks, bytes.length) }]);
    const live = await documents.folderConversionPreview("camera", "camera-native", listing);
    assert.equal(live.peerComparison?.identicalFiles, 1);
    assert.equal(live.planHash, none.planHash);

    const saved = await documents.folderConversionPreview("camera", "camera-native");
    assert.deepEqual(saved.peerComparison, live.peerComparison, "the last peer list is reused while offline");
    await assert.rejects(documents.folderConversionPreview("camera", "camera-native",
      { ...listing, files: [{ ...listing.files[0], path: "../escape" }] }), /Invalid|path/i);
  } finally { await documents.close(); }
});

test("an open document blocks the conversion preview", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-open-document-fixture", deviceCounterId: "30", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "camera", label: "Camera", password: "synthetic-camera-password" });
    const fileId = (await documents.create(encodeDocumentId("camera", ""), "open.txt", false)).id;
    const handle = await documents.open(fileId, "w");
    await assert.rejects(documents.folderConversionPreview("camera", "camera-native"),
      /Close this folder's open documents/);
    await documents.release(handle, true);
  } finally { await documents.close(); }
});

test("a failed conversion leaves the virtual binding and index authoritative", async () => {
  const base = memoryDocumentStorage();
  const baseOpen = base.openStorage;
  const openStorage = async (id: string) => {
    const storage = await baseOpen(id);
    if (id !== "camera-native") return storage;
    return { ...storage, createSink: async (path: string, size: number) => {
      if (path === "remote-only.txt") throw new Error("simulated destination failure");
      return storage.createSink(path, size);
    } };
  };
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "conversion-rollback-fixture", deviceCounterId: "31", openStorage,
    profile: await baseOpen("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const encoder = new TextEncoder();
  const writeVirtual = async (path: string, text: string) => {
    const fileId = (await documents.create(encodeDocumentId("camera", ""), path, false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, encoder.encode(text));
    await documents.flush(handle);
    await documents.release(handle);
  };
  const writeNative = async (storage: Awaited<ReturnType<typeof baseOpen>>, path: string, text: string) => {
    const bytes = encoder.encode(text);
    const sink = await storage.createSink(path, bytes.length);
    await sink.write(0, bytes);
    await sink.commit();
  };
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "camera", label: "Camera", password: "synthetic-camera-password" });
    await writeVirtual("remote-only.txt", "remote-only");
    const target = await baseOpen("camera-native");
    await target.initializeReplica({ adoptExisting: true });
    await writeNative(target, "local-only.txt", "local-only");
    const preview = await documents.folderConversionPreview("camera", "camera-native");
    await assert.rejects(documents.startFolderConversion("camera", "camera-native", preview.planHash),
      /simulated destination failure/);
    const folder = (await documents.status()).folders.find(value => value.id === "camera")!;
    assert.notEqual(folder.storageBackend, "native", "the old binding remains authoritative");
    assert.equal(await documents.folderMigrationStatus("camera"), null, "the failed record is cleared");
    assert.equal((await documents.providerStat(encodeDocumentId("camera", "remote-only.txt"))).id,
      encodeDocumentId("camera", "remote-only.txt"), "the virtual index was not tombstoned");
  } finally { await documents.close(); }
});

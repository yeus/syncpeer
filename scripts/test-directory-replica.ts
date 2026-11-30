import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  createDirectoryReplicaStorage,
  createEncryptedReplicaIndexStorage,
  createFolderReplica,
  deriveUntrustedFolderCrypto,
  replicaConflictName,
} from "@syncpeer/core/filesystem";
import type { BepFileInfo } from "@syncpeer/core/filesystem";
import { memoryReplicaStorage } from "./lan-test/replica-storage.ts";

const fileInfo = (name: string, bytes: Uint8Array, counter: number): BepFileInfo => ({
  name, type: 0, size: bytes.length, permissions: 0o600, no_permissions: true,
  modified_by: "9", block_size: 131072, modified_s: 1000, modified_ns: 0,
  version: { counters: [{ id: "9", value: String(counter) }] },
  blocks: [0, 131072, 262144].filter(offset => offset < bytes.length)
    .map(offset => ({ offset, size: Math.min(131072, bytes.length - offset),
      hash: sha256(bytes.slice(offset, offset + 131072)) })),
});

const syntheticBytes = (size: number) => Uint8Array.from({ length: size }, (_, index) => index % 251);

const nativeFolder = async (caseSensitivity: "sensitive" | "insensitive" = "sensitive") => {
  const content = memoryReplicaStorage();
  const privateStore = memoryReplicaStorage();
  const archived: string[] = [];
  const crypto = await deriveUntrustedFolderCrypto("synthetic-native-folder", "synthetic-password");
  const index = createEncryptedReplicaIndexStorage(privateStore.storage, {
    folderKey: crypto.folderKey, randomBytes, checkHealth: async () => {},
    hasContentEntries: async () => content.files.size > 0,
  });
  const storage = createDirectoryReplicaStorage(content.storage, {
    caseSensitivity,
    loadIndex: index.loadIndex, saveIndex: index.saveIndex,
    withLock: async operation => operation(), checkHealth: async () => {},
    archive: async path => { archived.push(path); },
  });
  const replica = createFolderReplica(storage, "1", sha256);
  return { content, privateStore, crypto, replica, archived };
};

test("directory replica writes real paths and keeps its index private", async () => {
  const { content, privateStore, crypto, replica } = await nativeFolder();
  const bytes = syntheticBytes(300);
  await replica.edit({ method: "mkdir", folderId: "synthetic-native-folder", path: "notes",
    expectedVersion: null, modifiedMs: 1000 });
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "notes/entry.txt",
    expectedVersion: null, modifiedMs: 1000, source: { size: bytes.length, readRange: async (offset, size) => bytes.slice(offset, offset + size) } });
  assert.deepEqual(content.files.get("notes/entry.txt")?.bytes, bytes);
  assert.ok(!privateStore.files.has("notes/entry.txt"), "Private store must not duplicate native content");
  assert.ok(privateStore.files.has(".syncpeer-replica-index"), "Replica index belongs in the private store");
  const index = (await replica.publishedFiles()).find(info => info.name === "notes/entry.txt")!;
  assert.equal(index.size, bytes.length);
  assert.ok(index.version?.counters?.length, "Native files carry causal versions");
  crypto.folderKey.fill(0);
});

test("directory replica receives remote files at their real names and preserves conflicts", async () => {
  const { content, crypto, replica } = await nativeFolder();
  const remote = syntheticBytes(140000);
  await replica.receive!("synthetic-native-folder", [fileInfo("shared/report.txt", remote, 2)],
    async (_path, offset, size) => remote.slice(offset, offset + size));
  assert.deepEqual(content.files.get("shared/report.txt")?.bytes, remote);
  assert.equal([...content.files.keys()].filter(path => path.startsWith(".syncpeer-")).length, 0,
    "Received files must not leave private records in the user-visible directory");

  const local = syntheticBytes(64);
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "shared/report.txt",
    expectedVersion: (await replica.publishedFiles()).find(info => info.name === "shared/report.txt")?.version ?? null,
    modifiedMs: 2000, source: { size: local.length, readRange: async (offset, size) => local.slice(offset, offset + size) } });
  await replica.receive!("synthetic-native-folder", [fileInfo("shared/report.txt", remote, 3)],
    async (_path, offset, size) => remote.slice(offset, offset + size));
  const conflicts = [...content.files.keys()].filter(path => path.includes(".sync-conflict-"));
  assert.equal(conflicts.length, 1, "Concurrent edits must survive as one conflict copy");
  assert.ok(conflicts[0].startsWith("shared/report.txt"), "Conflict copies stay next to the original");
  assert.match(conflicts[0], /\.sync-conflict-[0-9a-f]{20}$/);
  crypto.folderKey.fill(0);
});

test("directory replica adopts out-of-band directory writes as local versions", async () => {
  const { content, crypto, replica } = await nativeFolder();
  const first = syntheticBytes(10);
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "edited.txt",
    expectedVersion: null, modifiedMs: 1000, source: { size: first.length, readRange: async (offset, size) => first.slice(offset, offset + size) } });
  const before = (await replica.publishedFiles()).find(info => info.name === "edited.txt")!;
  const external = syntheticBytes(42);
  await content.storage.createSink("edited.txt", external.length).then(async sink => {
    await sink.write(0, external); await sink.commit();
  });
  const after = (await replica.scan()).find(info => info.name === "edited.txt")!;
  assert.equal(after.size, external.length, "An external write is a new local version");
  assert.notDeepEqual(after.version, before.version);
  assert.ok(after.version!.counters!.some(counter => counter.id === "1"), "The local device counter advances");
  crypto.folderKey.fill(0);
});

test("directory replica fails closed when the content changes during receive", async () => {
  const { content, privateStore, crypto, replica } = await nativeFolder();
  const remote = syntheticBytes(200);
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "racing.txt",
    expectedVersion: null, modifiedMs: 1000, source: { size: remote.length, readRange: async (offset, size) => remote.slice(offset, offset + size) } });
  let revision = 0;
  const racing = { ...content.storage, listEntries: async () => (await content.storage.listEntries())
    .map(entry => entry.path === "racing.txt" ? { ...entry, revision: `external-${++revision}` } : entry) };
  const cryptoIndex = createEncryptedReplicaIndexStorage(privateStore.storage, {
    folderKey: crypto.folderKey, randomBytes, checkHealth: async () => {},
    hasContentEntries: async () => content.files.size > 0,
  });
  const storage = createDirectoryReplicaStorage(racing, {
    caseSensitivity: "sensitive",
    loadIndex: cryptoIndex.loadIndex, saveIndex: cryptoIndex.saveIndex,
    withLock: async operation => operation(), checkHealth: async () => {},
    archive: async () => {},
  });
  const racingReplica = createFolderReplica(storage, "1", sha256);
  await assert.rejects(async () => racingReplica.receive!("synthetic-native-folder",
    [fileInfo("racing.txt", syntheticBytes(50), 5)], async (_path, offset, size) => remote.slice(offset, offset + size)),
  /changed during/);
  crypto.folderKey.fill(0);
});

test("directory replica refuses to start without its private index", async () => {
  const content = memoryReplicaStorage();
  const crypto = await deriveUntrustedFolderCrypto("synthetic-native-folder", "synthetic-password");
  await content.storage.createSink("existing.txt", 3).then(async sink => {
    await sink.write(0, Uint8Array.of(1, 2, 3)); await sink.commit();
  });
  const privateStore = memoryReplicaStorage();
  const index = createEncryptedReplicaIndexStorage(privateStore.storage, {
    folderKey: crypto.folderKey, randomBytes, checkHealth: async () => {},
    hasContentEntries: async () => content.files.size > 0,
  });
  const replica = createFolderReplica(createDirectoryReplicaStorage(content.storage, {
    caseSensitivity: "sensitive",
    loadIndex: index.loadIndex, saveIndex: index.saveIndex,
    withLock: async operation => operation(), checkHealth: async () => {}, archive: async () => {},
  }), "1", sha256);
  await assert.rejects(replica.scan(), /index is missing/,
    "Existing native content without history must fail closed instead of minting new versions");
  crypto.folderKey.fill(0);
});

test("native bulk loss needs one explicit confirmation before tombstones", async () => {
  const { content, privateStore, crypto } = await (async () => {
    const content = memoryReplicaStorage();
    const privateStore = memoryReplicaStorage();
    const crypto = await deriveUntrustedFolderCrypto("synthetic-native-folder", "synthetic-password");
    return { content, privateStore, crypto };
  })();
  const index = createEncryptedReplicaIndexStorage(privateStore.storage, {
    folderKey: crypto.folderKey, randomBytes, checkHealth: async () => {},
    hasContentEntries: async () => content.files.size > 0,
  });
  let confirmations = 0;
  let confirmed = false;
  const storage = createDirectoryReplicaStorage(content.storage, {
    caseSensitivity: "sensitive",
    loadIndex: index.loadIndex, saveIndex: index.saveIndex,
    withLock: async operation => operation(), checkHealth: async () => {}, archive: async () => {},
    bulkLossPolicy: { minimumMissing: 2, fractionPercent: 50 },
    confirmBulkLoss: async plan => { confirmations += 1; return confirmed && plan.missing >= 2; },
  });
  const replica = createFolderReplica(storage, "1", sha256);
  await replica.edit({ method: "mkdir", folderId: "synthetic-native-folder", path: "docs",
    expectedVersion: null, modifiedMs: 1000 });
  for (const name of ["docs/a.txt", "docs/b.txt", "docs/c.txt"]) {
    const bytes = syntheticBytes(4);
    await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: name,
      expectedVersion: null, modifiedMs: 1000,
      source: { size: bytes.length, readRange: async (offset, size) => bytes.slice(offset, offset + size) } });
  }
  // The user (or an unmounted volume) removes two of three files outside Syncpeer.
  await content.storage.remove("docs/a.txt", false);
  await content.storage.remove("docs/b.txt", false);
  await assert.rejects(replica.scan(), /lost 2 of 4 known files/,
    "A bulk loss must be refused instead of propagating tombstones");
  assert.equal(confirmations, 1);
  assert.equal((await replica.publishedFiles()).filter(info => !info.deleted).length, 4,
    "The refused scan must not have rewritten the index");
  confirmed = true;
  const confirmedIndex = await replica.scan();
  assert.ok(confirmations >= 2, "The confirmed scan reuses the explicit confirmation for both probes");
  assert.equal(confirmedIndex.filter(info => !info.deleted).length, 2,
    "Directories and the surviving file remain; the confirmed deletions are recorded");
  assert.equal(confirmedIndex.filter(info => info.deleted).length, 2);
  crypto.folderKey.fill(0);
});

test("bulk loss policy defaults protect ordinary folders", async () => {
  const { planBulkLoss, defaultBulkLossPolicy } = await import("@syncpeer/core/filesystem");
  const known = Array.from({ length: 40 }, (_, index) => `file-${index}.txt`);
  assert.deepEqual(planBulkLoss({ known, present: new Set(known.slice(0, 39)) }),
    { blocked: false, missing: 1, known: 40 }, "A single deletion is an ordinary edit");
  assert.deepEqual(planBulkLoss({ known, present: new Set(known.slice(0, 30)) }).blocked, true,
    "A quarter of the folder disappearing needs confirmation");
  assert.deepEqual(planBulkLoss({ known: known.slice(0, 8), present: new Set() }),
    { blocked: true, missing: 8, known: 8 });
  assert.equal(defaultBulkLossPolicy.minimumMissing, 8);
});

test("an unreadable native root fails the scan instead of inferring deletions", async () => {
  const { content, privateStore, crypto } = await (async () => {
    const content = memoryReplicaStorage();
    const privateStore = memoryReplicaStorage();
    const crypto = await deriveUntrustedFolderCrypto("synthetic-native-folder", "synthetic-password");
    return { content, privateStore, crypto };
  })();
  const index = createEncryptedReplicaIndexStorage(privateStore.storage, {
    folderKey: crypto.folderKey, randomBytes, checkHealth: async () => {},
    hasContentEntries: async () => content.files.size > 0,
  });
  let readable = true;
  const storage = createDirectoryReplicaStorage(content.storage, {
    caseSensitivity: "sensitive",
    loadIndex: index.loadIndex, saveIndex: index.saveIndex,
    withLock: async operation => operation(),
    checkHealth: async () => { if (!readable) throw new Error("Selected folder is unavailable."); },
    archive: async () => {},
  });
  const replica = createFolderReplica(storage, "1", sha256);
  const bytes = syntheticBytes(6);
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "kept.txt",
    expectedVersion: null, modifiedMs: 1000, source: { size: bytes.length, readRange: async (offset, size) => bytes.slice(offset, offset + size) } });
  const before = await replica.publishedFiles();
  // Permission loss, an unmounted volume or a revoked grant must never look empty.
  readable = false;
  await assert.rejects(replica.scan(), /unavailable/);
  assert.deepEqual(await replica.publishedFiles(), before,
    "A failed scan leaves the index, and therefore the peer-visible state, untouched");
  readable = true;
  assert.deepEqual((await replica.scan()).filter(info => !info.deleted).map(info => info.name), ["kept.txt"]);
  crypto.folderKey.fill(0);
});

test("a remote index without an entry is not a deletion", async () => {
  const { content, privateStore, crypto } = await (async () => {
    const content = memoryReplicaStorage();
    const privateStore = memoryReplicaStorage();
    const crypto = await deriveUntrustedFolderCrypto("synthetic-native-folder", "synthetic-password");
    return { content, privateStore, crypto };
  })();
  const index = createEncryptedReplicaIndexStorage(privateStore.storage, {
    folderKey: crypto.folderKey, randomBytes, checkHealth: async () => {},
    hasContentEntries: async () => content.files.size > 0,
  });
  const storage = createDirectoryReplicaStorage(content.storage, {
    caseSensitivity: "sensitive",
    loadIndex: index.loadIndex, saveIndex: index.saveIndex, withLock: async operation => operation(),
    checkHealth: async () => {}, archive: async () => {},
  });
  const replica = createFolderReplica(storage, "1", sha256);
  const bytes = syntheticBytes(4);
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "local-only.txt",
    expectedVersion: null, modifiedMs: 1000, source: { size: bytes.length, readRange: async (offset, size) => bytes.slice(offset, offset + size) } });
  // A peer that stops sharing (or an unshared folder) simply sends nothing; only
  // an explicit tombstone may withdraw local content.
  await replica.receive!("synthetic-native-folder", [], async () => assert.fail("no blocks expected"));
  assert.deepEqual((await replica.scan()).filter(info => !info.deleted).map(info => info.name),
    ["local-only.txt"], "Missing remote entries never become local deletions");
  crypto.folderKey.fill(0);
});

test("native folders converge both ways after local adoption", async () => {
  const a = await nativeFolder();
  const b = await nativeFolder();
  const bytesA = syntheticBytes(37), bytesB = syntheticBytes(53);
  const write = (replica: typeof a.replica, name: string, bytes: Uint8Array) =>
    replica.edit({ method: "write", folderId: "synthetic-native-folder", path: name,
      expectedVersion: null, modifiedMs: 1000,
      source: { size: bytes.length, readRange: async (offset, size) => bytes.slice(offset, offset + size) } });
  await write(a.replica, "from-a.txt", bytesA);
  await write(b.replica, "from-b.txt", bytesB);
  const exchange = async (from: typeof a, to: typeof b) => {
    const files = await from.replica.publishedFiles();
    await to.replica.receive!("synthetic-native-folder", files, from.replica.readBlock);
  };
  await exchange(a, b);
  await exchange(b, a);
  for (const side of [a, b]) {
    assert.deepEqual(side.content.files.get("from-a.txt")?.bytes, bytesA);
    assert.deepEqual(side.content.files.get("from-b.txt")?.bytes, bytesB);
  }
  a.crypto.folderKey.fill(0);
  b.crypto.folderKey.fill(0);
});

const writeOutOfBand = async (content: ReturnType<typeof memoryReplicaStorage>, path: string, bytes: Uint8Array) => {
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const parent = parts.slice(0, depth).join("/");
    if (!content.files.has(parent)) await content.storage.makeDirectory(parent);
  }
  const sink = await content.storage.createSink(path, bytes.length);
  await sink.write(0, bytes);
  await sink.commit();
};

test("case-insensitive scan refuses before rewriting the index or creating tombstones", async () => {
  const { content, crypto, replica } = await nativeFolder("insensitive");
  await replica.scan();
  const before = await replica.publishedFiles();
  await writeOutOfBand(content, "Photos/a.txt", syntheticBytes(3));
  await writeOutOfBand(content, "photos/b.txt", syntheticBytes(5));
  const filesBefore = [...content.files.keys()].sort();

  await assert.rejects(replica.scan(), /case-insensitive/i);
  assert.deepEqual(await replica.publishedFiles(), before);
  assert.deepEqual([...content.files.keys()].sort(), filesBefore,
    "the failed scan must not remove or rewrite either local file");
  crypto.folderKey.fill(0);
});

test("case-sensitive scan preserves case-distinct paths", async () => {
  const { content, crypto, replica } = await nativeFolder("sensitive");
  await replica.scan();
  await writeOutOfBand(content, "Photos/a.txt", syntheticBytes(3));
  await writeOutOfBand(content, "photos/b.txt", syntheticBytes(5));
  const files = await replica.scan();
  assert.deepEqual(files.filter(file => Number(file.type ?? 0) === 0).map(file => file.name).sort(),
    ["Photos/a.txt", "photos/b.txt"]);
  crypto.folderKey.fill(0);
});

test("case-insensitive receive refuses before writes and leaves the index unchanged", async () => {
  const { content, crypto, replica } = await nativeFolder("insensitive");
  await replica.scan();
  await writeOutOfBand(content, "photos/a.txt", syntheticBytes(3));
  await replica.scan();
  const filesBefore = [...content.files.keys()].sort();
  const indexBefore = await replica.publishedFiles();
  const remoteBytes = syntheticBytes(7);
  await assert.rejects(replica.receive!("synthetic-native-folder",
    [fileInfo("Photos/a.txt", remoteBytes, 2)],
    async (_path, offset, size) => remoteBytes.slice(offset, offset + size)), /case-insensitive/i);
  assert.deepEqual([...content.files.keys()].sort(), filesBefore);
  assert.equal(content.files.has("Photos/a.txt"), false, "the colliding remote path is never written");
  assert.deepEqual(await replica.publishedFiles(), indexBefore);
  crypto.folderKey.fill(0);
});

test("case-sensitive receive accepts case-distinct remote paths", async () => {
  const { content, crypto, replica } = await nativeFolder("sensitive");
  await replica.scan();
  await writeOutOfBand(content, "photos/a.txt", syntheticBytes(3));
  const remoteBytes = syntheticBytes(7);
  await replica.receive!("synthetic-native-folder", [fileInfo("Photos/a.txt", remoteBytes, 2)],
    async (_path, offset, size) => remoteBytes.slice(offset, offset + size));
  assert.deepEqual(content.files.get("photos/a.txt")?.bytes, syntheticBytes(3));
  assert.deepEqual(content.files.get("Photos/a.txt")?.bytes, remoteBytes);
  crypto.folderKey.fill(0);
});

test("case-insensitive receive refuses a conflict destination that collides only by case", async () => {
  const { content, crypto, replica } = await nativeFolder("insensitive");
  await replica.scan();
  const localBytes = syntheticBytes(4);
  await replica.edit({ method: "write", folderId: "synthetic-native-folder", path: "a.txt",
    expectedVersion: null, modifiedMs: 1000,
    source: { size: localBytes.length, readRange: async (offset, size) => localBytes.slice(offset, offset + size) } });
  const localInfo = (await replica.publishedFiles()).find(info => info.name === "a.txt")!;
  const remoteBytes = syntheticBytes(6);
  const remoteInfo = { ...fileInfo("a.txt", remoteBytes, 2), modified_s: 2000 };
  const conflictName = replicaConflictName("a.txt", localInfo);
  await writeOutOfBand(content, conflictName.toUpperCase(), syntheticBytes(2));
  await replica.scan();
  const filesBefore = [...content.files.keys()].sort();
  const indexBefore = await replica.publishedFiles();

  await assert.rejects(replica.receive!("synthetic-native-folder", [remoteInfo],
    async (_path, offset, size) => remoteBytes.slice(offset, offset + size)), /case-insensitive/i);
  assert.deepEqual([...content.files.keys()].sort(), filesBefore);
  assert.equal(content.files.has(conflictName), false, "the lowercase conflict destination is never written");
  assert.deepEqual(await replica.publishedFiles(), indexBefore);
  crypto.folderKey.fill(0);
});

test("case-insensitive local edits refuse before creating a colliding path", async () => {
  const { content, crypto, replica } = await nativeFolder("insensitive");
  await replica.scan();
  await writeOutOfBand(content, "photos/b.txt", syntheticBytes(4));
  await replica.scan();
  const before = [...content.files.keys()].sort();
  const bytes = syntheticBytes(5);
  await assert.rejects(replica.edit!({ method: "write", folderId: "synthetic-native-folder",
    path: "Photos/a.txt", expectedVersion: null, modifiedMs: 1000,
    source: { size: bytes.length, readRange: async (offset, size) => bytes.slice(offset, offset + size) } }),
  /case-insensitive/i);
  assert.equal(content.files.has("Photos/a.txt"), false);
  assert.deepEqual([...content.files.keys()].sort(), before);
  crypto.folderKey.fill(0);
});

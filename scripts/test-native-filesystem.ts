import assert from "node:assert/strict";
import test from "node:test";
import { createNativeFilesystem, type NativeFilesystemRequest } from "@syncpeer/core/filesystem";

test("native stat uses one bounded lookup instead of enumerating parent directories", async () => {
  const fs = await createNativeFilesystem(async request => {
    if (request.operation === "register") return 1;
    if (request.operation === "list") assert.fail("Stat must not enumerate a catalog");
    if (request.operation === "stat") { assert.equal(request.path, "missing/child"); return null; }
    return null;
  }, "/synthetic-root");
  assert.equal(await fs.stat("missing/child"), null);
  await fs.close();
});

test("native replica transactions serialize and release the OS lock after failure", async () => {
  const events: string[] = [];
  const fs = await createNativeFilesystem(async request => {
    events.push(request.operation);
    return request.operation === "register" ? 1 : null;
  }, "/synthetic-root");
  await fs.initializeReplica();
  const first = fs.withLock(async () => { events.push("first"); throw new Error("synthetic failure"); });
  const second = fs.withLock(async () => { events.push("second"); await fs.checkHealth(); return 42; });
  await assert.rejects(first, /synthetic failure/);
  assert.equal(await second, 42);
  await fs.close();
  assert.deepEqual(events, ["register", "initializeReplica", "acquire", "first", "unlock", "acquire", "second", "checkHealth", "unlock", "release"]);
});

test("closing native storage drains transactions before releasing its root", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const events: string[] = [];
  const fs = await createNativeFilesystem(async request => {
    events.push(request.operation);
    return request.operation === "register" ? 1 : null;
  }, "/synthetic-root");
  const transaction = fs.withLock(async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  const closing = fs.close();
  await assert.rejects(fs.withLock(async () => {}), /closed/i);
  assert.equal(events.includes("release"), false);
  finish.resolve();
  await Promise.all([transaction, closing]);
  assert.deepEqual(events, ["register", "acquire", "unlock", "release"]);
});

test("native filesystem adapter maps directory entries and bounded reads without crypto", async () => {
  const requests: NativeFilesystemRequest[] = [];
  const fs = await createNativeFilesystem(async request => {
    requests.push(request);
    if (request.operation === "register") return 7;
    if (request.operation === "list") return request.path === ""
      ? [{ name: "nested", kind: "directory", size: 0, modifiedMs: 1, revision: "dir" }]
      : [{ name: "file", kind: "file", size: 3, modifiedMs: 2, revision: "file" }];
    if (request.operation === "read") return [1, 2, 3];
    if (request.operation === "stat") return request.path === "nested/file"
      ? { name: "file", kind: "file", size: 3, modifiedMs: 2, revision: "file" } : null;
    return null;
  }, "/synthetic-root");
  const entries = await fs.listEntries();
  assert.deepEqual(entries.map(entry => entry.path), ["nested", "nested/file"]);
  assert.deepEqual(await fs.stat("nested/file"), entries[1]);
  assert.equal(await fs.stat("missing"), null);
  assert.deepEqual(await fs.readRange("nested/file", 0, 3), new Uint8Array([1, 2, 3]));
  const count = requests.length;
  await assert.rejects(fs.readRange("../escape", 0, 1));
  await assert.rejects(fs.readRange("nested/file", 0, 131073));
  assert.equal(requests.length, count);
  await fs.close();
  await fs.close();
  await assert.rejects(fs.listEntries(), /closed/i);
  assert.equal(requests.filter(request => request.operation === "release").length, 1);
});

test("native filesystem adapter keeps bulk bytes on the binary path", async () => {
  const requests: string[] = [];
  const binaryReads: Array<{ rootId: number; path: string; offset: number; size: number }> = [];
  const binaryWrites: Array<{ writerId: number; offset: number; bytes: Uint8Array }> = [];
  const wholeReads: Array<{ rootId: number; path: string; maxSize: number }> = [];
  const wholeWrites: Array<{ rootId: number; path: string; bytes: Uint8Array }> = [];
  const wholeReadBatches: Array<{ rootId: number; paths: readonly string[]; maxTotalSize: number }> = [];
  const wholeWriteBatches: Array<{ rootId: number; files: readonly { path: string; bytes: Uint8Array }[] }> = [];
  let malformedReadBatch = false;
  const fs = await createNativeFilesystem(async request => {
    requests.push(request.operation);
    if (request.operation === "register") return 7;
    if (request.operation === "begin") return 11;
    return null;
  }, "/synthetic-root", {
    read: async request => {
      binaryReads.push(request);
      return Uint8Array.of(1, 2, 3);
    },
    write: async request => { binaryWrites.push({ ...request, bytes: request.bytes.slice() }); },
    readFile: async request => { wholeReads.push(request); return Uint8Array.of(7, 8, 9); },
    writeFile: async request => { wholeWrites.push({ ...request, bytes: request.bytes.slice() }); },
    readFiles: async request => {
      wholeReadBatches.push({ ...request, paths: [...request.paths] });
      if (malformedReadBatch) return [];
      return request.paths.map((_, index) => Uint8Array.of(index + 12));
    },
    writeFiles: async request => {
      wholeWriteBatches.push({ ...request, files: request.files.map(file => ({ ...file, bytes: file.bytes.slice() })) });
    },
  });
  assert.deepEqual(await fs.readRange("file", 4, 3), Uint8Array.of(1, 2, 3));
  const sink = await fs.createSink("file", 3);
  await sink.write(0, Uint8Array.of(4, 5, 6));
  await sink.commit();
  assert.deepEqual(binaryReads, [{ rootId: 7, path: "file", offset: 4, size: 3 }]);
  assert.deepEqual(binaryWrites, [{ writerId: 11, offset: 0, bytes: Uint8Array.of(4, 5, 6) }]);
  assert.deepEqual(await fs.readFile("record", 16), Uint8Array.of(7, 8, 9));
  await fs.writeFile("record", Uint8Array.of(10, 11));
  assert.deepEqual(wholeReads, [{ rootId: 7, path: "record", maxSize: 16 }]);
  assert.deepEqual(wholeWrites, [{ rootId: 7, path: "record", bytes: Uint8Array.of(10, 11) }]);
  assert.deepEqual(await fs.readFiles(["record-a", "record-b"], 16), [Uint8Array.of(12), Uint8Array.of(13)]);
  await fs.writeFiles([{ path: "record-a", bytes: Uint8Array.of(14) }, { path: "record-b", bytes: Uint8Array.of(15) }]);
  assert.deepEqual(wholeReadBatches, [{ rootId: 7, paths: ["record-a", "record-b"], maxTotalSize: 16 }]);
  assert.deepEqual(wholeWriteBatches, [{ rootId: 7,
    files: [{ path: "record-a", bytes: Uint8Array.of(14) }, { path: "record-b", bytes: Uint8Array.of(15) }] }]);
  malformedReadBatch = true;
  await assert.rejects(fs.readFiles(["record-a", "record-b"], 16), /response/i);
  malformedReadBatch = false;
  await assert.rejects(fs.readFiles(["record"], 0), /limit/i);
  assert.equal(requests.includes("read"), false);
  assert.equal(requests.includes("write"), false);
  assert.deepEqual(requests, ["register", "begin", "commit"]);
  await fs.close();
});
test("native filesystem batches regular-file cleanup into one bridge request", async () => {
  const requests: NativeFilesystemRequest[] = [];
  const fs = await createNativeFilesystem(async request => {
    requests.push(request);
    return request.operation === "register" ? 7 : null;
  }, "/synthetic-root");
  await fs.removeFiles([".syncpeer-draft-test/head", ".syncpeer-draft-test/chunk-0"]);
  const removal = requests.find(request => request.operation === "removeFiles");
  assert.deepEqual(removal, { operation: "removeFiles", rootId: 7,
    paths: [".syncpeer-draft-test/head", ".syncpeer-draft-test/chunk-0"] });
  await assert.rejects(fs.removeFiles([]), /removal batch/i);
  await assert.rejects(fs.removeFiles(["same", "same"]), /duplicate/i);
  await fs.close();
});

test("native root closure waits for accepted I/O and rejects new work", async () => {
  const events: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const fs = await createNativeFilesystem(async request => {
    events.push(request.operation);
    if (request.operation === "register") return 1;
    if (request.operation === "read") { await pending; return [4]; }
    return null;
  }, "/synthetic-root");
  const reading = fs.readRange("file", 0, 1);
  const closing = fs.close();
  await assert.rejects(fs.readRange("file", 0, 1), /closed/i);
  assert.equal(events.includes("release"), false);
  finish();
  await reading;
  await closing;
  assert.deepEqual(events, ["register", "read", "release"]);
});

test("native staged sinks stop accepting writes after commit or cancellation", async () => {
  const events: string[] = [];
  const fs = await createNativeFilesystem(async request => {
    events.push(request.operation);
    return request.operation === "register" ? 1 : request.operation === "begin" ? 2 : null;
  }, "/synthetic-root");
  const sink = await fs.createSink("file", 3);
  await sink.write(0, new Uint8Array([1, 2, 3]));
  await sink.commit();
  await sink.abort(new Error("late cancellation"));
  await assert.rejects(Promise.resolve().then(() => sink.write(0, new Uint8Array([4]))), /closed/i);
  assert.deepEqual(events, ["register", "begin", "write", "commit"]);
  const cancelled = await fs.createSink("cancelled", 3);
  await cancelled.abort(new Error("cancelled"));
  await assert.rejects(Promise.resolve().then(() => cancelled.commit()), /closed/i);
  await fs.close();
});

test("native adapter rejects malformed byte responses and unsafe directory entries", async () => {
  const fs = await createNativeFilesystem(async request => {
    if (request.operation === "register") return 1;
    if (request.operation === "read") return [256];
    if (request.operation === "list") return [{ name: "../escape", kind: "file", size: 1, modifiedMs: 0, revision: "fixture" }];
    return null;
  }, "/synthetic-root");
  try {
    await assert.rejects(fs.readRange("file", 0, 1), /bytes/i);
    await assert.rejects(fs.listEntries(), /entry|path/i);
  } finally { await fs.close(); }
});

test("only an explicit read-only request registers an inspection handle", async () => {
  const requests: NativeFilesystemRequest[] = [];
  const request = async (value: NativeFilesystemRequest) => {
    requests.push(value);
    return value.operation === "register" ? 1 : null;
  };
  const readable = await createNativeFilesystem(request, "/synthetic-root", undefined, { readOnly: true });
  assert.equal((requests[0] as { readOnly?: boolean }).readOnly, true,
    "a preview asks the storage for an inspection-only handle");
  await readable.close();
  requests.length = 0;
  const writable = await createNativeFilesystem(request, "/synthetic-root");
  assert.equal("readOnly" in (requests[0] as Record<string, unknown>), false,
    "a normal folder open keeps the strict writable registration");
  await writable.close();
});

test("native storage exposes reported case sensitivity and conservatively defaults unknown", async () => {
  const request = async (value: NativeFilesystemRequest) => value.operation === "register" ? 1 : null;
  const insensitive = await createNativeFilesystem(request, "/synthetic-root", undefined,
    { caseSensitivity: { caseSensitivity: "insensitive", assumed: false } });
  assert.equal(insensitive.caseSensitivity, "insensitive");
  assert.equal(insensitive.caseSensitivityAssumed, false);
  await insensitive.close();

  const sensitive = await createNativeFilesystem(request, "/synthetic-root", undefined,
    { caseSensitivity: "sensitive" });
  assert.equal(sensitive.caseSensitivity, "sensitive");
  assert.equal(sensitive.caseSensitivityAssumed, false);
  await sensitive.close();

  const unknown = await createNativeFilesystem(request, "/synthetic-root", undefined,
    { caseSensitivity: { caseSensitivity: "not-a-capability", assumed: false } });
  assert.equal(unknown.caseSensitivity, "insensitive");
  assert.equal(unknown.caseSensitivityAssumed, true);
  await unknown.close();
});

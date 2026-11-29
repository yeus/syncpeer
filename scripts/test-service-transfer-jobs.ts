import assert from "node:assert/strict";
import test from "node:test";
import { createServiceTransferJobs, type ServiceTransferProgress } from "../packages/core/src/sync/serviceTransferJobs.ts";
import { encodeDocumentId } from "../packages/core/src/sync/documentId.ts";
import type { DocumentFilesystem } from "../packages/core/src/sync/documentFilesystem.ts";
import type { RemoteFs } from "../packages/core/src/core/model/remoteFs.ts";

const job = (id: string, direction: "download" | "upload" = "download") =>
  ({ id, direction, folderId: "folder", path: "keepass.kdbx" });
const wait = async (predicate: () => boolean) => {
  for (let i = 0; i < 60; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error("Timed out observing service job.");
};

const fixture = (defer?: (job: { folderId: string }) => string | null) => {
  const events: string[] = [];
  const status: ServiceTransferProgress[] = [];
  const bytes = new Uint8Array([1, 2, 3]);
  const documents = {
    status: async () => ({ folders: [{ id: "folder", downloads: true, browseOnly: false }] }),
    cachedFiles: async () => [],
    digestCachedFiles: async () => [{ hash: "a".repeat(64) }],
    beginDownload: async () => { events.push("begin"); return 7; },
    writeBatch: async (_handle: number, writes: readonly { offset: number; bytes: Uint8Array }[]) => {
      events.push("write:" + writes.reduce((sum, item) => sum + item.bytes.length, 0));
    },
    finishDownload: async () => { events.push("commit"); },
    release: async (_id: number, abort?: boolean) => { events.push(abort ? "abort" : "release"); },
  } as unknown as DocumentFilesystem;
  const remote = {
    readDir: async () => [{ path: "keepass.kdbx", type: "file", modifiedMs: 120 }],
    readFileToSink: async (_folder: string, _path: string, sink: {
      begin: (value: unknown) => Promise<void> | void; write: (offset: number, bytes: Uint8Array) => Promise<void> | void;
      commit: () => Promise<void> | void;
    }, onProgress: (value: { downloadedBytes: number; totalBytes: number }) => void) => {
      await sink.begin({ folderId: "folder", path: "keepass.kdbx", sizeBytes: bytes.length, encrypted: false });
      await sink.write(0, bytes);
      onProgress({ downloadedBytes: bytes.length, totalBytes: bytes.length });
      await sink.commit();
    },
  } as unknown as RemoteFs;
  const executor = createServiceTransferJobs({ documents, remoteFs: () => remote, progress: p => { status.push(p); },
    ...(defer ? { defer } : {}) });
  return { events, status, documents, remote, executor };
};

test("native download completes without WebView chunk polling, into an encrypted document draft", async () => {
  const { executor, status, events } = fixture();
  assert.deepEqual(executor.start(job("12345678-abcd")), { started: true });
  await wait(() => status.some(p => p.phase === "completed"));
  assert.deepEqual(events, ["begin", "write:3", "commit"]);
  assert.equal(status.at(-1)?.transferredBytes, 3);
});
test("a browse-only folder rejects local writes while another attached folder still transfers", async () => {
  const { documents, executor, events, status } = fixture();
  documents.status = (async () => ({ folders: [
    { id: "released", browseOnly: true, downloads: false },
    { id: "folder", browseOnly: false, downloads: true },
  ] })) as never;
  executor.start({ ...job("abcdefab-0044"), folderId: "released" });
  await wait(() => status.some(item => item.id === "abcdefab-0044" && item.phase === "failed"));
  assert.deepEqual(events, []);
  executor.start(job("abcdefab-0045"));
  await wait(() => status.some(item => item.id === "abcdefab-0045" && item.phase === "completed"));
  assert.deepEqual(events, ["begin", "write:3", "commit"]);
});

test("full received progress is visible before the atomic publication completes", async () => {
  const { documents, executor, status } = fixture();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let committing = false;
  documents.finishDownload = async () => { committing = true; await gate; };
  try {
    executor.start(job("12345678-aaaa"));
    await wait(() => committing);
    assert.equal(status.at(-1)?.phase, "running");
    assert.equal(status.at(-1)?.transferredBytes, 3);
    assert.equal(status.at(-1)?.totalBytes, 3);
    assert.equal(status.some(p => p.phase === "completed"), false);
  } finally { resume(); }
  await wait(() => status.some(p => p.phase === "completed"));
});

test("service download persists each 1 MiB buffer as one bounded draft batch", async () => {
  const { documents, remote, executor, events, status } = fixture();
  const bytes = Uint8Array.from({ length: 2 * 1024 * 1024 + 17 }, (_, i) => i % 233);
  const batches: number[] = [];
  const output = new Uint8Array(bytes.length);
  documents.writeBatch = async (handle, writes) => {
    assert.equal(handle, 7);
    assert.ok(writes.length <= 8);
    for (const write of writes) {
      assert.ok(write.bytes.length <= 128 * 1024);
      output.set(write.bytes, write.offset);
    }
    batches.push(writes.reduce((sum, item) => sum + item.bytes.length, 0));
  };
  remote.readFileToSink = (async (_folder: string, _path: string, sink: {
    begin: (metadata: unknown) => Promise<void>;
    write: (offset: number, bytes: Uint8Array) => Promise<void>;
    commit: () => Promise<void>;
  }) => {
    await sink.begin({ folderId: "folder", path: "keepass.kdbx", sizeBytes: bytes.length, encrypted: false });
    await sink.write(0, bytes);
    await sink.commit();
  }) as never;
  executor.start(job("12345678-bbbb"));
  await wait(() => status.some(p => p.phase === "completed"));
  assert.deepEqual(batches, [1024 * 1024, 1024 * 1024, 17]);
  assert.deepEqual(output, bytes);
  assert.deepEqual(events, ["begin", "commit"]);
});

test("download diagnostics distinguish queue, lookup, network progress, encrypted writes and commit without leaking identities", async () => {
  const { documents, remote } = fixture();
  const diagnostics: Array<{ stage: string; durationMs?: number; bytes?: number; totalBytes?: number;
    networkBytes?: number; storageMs?: number }> = [];
  const status: ServiceTransferProgress[] = [];
  const executor = createServiceTransferJobs({
    documents, remoteFs: () => remote,
    progress: value => { status.push(value); },
    diagnostic: detail => { diagnostics.push(detail); },
  });
  executor.start(job("12345678-9876"));
  await wait(() => status.some(value => value.phase === "completed"));
  const stages = diagnostics.map(value => value.stage);
  for (const expected of ["queue_wait", "local_preflight", "remote_lookup", "draft_open",
    "first_bytes", "storage_write", "draft_commit", "finished"]) {
    assert.ok(stages.includes(expected), `Missing ${expected} diagnostic: ${stages.join(", ")}`);
  }
  assert.equal(diagnostics.find(value => value.stage === "finished")?.bytes, 3);
  assert.ok(diagnostics.every(value =>
    Object.keys(value).every(key => !["folderId", "path", "peerId", "jobId"].includes(key))));
});


test("duplicate native job ID does not launch a second download", async () => {
  const { executor, status, events } = fixture();
  const request = job("87654321-abcd");
  executor.start(request);
  assert.deepEqual(executor.start(request), { started: false });
  await wait(() => status.some(p => p.phase === "completed"));
  assert.deepEqual(executor.start(request), { started: false });
  assert.equal(events.filter(v => v === "begin").length, 1);
});

test("cancelled download releases its draft and cannot publish a partially written file", async () => {
  const { executor, status, events, remote } = fixture();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  remote.readFileToSink = (async (_folder: string, _path: string, sink: {
    begin: (metadata: unknown) => Promise<void>; write: (offset: number, bytes: Uint8Array) => Promise<void>;
    commit: () => Promise<void>;
  }) => {
    await sink.begin({ folderId: "folder", path: "keepass.kdbx", sizeBytes: 3, encrypted: false });
    await sink.write(0, new Uint8Array([1]));
    await gate;
    await sink.commit();
  }) as never;
  executor.start(job("aaaaaaaa-1234"));
  await wait(() => events.includes("write:1"));
  executor.cancel("aaaaaaaa-1234");
  resume();
  await wait(() => status.some(p => p.phase === "cancelled"));
  assert.ok(events.includes("abort"));
  assert.ok(!events.includes("commit"), "Cancellation must not publish a truncated document.");
});

test("native jobs reject internal replica targets before any document access", () => {
  const { executor } = fixture();
  assert.throws(() => executor.start({ ...job("bbbbbbbb-4321"), path: ".syncpeer-secret" }),
    /Private documents/);
});

test("upload job reads the existing encrypted document rather than WebView bytes", async () => {
  const { documents, events, status } = fixture();
  documents.cachedFiles = (async () => [{
    folderId: "folder", path: "keepass.kdbx",
    localPath: "syncpeer-document:" + encodeDocumentId("folder", "keepass.kdbx"),
    modifiedMs: 123,
  }]) as never;
  documents.open = (async () => { events.push("open"); return 8; }) as never;
  documents.size = (async () => 3) as never;
  documents.read = (async () => new Uint8Array([1, 2, 3])) as never;
  const remote = { writeFileStream: async (_folder: string, _path: string, source: {
    read: (offset: number, size: number) => Promise<Uint8Array>;
  }) => { assert.deepEqual(await source.read(0, 3), new Uint8Array([1, 2, 3])); events.push("uploaded"); } } as unknown as RemoteFs;
  const executor = createServiceTransferJobs({ documents, remoteFs: () => remote,
    progress: p => { status.push(p); } });
  executor.start(job("cccccccc-4321", "upload"));
  await wait(() => status.some(p => p.phase === "completed"));
  assert.deepEqual(events, ["open", "uploaded", "release"]);
});

test("upload without a native encrypted source fails safely", async () => {
  const { documents, status } = fixture();
  const remote = { writeFileStream: async () => { throw new Error("Must not be called"); } } as unknown as RemoteFs;
  const executor = createServiceTransferJobs({ documents, remoteFs: () => remote,
    progress: p => { status.push(p); } });
  executor.start(job("dddddddd-1234", "upload"));
  await wait(() => status.some(p => p.phase === "failed"));
  assert.equal(status.at(-1)?.phase, "failed");
});

test("service-owned staged upload uses immutable native source in bounded reads", async () => {
  const { documents, status } = fixture();
  const bytes = Uint8Array.from({ length: 150000 }, (_, i) => i % 233);
  const reads: number[] = [];
  const remote = { writeFileStream: async (_folder: string, _path: string,
    source: { size: number; read: (offset: number, length: number) => Promise<Uint8Array> },
    options: { expectedHash?: string; modifiedMs?: number }) => {
    assert.equal(source.size, bytes.length);
    assert.equal(options.expectedHash, "a".repeat(64));
    assert.equal(options.modifiedMs, 123456);
    assert.deepEqual(await source.read(4096, 140000), bytes.slice(4096, 144096));
  } } as unknown as RemoteFs;
  const executor = createServiceTransferJobs({ documents, remoteFs: () => remote,
    readStaged: async (_id, size, offset, count) => {
      assert.equal(size, bytes.length);
      assert.ok(count <= 64 * 1024);
      reads.push(count);
      return bytes.slice(offset, offset + count);
    },
    progress: p => { status.push(p); } });
  executor.start({ ...job("eeeeeeee-1234", "upload"),
    stageId: "00000000-aaaa-bbbb-cccc-111111111111", sizeBytes: bytes.length,
    modifiedMs: 123456, sha256: "a".repeat(64) });
  await wait(() => status.some(p => p.phase === "completed"));
  assert.deepEqual(reads, [65536, 65536, 8928]);
  assert.equal(status.at(-1)?.transferredBytes, bytes.length);
});

test("transient network failure can restart same durable ID at a higher attempt", async () => {
  const { documents, status } = fixture();
  let calls = 0;
  const remote = { readDir: async () => [{ path: "keepass.kdbx", type: "file", modifiedMs: 120 }],
    readFileToSink: async (_folder: string, _path: string, sink: {
      begin: (value: unknown) => Promise<void>; write: (offset: number, bytes: Uint8Array) => Promise<void>;
      commit: () => Promise<void>;
    }) => {
      calls++;
      if (calls === 1) throw new Error("socket disconnected");
      await sink.begin({ folderId: "folder", path: "keepass.kdbx", sizeBytes: 1, encrypted: false });
      await sink.write(0, new Uint8Array([1]));
      await sink.commit();
    },
  } as unknown as RemoteFs;
  const executor = createServiceTransferJobs({ documents, remoteFs: () => remote,
    progress: value => { status.push(value); } });
  const durable = job("ffffffff-1234");
  executor.start({ ...durable, attempts: 0 });
  await wait(() => status.some(p => p.phase === "failed" && p.reason === "network"));
  // The terminal failure does not permanently blacklist an ID that native
  // journaling has explicitly scheduled for another attempt.
  await wait(() => !executor.hasActive(durable.id));
  assert.deepEqual(executor.start({ ...durable, attempts: 1 }), { started: true });
  await wait(() => status.some(p => p.phase === "completed"));
  assert.equal(calls, 2);
  assert.deepEqual(status.filter(p => p.phase === "failed" || p.phase === "completed")
    .map(p => [p.phase, p.attempt]), [["failed", 0], ["completed", 1]]);
});

test("native durable transfer refuses a different authenticated peer despite identical folder IDs", async () => {
  const { documents, status } = fixture();
  let touchedRemote = false;
  const remote = { readDir: async () => { touchedRemote = true; return []; } } as unknown as RemoteFs;
  const executor = createServiceTransferJobs({ documents, remoteFs: () => remote,
    peerId: () => "B".repeat(52), progress: p => { status.push(p); } });
  executor.start({ ...job("abcddcba-4444"), peerId: "A".repeat(52) });
  await wait(() => status.some(p => p.phase === "failed"));
  assert.equal(touchedRemote, false);
  assert.equal(status.at(-1)?.reason, "other");
});

test("a folder policy defers queued transfers instead of failing them", async () => {
  let reason: string | null = "Waiting for an unmetered network.";
  const { executor, status, events } = fixture(() => reason);
  assert.deepEqual(executor.start(job("abcdefab-0091")), { started: true });
  await wait(() => status.some(item => item.id === "abcdefab-0091" && item.phase === "queued"));
  assert.deepEqual(events, [], "A deferred transfer must not touch storage or the network");
  assert.equal(status.at(-1)?.reason, "network");
  reason = null;
  assert.deepEqual(executor.start(job("abcdefab-0091")), { started: true });
  await wait(() => status.some(item => item.id === "abcdefab-0091" && item.phase === "completed"));
  assert.deepEqual(events, ["begin", "write:3", "commit"],
    "The same journaled job completes once its folder policy allows it");
});

test("policy admission is per folder, so a restricted folder never blocks another", async () => {
  const { documents, executor, status, events } = fixture(job =>
    job.folderId === "restricted" ? "Waiting for external power." : null);
  documents.status = (async () => ({ folders: [
    { id: "restricted", browseOnly: false, downloads: true },
    { id: "folder", browseOnly: false, downloads: true },
  ] })) as never;
  executor.start({ ...job("abcdefab-0101"), folderId: "restricted" });
  executor.start(job("abcdefab-0102"));
  await wait(() => status.some(item => item.id === "abcdefab-0102" && item.phase === "completed")
    && status.some(item => item.id === "abcdefab-0101" && item.phase === "queued"));
  assert.equal(status.filter(item => item.id === "abcdefab-0101").at(-1)?.reason, "network");
  assert.deepEqual(events, ["begin", "write:3", "commit"],
    "Only the admitted folder touches storage and the network");
});

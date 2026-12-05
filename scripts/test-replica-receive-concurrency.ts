import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { receiveReplicaFiles } from "../packages/core/dist/sync/replicaReceive.js";
import type { ReplicaIndex } from "../packages/core/dist/sync/replicaIndex.js";

const hash = (bytes: Uint8Array) =>
  new Uint8Array(createHash("sha256").update(bytes).digest());

const fileInfo = (name: string, bytes: Uint8Array) => ({
  name,
  type: 0,
  size: bytes.length,
  permissions: 0o600,
  no_permissions: true,
  modified_by: "42",
  block_size: 131072,
  modified_s: 1,
  modified_ns: 0,
  version: { counters: [{ id: "2", value: "1" }] },
  blocks: [{ offset: 0, size: bytes.length, hash: hash(bytes) }],
});

const createStorage = () => {
  const files = new Map<string, Uint8Array>();
  const revisions = new Map<string, string>();
  const saved: ReplicaIndex[] = [];
  const flushed: string[] = [];
  const sinkInfo: Array<{ permissions?: number; no_permissions?: boolean }> = [];
  let revision = 0;
  let listCalls = 0;
  const entries = () => [...files.keys()].map(name => ({
    path: name,
    type: "file" as const,
    size: files.get(name)!.length,
    modifiedMs: 0,
    revision: revisions.get(name)!,
  }));
  const storage = {
    caseSensitivity: "sensitive" as const,
    listEntries: async () => { listCalls++; return entries(); },
    statEntry: async (name: string) => entries().find(entry => entry.path === name) ?? null,
    readRange: async (name: string, offset: number, size: number) =>
      files.get(name)!.slice(offset, offset + size),
    createSink: async (info: { name: string; size?: number; permissions?: number; no_permissions?: boolean }) => {
      sinkInfo.push({ permissions: info.permissions, no_permissions: info.no_permissions });
      const bytes = new Uint8Array(Number(info.size ?? 0));
      return {
        begin: async () => {},
        write: async (offset: number, chunk: Uint8Array) => { bytes.set(chunk, offset); },
        commit: async () => {
          files.set(info.name, bytes);
          revisions.set(info.name, String(++revision));
        },
        abort: async () => {},
      };
    },
    archive: async () => {},
    makeDirectory: async () => {},
    remove: async (name: string) => { files.delete(name); revisions.delete(name); },
    saveIndex: async (index: ReplicaIndex) => { saved.push(structuredClone(index)); },
    loadIndex: async () => saved.at(-1) ?? null,
    flushChanges: async (paths: readonly string[]) => { flushed.push(...paths); },
    withLock: async <T>(work: () => Promise<T>): Promise<T> => work(),
  };
  return { storage, files, saved, flushed, sinkInfo, get listCalls() { return listCalls; } };
};

const emptyIndex = (): ReplicaIndex => ({ format: 1, sequence: 0, files: {} });

test("independent file downloads overlap and persist one batch index", { timeout: 10_000 }, async () => {
  const a = new Uint8Array(131072).fill(1);
  const b = new Uint8Array(131072).fill(2);
  const fixture = createStorage();
  const requests: Array<{ path: string; start: number; end: number }> = [];
  const changed = await receiveReplicaFiles("fixture-folder", emptyIndex(),
    [fileInfo("a.bin", a), fileInfo("b.bin", b)], fixture.storage,
    async (path: string) => {
      const request = { path, start: performance.now(), end: 0 };
      requests.push(request);
      await new Promise(resolve => setTimeout(resolve, 80));
      request.end = performance.now();
      return path === "a.bin" ? a : b;
    }, hash);

  assert.equal(changed, true);
  assert.equal(requests.length, 2);
  const ordered = [...requests].sort((left, right) => left.start - right.start);
  assert.ok(ordered[0].start < ordered[1].end && ordered[1].start < ordered[0].end,
    "both block requests must be in flight at the same time");
  assert.equal(fixture.listCalls, 0, "targeted statEntry must avoid full directory scans");
  assert.deepEqual([...fixture.files.keys()].sort(), ["a.bin", "b.bin"]);
  assert.deepEqual(fixture.saved.map(index => index.pendingBatch?.length ?? 0), [2, 0]);
  assert.deepEqual(Object.keys(fixture.saved.at(-1)!.files).sort(), ["a.bin", "b.bin"]);
  assert.deepEqual([...fixture.flushed].sort(), ["a.bin", "b.bin"]);
});

test("incoming files without permission metadata use safe receiver defaults", async () => {
  const bytes = Uint8Array.of(1, 2, 3);
  const fixture = createStorage();
  const info = { ...fileInfo("legacy.bin", bytes), permissions: undefined, no_permissions: undefined };
  await receiveReplicaFiles("fixture-folder", emptyIndex(), [info], fixture.storage,
    async () => bytes, hash);
  assert.deepEqual(fixture.sinkInfo.at(-1), { permissions: 0o644, no_permissions: true });
  assert.equal(fixture.saved.at(-1)!.files["legacy.bin"].info.permissions, 0o644);
  assert.equal(fixture.saved.at(-1)!.files["legacy.bin"].info.no_permissions, true);
});

test("a failed file keeps the durable pending batch and rejects the pass", { timeout: 10_000 }, async () => {
  const a = new Uint8Array(131072).fill(3);
  const b = new Uint8Array(131072).fill(4);
  const fixture = createStorage();
  await assert.rejects(receiveReplicaFiles("fixture-folder", emptyIndex(),
    [fileInfo("a.bin", a), fileInfo("b.bin", b)], fixture.storage,
    async (path: string) => {
      if (path === "b.bin") throw new Error("synthetic block failure");
      return a;
    }, hash), /synthetic block failure/);

  assert.equal(fixture.saved.length, 2, "the failed batch is withdrawn after the pass");
  assert.equal(fixture.saved[0].pendingBatch?.length, 2);
  assert.equal(fixture.saved.at(-1)!.pendingBatch, undefined,
    "a rejected transfer must not leave an adoptable pending version");
});

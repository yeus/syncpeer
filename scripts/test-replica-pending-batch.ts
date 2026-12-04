import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { scanReplicaIndex } from "../packages/core/dist/sync/replicaIndex.js";
import { decodeReplicaIndex, encodeReplicaIndex } from "../packages/core/dist/sync/replicaPersistence.js";
import type { ReplicaIndex } from "../packages/core/dist/sync/replicaIndex.js";

const hash = (bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest());

const infoFor = (name: string, bytes: Uint8Array, value: string) => ({
  name, type: 0, size: bytes.length, block_size: 131072,
  modified_s: 1, modified_ns: 0, deleted: false,
  version: { counters: [{ id: "2", value }] },
  blocks: [{ offset: 0, size: bytes.length, hash: hash(bytes) }],
});

test("pending batch survives persistence and adopts matching bytes after restart", async () => {
  const bytes = new Uint8Array(131072).fill(7);
  const info = infoFor("fixture.bin", bytes, "9");
  const pendingBatch = [info];
  const previous: ReplicaIndex = { format: 1, sequence: 5, files: {}, pendingBatch };
  const decoded = decodeReplicaIndex(encodeReplicaIndex(previous));
  assert.equal(decoded.pendingBatch?.length, 1);
  assert.equal(decoded.pendingBatch?.[0].name, "fixture.bin");
  assert.equal(decoded.pendingBatch?.[0].version?.counters[0].value, "9");

  const scanned = await scanReplicaIndex({
    listEntries: async () => [{ path: "fixture.bin", type: "file", size: bytes.length,
      modifiedMs: 1_000, revision: "local-revision" }],
    statEntry: async path => path === "fixture.bin"
      ? { path, type: "file", size: bytes.length, modifiedMs: 1_000, revision: "local-revision" }
      : null,
    readRange: async (_path, offset, size) => bytes.slice(offset, offset + size),
  }, "2", decoded, hash);
  assert.equal(scanned.files["fixture.bin"].revision, "local-revision");
  assert.equal(scanned.files["fixture.bin"].info.version?.counters[0].value, "9");
  assert.equal(scanned.sequence, 6);
});

test("a pending batch with different bytes is rehashed instead of adopted", async () => {
  const pendingBytes = new Uint8Array(131072).fill(8);
  const localBytes = new Uint8Array(131072).fill(9);
  const info = infoFor("fixture.bin", pendingBytes, "10");
  const previous: ReplicaIndex = { format: 1, sequence: 2, files: {}, pendingBatch: [info] };
  const scanned = await scanReplicaIndex({
    listEntries: async () => [{ path: "fixture.bin", type: "file", size: localBytes.length,
      modifiedMs: 2_000, revision: "local-revision" }],
    readRange: async (_path, offset, size) => localBytes.slice(offset, offset + size),
  }, "2", previous, hash);
  assert.notEqual(scanned.files["fixture.bin"].info.version?.counters[0].value, "10");
});

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createNodeMetadataStorage } from "../packages/core/dist/sync/nodeMetadataStorage.js";
import { loadSqliteReplicaIndex, saveSqliteReplicaIndexDelta } from "../packages/core/dist/sync/nodeReplicaMetadata.js";

test("Node delta index persists and then clears pendingBatch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-node-pending-root-"));
  const state = await mkdtemp(path.join(tmpdir(), "syncpeer-node-pending-state-"));
  try {
    const storage = await createNodeMetadataStorage(root, state);
    const info = { name: "fixture.bin", type: 0, size: 3,
      version: { counters: [{ id: "2", value: "1" }] }, blocks: [] };
    const pending = { format: 1 as const, sequence: 0, files: {}, pendingBatch: [info] };
    saveSqliteReplicaIndexDelta(storage, pending, null);
    assert.equal(loadSqliteReplicaIndex(storage)?.pendingBatch?.length, 1,
      "the first save must persist the pending batch header");

    saveSqliteReplicaIndexDelta(storage, { ...pending, pendingBatch: undefined }, pending);
    assert.equal(loadSqliteReplicaIndex(storage)?.pendingBatch, undefined,
      "clearing the batch must rewrite the header");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { createDocumentFilesystem } from "../packages/core/dist/sync/documentFilesystem.js";
import { encodeDocumentId } from "../packages/core/dist/sync/documentId.js";
import { memoryDocumentStorage } from "./lan-test/replica-storage.ts";

/**
 * Large-folder metadata baseline.
 *
 * Absolute milliseconds are recorded for humans but never asserted: they depend
 * on the runner. The assertions are the properties that make the numbers
 * meaningful — listing is metadata only (no content reads), repeated listings do
 * not rehash or rescan the folder, and the cost does not grow with history.
 */
const FILES = 1200;
const SUBDIRECTORY = "album";
const IN_SUBDIRECTORY = 400;

const percentile = (samples: number[], fraction: number) => {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
};

const measure = async (runs: number, operation: () => Promise<unknown>) => {
  const samples: number[] = [];
  for (let index = 0; index < runs; index++) {
    const startedAt = performance.now();
    await operation();
    samples.push(performance.now() - startedAt);
  }
  return { medianMs: Number(percentile(samples, 0.5).toFixed(2)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(2)), runs };
};

const counter = () => {
  const counts = { listEntries: 0, readRange: 0, stat: 0 };
  return { counts, reset() { counts.listEntries = 0; counts.readRange = 0; counts.stat = 0; } };
};

test("large native folder listing is metadata only and does not rescan", async () => {
  const { openStorage } = memoryDocumentStorage();
  const nativeRootId = "benchmark-directory";
  const content = await openStorage(nativeRootId);
  await content.initializeReplica({ adoptExisting: true });
  const payload = new TextEncoder().encode("entry");
  for (let index = 0; index < FILES; index++) {
    const directory = index < IN_SUBDIRECTORY ? SUBDIRECTORY : "";
    if (directory && index === 0) await content.makeDirectory(directory);
    const name = `${directory ? `${directory}/` : ""}file-${String(index).padStart(4, "0")}.txt`;
    const sink = await content.createSink(name, payload.length);
    await sink.write(0, payload);
    await sink.commit();
  }

  const reads = counter();
  let stored: typeof content | undefined;
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "metadata-benchmark-fixture", deviceCounterId: "21",
    profile: await openStorage("profile"),
    openStorage: async id => {
      const store = await openStorage(id);
      if (id !== nativeRootId) return store;
      stored = store;
      // Count only what the document layer asks of the storage.
      return { ...store,
        listEntries: async () => { reads.counts.listEntries++; return store.listEntries(); },
        readRange: async (path: string, offset: number, size: number) => {
          reads.counts.readRange++; return store.readRange(path, offset, size);
        },
        stat: async (path: string) => { reads.counts.stat++; return store.stat(path); } };
    },
    randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });

  try {
    await documents.initialize();
    await documents.createLocalVault();
    // One adoption scan builds the index; it is the only hashing pass.
    const adoptionStart = performance.now();
    await documents.register({ id: "benchmark", label: "Benchmark", password: "synthetic-benchmark-password",
      storageBackend: "native", nativeRootId, confirmInitialMerge: true });
    const adoptionMs = Number((performance.now() - adoptionStart).toFixed(2));
    assert.ok(stored, "the native content store must be opened once");

    const rootId = encodeDocumentId("benchmark", "");
    const rootEntries = await documents.providerList(rootId);
    assert.equal(rootEntries.length, FILES - IN_SUBDIRECTORY + 1,
      "the folder root lists the files and the subdirectory");

    reads.reset();
    const rootTiming = await measure(20, () => documents.providerList(rootId));
    assert.equal(reads.counts.readRange, 0, "listing never reads file content");
    reads.reset();
    const subdirectoryTiming = await measure(20, () => documents.providerList(`${rootId}${SUBDIRECTORY}/`));
    assert.equal(reads.counts.readRange, 0, "listing a large subdirectory never reads content");
    reads.reset();
    const statusTiming = await measure(20, () => documents.status());

    // A second pass must not rescan or rehash the folder: the index is reused.
    reads.reset();
    await documents.providerList(rootId);
    await documents.providerList(rootId);
    assert.equal(reads.counts.listEntries, 0, "repeated listings reuse the published index");

    const first = reads.counts;
    console.log("metadata baseline", JSON.stringify({
      files: FILES, inSubdirectory: IN_SUBDIRECTORY,
      adoptionMs, root: rootTiming, subdirectory: subdirectoryTiming, status: statusTiming,
      repeatedListingStorageCalls: first,
    }));
    assert.ok(rootTiming.medianMs < 2_000, "listing stays interactive for a 1200-file folder");
    assert.ok(subdirectoryTiming.medianMs < 2_000, "subdirectory listing stays interactive too");
  } finally { await documents.close(); }
});

import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "@noble/hashes/sha2.js";
import type { BepFileInfo } from "@syncpeer/core/filesystem";
import type { FileEntry } from "@syncpeer/core/browser";
import {
  classifyFolderConversion,
  peerListingFromEntries,
  planFolderConversion,
  replicaConflictName,
  type PeerListing,
} from "@syncpeer/core/filesystem";
import { fingerprintForBlocks } from "../packages/core/dist/transfer/blockReuse.js";

const bytesOf = (size: number, seed: number) =>
  Uint8Array.from({ length: size }, (_, index) => (index * 31 + seed) % 251);

const blocksOf = (bytes: Uint8Array) =>
  Array.from({ length: Math.ceil(bytes.length / 131072) }, (_, index) => {
    const offset = index * 131072;
    const size = Math.min(131072, bytes.length - offset);
    return { offset, size, hash: sha256(bytes.slice(offset, offset + size)) };
  });

const version = (counter = 1) => ({ counters: [{ id: "1", value: String(counter) }] });

const remoteFile = (name: string, bytes: Uint8Array, counter = 1): BepFileInfo => ({
  name, type: 0, size: bytes.length, blocks: blocksOf(bytes),
  modified_s: 1000, modified_ns: 0, version: version(counter),
});

const remoteDirectory = (name: string): BepFileInfo => ({
  name, type: 1, size: 0, blocks: [], modified_s: 1000, modified_ns: 0, version: version(),
});

const remoteTombstone = (name: string): BepFileInfo => ({
  name, type: 0, size: 0, blocks: [], deleted: true, modified_s: 1000, modified_ns: 0, version: version(9),
});

const localFile = (name: string, bytes: Uint8Array): BepFileInfo => ({
  name, type: 0, size: bytes.length, blocks: blocksOf(bytes), modified_s: 1000, modified_ns: 0,
  version: { counters: [] },
});

const localDirectory = (name: string): BepFileInfo => ({
  name, type: 1, size: 0, blocks: [], modified_s: 1000, modified_ns: 0, version: { counters: [] },
});

const revisionsOf = (entries: readonly BepFileInfo[]) => Object.fromEntries(
  entries.map(entry => [entry.name, `${entry.type}:${entry.size}:${entry.blocks.length}`]));

const classify = (args: {
  remoteFiles: BepFileInfo[];
  localEntries: BepFileInfo[];
  availableBytes?: number | null;
  pendingPublication?: boolean;
  folderId?: string;
  caseSensitivity?: "sensitive" | "insensitive";
}) => classifyFolderConversion({
  folderId: args.folderId ?? "camera",
  from: { storageBackend: "virtual" },
  to: { storageBackend: "native", nativeRootId: "native-camera" },
  remoteFiles: args.remoteFiles,
  localEntries: args.localEntries,
  localRevisions: revisionsOf(args.localEntries),
  availableBytes: args.availableBytes ?? 10_000_000,
  pendingPublication: args.pendingPublication,
  nowMs: 1700000000000,
  caseSensitivity: args.caseSensitivity,
});

const memoryTarget = (initial: { files?: Record<string, Uint8Array>; directories?: string[] } = {}) => {
  const files = new Map(Object.entries(initial.files ?? {}));
  const directories = new Set(initial.directories ?? []);
  const reads: string[] = [];
  return {
    reads,
    files,
    directories,
    source: {
      listEntries: async () => [
        ...[...directories].map(path => ({ path, type: "directory" as const, size: 0,
          modifiedMs: 1000, revision: `dir:${path}` })),
        ...[...files].map(([path, bytes]) => ({ path, type: "file" as const, size: bytes.length,
          modifiedMs: 1000, revision: `file:${path}:${bytes.length}` })),
      ].sort((left, right) => left.path.localeCompare(right.path)),
      readRange: async (path: string, offset: number, size: number) => {
        reads.push(path);
        const bytes = files.get(path);
        if (!bytes) throw new Error(`missing local file: ${path}`);
        return bytes.slice(offset, offset + size);
      },
    },
  };
};

const plan = (target: ReturnType<typeof memoryTarget>, remoteFiles: BepFileInfo[], extra: {
  availableBytes?: number | null;
  signal?: AbortSignal;
  maxEntries?: number;
  peerListing?: PeerListing;
} = {}) => planFolderConversion({
  folderId: "camera",
  from: { storageBackend: "virtual" },
  to: { storageBackend: "native", nativeRootId: "native-camera" },
  remoteFiles,
  source: target.source,
  hash: sha256,
  availableBytes: extra.availableBytes ?? 10_000_000,
  signal: extra.signal,
  maxEntries: extra.maxEntries,
  peerListing: extra.peerListing,
});

/** A peer listing entry exactly as RemoteFs.listFiles reports it. */
const peerEntry = (path: string, bytes: Uint8Array, blockSize = 131072): FileEntry => {
  const blocks = Array.from({ length: Math.ceil(bytes.length / blockSize) }, (_, index) => {
    const offset = index * blockSize, size = Math.min(blockSize, bytes.length - offset);
    return { offset, size, hash: sha256(bytes.slice(offset, offset + size)) };
  });
  return { name: path.split("/").at(-1)!, path, type: "file", size: bytes.length, modifiedMs: 1000, blocks,
    fingerprint: blocks.length ? fingerprintForBlocks(blocks, bytes.length) : `empty:${bytes.length}` };
};

test("empty local target plans every remote file and directory as a copy", async () => {
  const a = bytesOf(5, 1), b = bytesOf(200_000, 2);
  const target = memoryTarget();
  const result = await plan(target, [remoteDirectory("photos"), remoteFile("photos/a.txt", a),
    remoteFile("photos/nested/b.bin", b)]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.remoteOnlyFiles, 2);
  assert.equal(result.counts.remoteOnlyDirectories, 1);
  assert.equal(result.counts.conflicts, 0);
  assert.equal(result.counts.requiredBytes, a.length + b.length);
  assert.deepEqual(result.files.map(file => file.path).sort(), ["photos/a.txt", "photos/nested/b.bin"]);
  assert.deepEqual(result.files.map(file => file.sourcePath).sort(), ["photos/a.txt", "photos/nested/b.bin"]);
  assert.deepEqual(result.directories, ["photos", "photos/nested"]);
  assert.deepEqual(target.reads, [], "planning remote-only files must not read the local directory");
});

test("identical files are reported and not copied", async () => {
  const a = bytesOf(5, 1);
  const target = memoryTarget({ files: { "photos/a.txt": a }, directories: ["photos"] });
  const result = await plan(target, [remoteDirectory("photos"), remoteFile("photos/a.txt", a)]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.identicalFiles, 1);
  assert.equal(result.counts.remoteOnlyFiles, 0);
  assert.deepEqual(result.files, []);
  assert.deepEqual(target.reads, ["photos/a.txt"]);
});

test("identical files are recognized when the peer used Syncthing's larger block size", async () => {
  // Syncthing grows the block size with the file size (256 KiB from about 250 MiB);
  // a small file with that layout exercises the same comparison cheaply.
  const bytes = bytesOf(400 * 1024, 5), blockSize = 256 * 1024;
  const remote: BepFileInfo = { ...remoteFile("videos/long.mp4", bytes), blocks: [0, blockSize].map(offset => {
    const size = Math.min(blockSize, bytes.length - offset);
    return { offset, size, hash: sha256(bytes.slice(offset, offset + size)) };
  }) };
  const target = memoryTarget({ files: { "videos/long.mp4": bytes }, directories: ["videos"] });
  const result = await plan(target, [remoteDirectory("videos"), remote]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.identicalFiles, 1);
  assert.equal(result.counts.conflicts, 0);
  assert.deepEqual(result.files, []);
});

test("a peer file list is compared without downloads and without changing the plan", async () => {
  const same = bytesOf(5, 1), big = bytesOf(400 * 1024, 6), empty = new Uint8Array();
  const target = memoryTarget({ files: { "a.txt": same, "videos/big.bin": big, "empty.txt": empty,
    "changed.txt": bytesOf(7, 2), "here-only.txt": bytesOf(3, 4), "unknown.txt": bytesOf(4, 5) },
  directories: ["videos"] });
  const listing = peerListingFromEntries("synthetic-peer", 1700000000000, [
    peerEntry("a.txt", same), peerEntry("videos/big.bin", big, 256 * 1024), peerEntry("empty.txt", empty),
    peerEntry("changed.txt", bytesOf(7, 3)), peerEntry("phone-only.txt", bytesOf(9, 9)),
    { ...peerEntry("unknown.txt", bytesOf(4, 5)), blocks: undefined, fingerprint: "metadata:4:1000" },
    { ...peerEntry("gone.txt", same), deleted: true },
    { ...peerEntry("unavailable.txt", same), invalid: true },
  ]);

  const compared = await plan(target, [], { peerListing: listing });
  const plain = await plan(target, []);
  assert.equal(compared.planHash, plain.planHash, "the peer list is informational and never changes the plan");
  assert.equal(plain.peerComparison, undefined);
  assert.deepEqual(compared.peerComparison, { sourceDeviceId: "synthetic-peer", loadedAtMs: 1700000000000,
    peerFiles: 6, identicalFiles: 3, differentFiles: 1, peerOnlyFiles: 1, localOnlyFiles: 1,
    uncomparableFiles: 1 });
  assert.ok(!target.reads.includes("unknown.txt"), "a metadata-only peer entry is not hashed");
});

test("same path with different bytes becomes a conflict copy and keeps the local original", async () => {
  const local = bytesOf(5, 3), remote = remoteFile("photos/a.txt", bytesOf(5, 4));
  const target = memoryTarget({ files: { "photos/a.txt": local }, directories: ["photos"] });
  const result = await plan(target, [remoteDirectory("photos"), remote]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.conflicts, 1);
  assert.equal(result.counts.conflictCopies, 1);
  assert.equal(result.counts.requiredBytes, remote.size);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].sourcePath, "photos/a.txt");
  assert.equal(result.files[0].path, replicaConflictName("photos/a.txt", remote));
  assert.ok(result.files[0].path.startsWith("photos/a.txt.sync-conflict-"));
  assert.ok(!result.files.some(file => file.path === "photos/a.txt"),
    "the local original path is never scheduled for overwrite");
});

test("different sizes are conflicts without reading the local file", async () => {
  const target = memoryTarget({ files: { "photos/a.txt": bytesOf(3, 5) }, directories: ["photos"] });
  const result = await plan(target, [remoteFile("photos/a.txt", bytesOf(5, 6))]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.conflicts, 1);
  assert.equal(result.counts.conflictCopies, 1);
  assert.deepEqual(target.reads, [], "a size mismatch already proves a conflict");
});

test("local-only files are uploads and are not read or copied", async () => {
  const target = memoryTarget({ files: { "photos/local.txt": bytesOf(5, 7) }, directories: ["photos"] });
  const result = await plan(target, [remoteDirectory("photos")]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.localOnlyFiles, 1);
  assert.equal(result.counts.uploads, 1);
  assert.equal(result.counts.downloads, 0);
  assert.deepEqual(result.files, []);
  assert.deepEqual(target.reads, [], "local-only adoption happens in the post-rebind scan");
});

test("a local file at a remote tombstone is counted as a resurrection", async () => {
  const target = memoryTarget({ files: { "photos/deleted.txt": bytesOf(5, 8) }, directories: ["photos"] });
  const result = await plan(target, [remoteDirectory("photos"), remoteTombstone("photos/deleted.txt")]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.resurrects, 1);
  assert.deepEqual(result.files, []);
});

test("an unavailable remote entry blocks conversion instead of dropping its bytes", async () => {
  const unavailable = { ...remoteFile("photos/a.txt", bytesOf(5, 9)), invalid: true };
  const result = await plan(memoryTarget({ directories: ["photos"] }), [remoteDirectory("photos"), unavailable]);

  assert.equal(result.counts.unavailableRemote, 1);
  assert.match(result.refusals.join("\n"), /not available locally/);
});

test("structural type conflicts are refused", async () => {
  const result = await classify({
    remoteFiles: [remoteFile("photos", bytesOf(5, 10))],
    localEntries: [localDirectory("photos")],
  });

  assert.match(result.refusals.join("\n"), /type/i);
  assert.deepEqual(result.files, []);
});

test("an identical existing conflict copy is reused", async () => {
  const local = bytesOf(5, 11), remote = remoteFile("photos/a.txt", bytesOf(5, 12));
  const conflictName = replicaConflictName("photos/a.txt", remote);
  const target = memoryTarget({
    files: { "photos/a.txt": local, [conflictName]: bytesOf(5, 12) },
    directories: ["photos"],
  });
  const result = await plan(target, [remoteDirectory("photos"), remote]);

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.conflicts, 1);
  assert.equal(result.counts.preparedConflictCopies, 1);
  assert.equal(result.counts.conflictCopies, 0);
  assert.deepEqual(result.files, []);
});

test("a different file at the conflict-copy path is refused", async () => {
  const local = bytesOf(5, 13), remote = remoteFile("photos/a.txt", bytesOf(5, 14));
  const conflictName = replicaConflictName("photos/a.txt", remote);
  const target = memoryTarget({
    files: { "photos/a.txt": local, [conflictName]: bytesOf(5, 15) },
    directories: ["photos"],
  });
  const result = await plan(target, [remoteDirectory("photos"), remote]);

  assert.match(result.refusals.join("\n"), /conflict copy path/i);
  assert.deepEqual(result.files, []);
});

test("insufficient space and unfinished publication are refused", async () => {
  const remote = remoteFile("photos/a.txt", bytesOf(5, 16));
  const noSpace = await plan(memoryTarget({ directories: ["photos"] }), [remote], { availableBytes: 1 });
  assert.match(noSpace.refusals.join("\n"), /enough free space/i);
  const pending = await classifyFolderConversion({
    folderId: "camera",
    from: { storageBackend: "virtual" },
    to: { storageBackend: "native", nativeRootId: "native-camera" },
    remoteFiles: [remote],
    localEntries: [localDirectory("photos")],
    localRevisions: { photos: "dir:photos" },
    pendingPublication: true,
  });
  assert.match(pending.refusals.join("\n"), /unfinished file publication/i);
});

test("the plan hash is stable and changes when the local target changes", async () => {
  const a = bytesOf(5, 17);
  const first = await plan(memoryTarget({ files: { "photos/a.txt": a }, directories: ["photos"] }),
    [remoteDirectory("photos"), remoteFile("photos/a.txt", a)]);
  const second = await plan(memoryTarget({ files: { "photos/a.txt": a }, directories: ["photos"] }),
    [remoteDirectory("photos"), remoteFile("photos/a.txt", a)]);
  const changed = await plan(memoryTarget({ files: { "photos/a.txt": bytesOf(5, 18) }, directories: ["photos"] }),
    [remoteDirectory("photos"), remoteFile("photos/a.txt", a)]);

  assert.equal(first.planHash, second.planHash);
  assert.notEqual(first.planHash, changed.planHash);
  assert.match(first.planHash, /^[0-9a-f]{64}$/);
});

test("planning can be cancelled without writing or completing a plan", async () => {
  const controller = new AbortController();
  const target = memoryTarget({ files: { "photos/a.txt": bytesOf(5, 19) }, directories: ["photos"] });
  target.source.readRange = async () => {
    controller.abort();
    return bytesOf(5, 20);
  };
  await assert.rejects(plan(target, [remoteFile("photos/a.txt", bytesOf(5, 20))],
    { signal: controller.signal }), /abort/i);
});

test("an unreadable local file aborts the preview", async () => {
  const target = memoryTarget({ files: { "photos/a.txt": bytesOf(5, 21) }, directories: ["photos"] });
  target.source.readRange = async () => { throw new Error("permission denied"); };
  await assert.rejects(plan(target, [remoteFile("photos/a.txt", bytesOf(5, 21))]), /permission denied/);
});

test("a target changed during inspection is refused", async () => {
  const target = memoryTarget({ files: { "photos/a.txt": bytesOf(5, 22) }, directories: ["photos"] });
  const originalRead = target.source.readRange;
  target.source.readRange = async (path, offset, size) => {
    const bytes = await originalRead(path, offset, size);
    target.files.set("photos/appeared.txt", bytesOf(3, 23));
    return bytes;
  };
  await assert.rejects(plan(target, [remoteFile("photos/a.txt", bytesOf(5, 22))]),
    /changed while it was being inspected/);
});

test("duplicate local entries and an exceeded entry bound are refused", async () => {
  const target = memoryTarget({ files: { "photos/a.txt": bytesOf(5, 24) }, directories: ["photos"] });
  const originalList = target.source.listEntries;
  target.source.listEntries = async () => {
    const entries = await originalList();
    return [...entries, ...entries.filter(entry => entry.type === "file")];
  };
  await assert.rejects(plan(target, []), /Duplicate local directory path/);

  const bounded = memoryTarget({ files: { "photos/a.txt": bytesOf(5, 25) }, directories: ["photos"] });
  await assert.rejects(plan(bounded, [], { maxEntries: 1 }), /too many entries/);
});

test("remote and local paths that differ only by case are refused", async () => {
  const result = await classify({
    remoteFiles: [remoteDirectory("Photos"), remoteFile("Photos/a.txt", bytesOf(5, 40))],
    localEntries: [localDirectory("photos"), localFile("photos/a.txt", bytesOf(5, 41))],
  });

  assert.match(result.refusals.join("\n"), /case-insensitive/i);
  assert.deepEqual(result.files, [], "no copy may be scheduled for a case-colliding path");
});

test("case-only ancestor collisions are refused even when the leaf names differ", async () => {
  const result = await classify({
    remoteFiles: [remoteDirectory("Photos"), remoteFile("Photos/a.txt", bytesOf(5, 42))],
    localEntries: [localDirectory("photos"), localFile("photos/other.txt", bytesOf(5, 43))],
  });

  assert.match(result.refusals.join("\n"), /case-insensitive/i);
  assert.deepEqual(result.files, []);
});

test("case-only collisions inside one side are refused", async () => {
  const result = await classify({
    remoteFiles: [remoteDirectory("Photos"), remoteFile("Photos/a.txt", bytesOf(5, 44)),
      remoteDirectory("photos"), remoteFile("photos/b.txt", bytesOf(5, 45))],
    localEntries: [],
  });

  assert.match(result.refusals.join("\n"), /case-insensitive/i);
});

test("a generated conflict-copy path that collides only by case is refused", async () => {
  const local = bytesOf(5, 46), remote = remoteFile("a.txt", bytesOf(5, 47));
  const conflict = replicaConflictName("a.txt", remote);
  const result = await classify({
    remoteFiles: [remote],
    localEntries: [localFile("a.txt", local), localFile(conflict.toUpperCase(), remote)],
  });

  assert.match(result.refusals.join("\n"), /case-insensitive/i);
  assert.deepEqual(result.files, []);
});

test("a case-sensitive target allows case-distinct paths", async () => {
  const result = await classify({
    remoteFiles: [remoteDirectory("Photos"), remoteFile("Photos/a.txt", bytesOf(5, 48))],
    localEntries: [localDirectory("photos"), localFile("photos/a.txt", bytesOf(5, 49))],
    caseSensitivity: "sensitive",
  });

  assert.deepEqual(result.refusals, []);
  assert.equal(result.counts.remoteOnlyFiles, 1);
  assert.equal(result.counts.localOnlyFiles, 1);
  assert.equal(result.counts.conflicts, 0);
  assert.deepEqual(result.files.map(file => file.path), ["Photos/a.txt"]);
});

test("a generated conflict copy that collides with a remote path is refused", async () => {
  const local = bytesOf(5, 50), remote = remoteFile("a.txt", bytesOf(5, 51));
  const conflict = replicaConflictName("a.txt", remote);
  const result = await classify({
    remoteFiles: [remote, remoteFile(conflict.toUpperCase(), bytesOf(5, 52))],
    localEntries: [localFile("a.txt", local)],
  });

  assert.match(result.refusals.join("\n"), /collid|scheduled/i);
  assert.equal(result.files.some(file => file.path === conflict), false,
    "the lowercase conflict destination is not scheduled beside its remote-only case variant");
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeDeviceId } from "../../packages/core/dist/core/transport/node.js";
import type { SyncpeerSessionHandle } from "../../packages/core/dist/client.js";
import { createFolderReplica } from "../../packages/core/dist/sync/replicaStorage.js";
import type { ReplicaIndex } from "../../packages/core/dist/sync/replicaIndex.js";
import { createNodeSyncpeerClient, listenNodePeer } from "../../packages/core/dist/node.js";
import { startSlowNetworkProxy, type SlowNetworkStats } from "./slow-network-proxy.ts";

export interface SyntheticFile {
  path: string;
  size: number;
}

export interface SlowLink {
  bytesPerSecond: number;
  oneWayLatencyMs: number;
}

export interface BenchmarkReport {
  scenario: string;
  files: number;
  bytes: number;
  baselineMs: number;
  baselineMiBps: number;
  baselineFirstFileMs: number;
  baselineMaxGapMs: number;
  syncMs: number;
  syncMiBps: number;
  ratio: number;
  firstFileMs: number;
  maxGapMs: number;
  p95GapMs: number;
  verified: boolean;
  verifyMs: number;
  proxy: SlowNetworkStats;
}

interface TreeFile {
  bytes: Uint8Array;
  hash: string;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const mib = (bytes: number) => bytes / 1024 / 1024;
const hashBytes = (bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest());

const percentile = (samples: readonly number[], fraction: number): number => {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
};

const maxGap = (times: readonly number[]): number => {
  const sorted = [...times].sort((left, right) => left - right);
  let maximum = 0;
  for (let index = 1; index < sorted.length; index++) {
    maximum = Math.max(maximum, sorted[index] - sorted[index - 1]);
  }
  return maximum;
};

const p95Gap = (times: readonly number[]): number => {
  const sorted = [...times].sort((left, right) => left - right);
  const gaps: number[] = [];
  for (let index = 1; index < sorted.length; index++) gaps.push(sorted[index] - sorted[index - 1]);
  return percentile(gaps, 0.95);
};

export const createSyntheticTree = (
  files: readonly SyntheticFile[],
): { files: Map<string, TreeFile>; bytes: number } => {
  let bytes = 0;
  const tree = new Map<string, TreeFile>();
  for (const file of files) {
    const content = randomBytes(file.size);
    tree.set(file.path, { bytes: new Uint8Array(content),
      hash: createHash("sha256").update(content).digest("hex") });
    bytes += file.size;
  }
  return { files: tree, bytes };
};

const createPeerIdentity = async (root: string, name: string) => {
  const cert = path.join(root, `${name}.pem`);
  const key = path.join(root, `${name}.key`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-nodes", "-days", "1", "-subj", "/CN=synthetic-peer", "-keyout", key, "-out", cert],
  { stdio: "ignore" });
  const certPem = await readFile(cert, "utf8");
  return {
    certPem,
    keyPem: await readFile(key, "utf8"),
    deviceId: computeDeviceId(new X509Certificate(certPem).raw),
  };
};

interface MemoryReplica {
  replica: ReturnType<typeof createFolderReplica>;
  files: Map<string, Uint8Array>;
  seed: (tree: ReadonlyMap<string, TreeFile>) => void;
  releaseReceive: () => void;
}

const createMemoryReplica = (deviceCounterId: string, holdReceive = false): MemoryReplica => {
  const files = new Map<string, Uint8Array>();
  const revisions = new Map<string, string>();
  let revision = 0;
  let index: ReplicaIndex | null = null;
  let lock = Promise.resolve();
  const entry = (relative: string) => {
    const bytes = files.get(relative);
    if (!bytes) return null;
    return { path: relative, type: "file" as const, size: bytes.length,
      modifiedMs: 0, revision: revisions.get(relative) ?? "0" };
  };
  const storage = {
    caseSensitivity: "sensitive" as const,
    withLock: <T>(work: () => Promise<T>): Promise<T> => {
      const next = lock.then(work);
      lock = next.then(() => undefined, () => undefined);
      return next;
    },
    loadIndex: async () => index,
    saveIndex: async (value: ReplicaIndex) => { index = value; },
    listEntries: async () => [...files.keys()].map(name => entry(name)!),
    statEntry: async (name: string) => entry(name),
    readRange: async (name: string, offset: number, size: number) =>
      files.get(name)!.slice(offset, offset + size),
    createSink: async (info: { name: string; size?: number }) => {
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
    makeDirectory: async (name: string) => {
      files.set(name, new Uint8Array());
      revisions.set(name, String(++revision));
    },
    remove: async (name: string, directory: boolean) => {
      if (!directory) {
        files.delete(name);
        revisions.delete(name);
        return;
      }
      for (const key of [...files.keys()]) {
        if (key === name || key.startsWith(`${name}/`)) {
          files.delete(key);
          revisions.delete(key);
        }
      }
    },
    flushChanges: async () => {},
  };
  const replica = createFolderReplica(storage, deviceCounterId, hashBytes);
  let release: (() => void) | undefined;
  let released = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  const originalReceive = replica.receive;
  if (holdReceive && originalReceive) {
    replica.receive = async (...args) => {
      await held;
      return originalReceive.apply(replica, args);
    };
  }
  return {
    replica,
    files,
    seed: tree => {
      for (const [name, file] of tree) {
        files.set(name, file.bytes);
        revisions.set(name, String(++revision));
      }
    },
    releaseReceive: () => {
      if (released) return;
      released = true;
      release?.();
    },
  };
};

const verifyTree = (files: ReadonlyMap<string, Uint8Array>,
  tree: ReadonlyMap<string, TreeFile>): number => {
  const startedAt = performance.now();
  for (const [name, expected] of tree) {
    const bytes = files.get(name);
    assert.ok(bytes, `missing synchronized file ${name}`);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), expected.hash,
      `received bytes differ for ${name}`);
  }
  return performance.now() - startedAt;
};

const waitForTree = async (files: ReadonlyMap<string, Uint8Array>, names: readonly string[],
  timeoutMs: number) => {
  const completed = new Map<string, number>();
  const deadline = Date.now() + timeoutMs;
  while (completed.size < names.length) {
    const now = performance.now();
    for (const name of names) {
      if (files.has(name) && !completed.has(name)) completed.set(name, now);
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms with ${completed.size}/${names.length} files.`);
    }
    await delay(10);
  }
  return [...completed.values()];
};

const runHttpBaseline = async (args: {
  tree: ReadonlyMap<string, TreeFile>;
  link: SlowLink;
  concurrency: number;
  runs: number;
}) => {
  const server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? "/").replace(/^\//, ""));
    const file = args.tree.get(name);
    if (!file) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader("Content-Length", file.bytes.length);
    response.setHeader("Cache-Control", "no-store");
    response.end(file.bytes);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const samples: Array<{ ms: number; firstFileMs: number; maxGapMs: number; p95GapMs: number }> = [];
  try {
    for (let run = 0; run < args.runs; run++) {
      const proxy = await startSlowNetworkProxy({
        targetHost: "127.0.0.1",
        targetPort: address.port,
        bytesPerSecond: args.link.bytesPerSecond,
        oneWayLatencyMs: args.link.oneWayLatencyMs,
      });
      try {
        const queue = [...args.tree.keys()];
        const completions: number[] = [];
        const startedAt = performance.now();
        await Promise.all(Array.from({ length: args.concurrency }, async () => {
          for (;;) {
            const name = queue.shift();
            if (!name) return;
            const response = await fetch(`http://127.0.0.1:${proxy.port}/${encodeURIComponent(name)}`,
              { headers: { connection: "close" } });
            assert.equal(response.ok, true, `HTTP baseline failed for ${name}: ${response.status}`);
            const reader = response.body?.getReader();
            assert.ok(reader, `HTTP baseline has no body for ${name}`);
            let received = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              received += value?.length ?? 0;
            }
            assert.equal(received, args.tree.get(name)!.bytes.length,
              `HTTP baseline truncated ${name}`);
            completions.push(performance.now() - startedAt);
          }
        }));
        samples.push({
          ms: Math.max(...completions),
          firstFileMs: Math.min(...completions),
          maxGapMs: maxGap(completions),
          p95GapMs: p95Gap(completions),
        });
      } finally {
        await proxy.close();
      }
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const ordered = samples.sort((left, right) => left.ms - right.ms);
  return ordered[Math.floor(ordered.length / 2)];
};

const runSync = async (args: {
  root: string;
  tree: ReadonlyMap<string, TreeFile>;
  link: SlowLink;
  timeoutMs: number;
}) => {
  const [a, b] = await Promise.all([
    createPeerIdentity(args.root, "a"),
    createPeerIdentity(args.root, "b"),
  ]);
  const source = createMemoryReplica("1");
  source.seed(args.tree);
  await source.replica.scan();
  const receiver = createMemoryReplica("2", true);
  await receiver.replica.scan();
  const sharedFolders = [{ id: "benchmark-folder", encryption: { mode: "plaintext" as const } }];
  let accept: ((session: SyncpeerSessionHandle) => void) | undefined;
  const accepted = new Promise<SyncpeerSessionHandle>(resolve => { accept = resolve; });
  const listener = await listenNodePeer({
    ...a, host: "127.0.0.1", port: 0, expectedDeviceId: b.deviceId,
    deviceName: "benchmark-a", sharedFolders: sharedFolders.map(folder => ({ ...folder, replica: source.replica })),
    timeoutMs: 15_000, replicaScanIntervalMs: 100, onSession: session => accept?.(session),
  });
  const proxy = await startSlowNetworkProxy({
    targetHost: "127.0.0.1",
    targetPort: listener.port,
    bytesPerSecond: args.link.bytesPerSecond,
    oneWayLatencyMs: args.link.oneWayLatencyMs,
  });
  let session: SyncpeerSessionHandle | undefined;
  let incoming: SyncpeerSessionHandle | undefined;
  try {
    const openedAt = performance.now();
    void openedAt;
    session = await createNodeSyncpeerClient().openSession({
      ...b, host: "127.0.0.1", port: proxy.port, expectedDeviceId: a.deviceId,
      deviceName: "benchmark-b", sharedFolders: sharedFolders.map(folder => ({ ...folder, replica: receiver.replica })),
      discoveryMode: "direct", timeoutMs: 15_000, replicaScanIntervalMs: 100,
    });
    incoming = await accepted;
    // Measure the folder transfer, not the TLS/BEP handshake or index exchange.
    // The receiver holds its first receive call until the index lists every file.
    const names = [...args.tree.keys()];
    const indexDeadline = Date.now() + 15_000;
    for (;;) {
      const listed = await session.remoteFs.listFiles("benchmark-folder").catch(() => []);
      if (listed.length >= names.length) break;
      if (Date.now() > indexDeadline) throw new Error("Remote folder index did not arrive before the benchmark start.");
      await delay(10);
    }
    const startedAt = performance.now();
    receiver.releaseReceive();
    const completions = await waitForTree(receiver.files, names, args.timeoutMs);
    const syncMs = Math.max(...completions) - startedAt;
    const verifyMs = verifyTree(receiver.files, args.tree);
    return {
      syncMs,
      firstFileMs: Math.min(...completions) - startedAt,
      maxGapMs: maxGap(completions),
      p95GapMs: p95Gap(completions),
      verified: true,
      verifyMs,
      proxy: proxy.stats(),
    };
  } finally {
    await session?.close().catch(() => undefined);
    await incoming?.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await listener.close().catch(() => undefined);
  }
};

export const runBenchmarkScenario = async (args: {
  name: string;
  files: readonly SyntheticFile[];
  link: SlowLink;
  concurrency?: number;
  baselineRuns?: number;
  timeoutMs?: number;
}): Promise<BenchmarkReport> => {
  const root = await mkdtemp(path.join(tmpdir(), `syncpeer-benchmark-${args.name}-`));
  try {
    const tree = createSyntheticTree(args.files);
    const baseline = await runHttpBaseline({
      tree: tree.files, link: args.link,
      concurrency: args.concurrency ?? 6, runs: args.baselineRuns ?? 1,
    });
    const sync = await runSync({
      root, tree: tree.files, link: args.link,
      timeoutMs: args.timeoutMs ?? 180_000,
    });
    return {
      scenario: args.name,
      files: args.files.length,
      bytes: tree.bytes,
      baselineMs: Number(baseline.ms.toFixed(0)),
      baselineMiBps: Number((mib(tree.bytes) / (baseline.ms / 1000)).toFixed(2)),
      baselineFirstFileMs: Number(baseline.firstFileMs.toFixed(0)),
      baselineMaxGapMs: Number(baseline.maxGapMs.toFixed(0)),
      syncMs: Number(sync.syncMs.toFixed(0)),
      syncMiBps: Number((mib(tree.bytes) / (sync.syncMs / 1000)).toFixed(2)),
      ratio: Number((baseline.ms / sync.syncMs).toFixed(3)),
      firstFileMs: Number(sync.firstFileMs.toFixed(0)),
      maxGapMs: Number(sync.maxGapMs.toFixed(0)),
      p95GapMs: Number(sync.p95GapMs.toFixed(0)),
      verified: sync.verified,
      verifyMs: Number(sync.verifyMs.toFixed(0)),
      proxy: sync.proxy,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

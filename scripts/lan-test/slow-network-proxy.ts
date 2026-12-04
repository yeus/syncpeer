import net from "node:net";
import { once } from "node:events";

/**
 * Test-only userspace network shaper.
 *
 * The proxy forwards TCP bytes in bounded bursts. Each burst waits a fixed
 * one-way latency and then spends tokens from a shared per-direction bucket.
 * Both a plain HTTP download and the peer transport therefore see the same
 * latency and bandwidth limits, which makes the fetch baseline comparable.
 */
export interface SlowNetworkOptions {
  targetHost: string;
  targetPort: number;
  bytesPerSecond: number;
  oneWayLatencyMs: number;
}

export interface SlowNetworkStats {
  bytesClientToTarget: number;
  bytesTargetToClient: number;
  firstByteAtMs: number | null;
  lastByteAtMs: number | null;
  connections: number;
}

export interface SlowNetworkProxy {
  port: number;
  stats: () => SlowNetworkStats;
  close: () => Promise<void>;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms)));

const createTokenBucket = (bytesPerSecond: number, capacity: number) => {
  let tokens = capacity;
  let updatedAt = performance.now();
  return async (bytes: number): Promise<void> => {
    for (;;) {
      const now = performance.now();
      tokens = Math.min(capacity, tokens + (now - updatedAt) / 1000 * bytesPerSecond);
      updatedAt = now;
      if (tokens >= bytes) {
        tokens -= bytes;
        return;
      }
      await delay((bytes - tokens) / bytesPerSecond * 1000);
    }
  };
};

interface PacerOptions {
  source: net.Socket;
  destination: net.Socket;
  bucket: (bytes: number) => Promise<void>;
  burstBytes: number;
  oneWayLatencyMs: number;
  record: (bytes: number) => void;
}

const createPacer = (options: PacerOptions) => {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let timer: NodeJS.Timeout | undefined;
  let chain = Promise.resolve();
  let ended = false;
  let disposed = false;

  const flush = () => {
    if (pendingBytes === 0 || disposed) return;
    const chunks = pending;
    const bytes = pendingBytes;
    pending = [];
    pendingBytes = 0;
    chain = chain.then(async () => {
      await delay(options.oneWayLatencyMs);
      await options.bucket(bytes);
      if (options.destination.destroyed) return;
      if (!options.destination.write(Buffer.concat(chunks, bytes))) {
        await once(options.destination, "drain").catch(() => undefined);
      }
      options.record(bytes);
    }).catch(() => undefined);
    if (!options.source.destroyed) options.source.resume();
  };

  const schedule = () => {
    if (pendingBytes >= options.burstBytes) {
      if (timer) clearTimeout(timer);
      timer = undefined;
      flush();
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, 30);
  };

  options.source.on("data", (chunk: Buffer) => {
    if (ended || disposed) return;
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (pendingBytes >= options.burstBytes * 2) options.source.pause();
    schedule();
  });
  options.source.on("end", () => {
    ended = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    flush();
    void chain.finally(() => {
      if (!disposed && !options.destination.destroyed) options.destination.end();
    });
  });
  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
};

export const startSlowNetworkProxy = async (
  options: SlowNetworkOptions,
): Promise<SlowNetworkProxy> => {
  if (!Number.isFinite(options.bytesPerSecond) || options.bytesPerSecond <= 0) {
    throw new Error("Slow-network bandwidth must be positive.");
  }
  if (!Number.isFinite(options.oneWayLatencyMs) || options.oneWayLatencyMs < 0) {
    throw new Error("Slow-network latency must be non-negative.");
  }
  // A burst is roughly the bandwidth-delay product of a 50 ms slice. Larger
  // windows fill the bucket; smaller request/response messages still pay one
  // latency per flush.
  const burstBytes = Math.max(64 * 1024, Math.round(options.bytesPerSecond * 0.05));
  const bucketCapacity = Math.max(burstBytes, Math.round(options.bytesPerSecond * 0.2));
  const clientToTarget = createTokenBucket(options.bytesPerSecond, bucketCapacity);
  const targetToClient = createTokenBucket(options.bytesPerSecond, bucketCapacity);
  const startedAt = performance.now();
  const stats: SlowNetworkStats = {
    bytesClientToTarget: 0,
    bytesTargetToClient: 0,
    firstByteAtMs: null,
    lastByteAtMs: null,
    connections: 0,
  };
  const sockets = new Set<net.Socket>();
  const disposers = new Set<() => void>();

  const record = (direction: "up" | "down", bytes: number) => {
    const at = performance.now() - startedAt;
    if (stats.firstByteAtMs === null) stats.firstByteAtMs = at;
    stats.lastByteAtMs = at;
    if (direction === "up") stats.bytesClientToTarget += bytes;
    else stats.bytesTargetToClient += bytes;
  };

  const server = net.createServer({ allowHalfOpen: true }, client => {
    stats.connections++;
    const target = net.connect({ host: options.targetHost, port: options.targetPort,
      allowHalfOpen: true });
    sockets.add(client);
    sockets.add(target);
    const disposeUp = createPacer({ source: client, destination: target, bucket: clientToTarget,
      burstBytes, oneWayLatencyMs: options.oneWayLatencyMs, record: bytes => record("up", bytes) });
    const disposeDown = createPacer({ source: target, destination: client, bucket: targetToClient,
      burstBytes, oneWayLatencyMs: options.oneWayLatencyMs, record: bytes => record("down", bytes) });
    disposers.add(disposeUp);
    disposers.add(disposeDown);
    const destroy = () => {
      disposeUp();
      disposeDown();
      client.destroy();
      target.destroy();
    };
    client.once("error", destroy);
    target.once("error", destroy);
    client.once("close", () => sockets.delete(client));
    target.once("close", () => sockets.delete(target));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Slow-network proxy did not bind a TCP port.");
  }

  return {
    port: address.port,
    stats: () => ({ ...stats }),
    close: async () => {
      for (const dispose of disposers) dispose();
      disposers.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
};

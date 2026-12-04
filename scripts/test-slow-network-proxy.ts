import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { startSlowNetworkProxy } from "./lan-test/slow-network-proxy.ts";

const listen = async (handler: (socket: net.Socket) => void) => {
  const server = net.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, port: address.port };
};

const receiveAll = (port: number): Promise<{ bytes: Buffer; elapsedMs: number }> =>
  new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const chunks: Buffer[] = [];
    const socket = net.connect(port, "127.0.0.1");
    socket.on("data", chunk => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve({
      bytes: Buffer.concat(chunks),
      elapsedMs: performance.now() - startedAt,
    }));
  });

test("slow-network proxy preserves bytes and enforces latency and bandwidth", { timeout: 15000 }, async () => {
  const payload = Buffer.alloc(4 * 1024 * 1024);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  const target = await listen(socket => socket.end(payload));
  const proxy = await startSlowNetworkProxy({
    targetHost: "127.0.0.1",
    targetPort: target.port,
    bytesPerSecond: 2 * 1024 * 1024,
    oneWayLatencyMs: 20,
  });
  try {
    const result = await receiveAll(proxy.port);
    assert.equal(result.bytes.length, payload.length);
    assert.deepEqual(result.bytes, payload);
    assert.ok(result.elapsedMs >= 1_500, `proxy was unexpectedly fast: ${result.elapsedMs.toFixed(0)}ms`);
    assert.ok(result.elapsedMs <= 8_000, `proxy was unexpectedly slow: ${result.elapsedMs.toFixed(0)}ms`);
    const stats = proxy.stats();
    assert.equal(stats.connections, 1);
    assert.equal(stats.bytesTargetToClient, payload.length);
    assert.equal(stats.bytesClientToTarget, 0);
    assert.ok(stats.firstByteAtMs !== null && stats.firstByteAtMs >= 15,
      `latency was not applied: ${stats.firstByteAtMs}`);
  } finally {
    await proxy.close();
    await new Promise<void>(resolve => target.server.close(() => resolve()));
  }
});

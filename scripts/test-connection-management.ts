import assert from "node:assert/strict";
import test from "node:test";
import {
  createConnectionLifecycle,
  retryDelayMs,
  waitForLifecyclePhase,
  type ConnectionLifecycleState,
} from "../packages/core/dist/ui/connectionLifecycle.js";
import { buildConnectionDetails, fromConnectionSettings, toConnectionSettings } from
  "../packages/core/dist/ui/connectionState.js";
import { createSyncpeerSessionStore } from "../packages/core/dist/ui/sessionStore.js";
import { serializeConnectionKey } from "../packages/core/dist/ui/connectionKey.js";
import {
  createSyncpeerCoreClient,
  candidateCooldownMs,
  candidatePreferenceScore,
  orderCandidatesForReconnect,
  normalizeDiscoveredCandidates,
  UploadOutcomeUnknownError,
  withMetadataSession,
  type SyncpeerSessionHandle,
} from "../packages/core/dist/client.js";
import {
  createCheckpointedDownloadSink,
  RemoteMetadataChangedError,
  DownloadInterruptedError,
} from "../packages/core/dist/transfer/stream.js";
import { createRecoveringRemoteFs } from "../packages/core/dist/ui/recoveringRemoteFs.js";
import { RemoteFs } from "../packages/core/dist/core/model/remoteFs.js";
import { sanitizeDiagnosticArtifact, sanitizeDiagnosticText } from "../packages/shared/modules/diagnosticSanitizer.ts";

const remoteFs = {} as SyncpeerSessionHandle["remoteFs"];

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
};

const session = (sessionRemoteFs = remoteFs) => {
  const closed = deferred<Awaited<SyncpeerSessionHandle["closed"]>>();
  let isClosed = false;
  const finish = (closure: Awaited<SyncpeerSessionHandle["closed"]>) => {
    isClosed = true;
    closed.resolve(closure);
  };
  return {
    remoteFs: sessionRemoteFs,
    connectedVia: "redacted-test-path",
    transportKind: "direct-tcp" as const,
    connectionScope: "lan" as const,
    isClosed: () => isClosed,
    close: async () => finish({ kind: "manual", message: "closed" }),
    closed: closed.promise,
    finish,
  };
};

test("permanent encrypted-roster errors enter terminal state without retry storms", async () => {
  let opened = 0, ready = false, scheduled = 0;
  const lifecycle = createConnectionLifecycle<string>({
    keyFor: peer => peer,
    open: async () => {
      opened++;
      if (ready) return session();
      const error = new Error("Encrypted peer permissions are unavailable.");
      error.name = "ProtectedPeerRosterUnavailableError";
      throw error;
    },
    shouldRetry: error => !(error instanceof Error &&
      error.name === "ProtectedPeerRosterUnavailableError"),
    sleep: async () => { scheduled++; },
  });
  await assert.rejects(lifecycle.connect("synthetic-peer"),
    /Encrypted peer permissions are unavailable/);
  assert.equal(lifecycle.getState().phase, "error");
  assert.equal(lifecycle.getState().nextRetryAtMs, null);
  assert.equal(opened, 1);
  assert.equal(scheduled, 0);
  await lifecycle.setForeground(false);
  await lifecycle.setForeground(true);
  assert.equal(opened, 1, "Returning to foreground must not replay a permanently failed dial.");
  ready = true;
  await lifecycle.connect("synthetic-peer");
  assert.equal(lifecycle.getState().phase, "connected",
    "An explicit retry after storage recovery must still work.");
  await lifecycle.disconnect();
});

test("Android service-owned connection is not aborted when a sharesheet hides the Activity", async () => {
  const pending = deferred<ReturnType<typeof session>>();
  const connected = session();
  let signal: AbortSignal | undefined;
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    serviceOwnsSession: true,
    keyFor: peer => peer,
    open: async (_peer, controllerSignal) => {
      opens++;
      signal = controllerSignal;
      return pending.promise;
    },
  });
  const opening = lifecycle.connect("synthetic-peer");
  await Promise.resolve();
  await lifecycle.setForeground(false);
  assert.equal(signal?.aborted, false, "Activity pause must not abort native-owned peer startup.");
  pending.resolve(connected);
  assert.equal(await opening, connected);
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.setForeground(true);
  assert.equal(opens, 1, "Foreground return must not initiate a redundant dial.");
  await lifecycle.disconnect();
});

test("Android service-owned sessions do not let a hidden WebView issue competing retries", async () => {
  const first = session();
  const resumed = session();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    serviceOwnsSession: true,
    keyFor: peer => peer,
    open: async () => ++opens === 1 ? first : resumed,
    sleep: async () => undefined,
  });
  await lifecycle.connect("synthetic-peer");
  await lifecycle.setForeground(false);
  first.finish({ kind: "transport", message: "Peer connection lost" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(opens, 1, "Android native service alone retries while Activity is hidden.");
  await lifecycle.setOnline(false);
  await lifecycle.setOnline(true);
  assert.equal(opens, 1, "Network return in the background must not start a WebView dial.");
  await assert.rejects(lifecycle.ensureSession(), /suspended or offline/);
  await assert.rejects(lifecycle.connect("synthetic-peer"), /suspended or offline/);
  assert.equal(opens, 1, "Hidden metadata recovery must not dial either.");
  await lifecycle.setForeground(true);
  assert.equal(opens, 2, "Foreground UI may reattach to the service-owned session.");
  await lifecycle.disconnect();
});
test("Android proxy never probes for a replacement transport owned by the native service", async () => {
  const first = { ...session(), transportKind: "relay" as const };
  const timer = deferred<void>();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    serviceOwnsSession: true,
    keyFor: peer => peer,
    open: async () => ++opens === 1 ? first : session(),
    sleep: () => timer.promise,
  });
  try {
    await lifecycle.connect("synthetic-peer");
    timer.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(opens, 1, "Only the native transport lifecycle may probe for upgrades.");
  } finally {
    await lifecycle.disconnect();
  }
});


test("transport configuration changes invalidate browser and Android service session keys", () => {
  const options = { host: "", port: 22000, remoteId: "synthetic-peer",
    deviceName: "Android test device", discoveryMode: "automatic" as const,
    discoveryServer: "https://localhost:12345/v2/?id=server-device",
    enableRelayFallback: true };
  const key = (overrides: Partial<typeof options> = {}, revision = 0) =>
    serializeConnectionKey({ ...options, ...overrides }, "cert", "key", revision);
  assert.equal(key(), key({}));
  assert.equal(key({ discoveryServer: "https://localhost:12345/v2/?id=server-device" }), key());
  for (const overrides of [
    { discoveryMode: "direct" as const },
    { discoveryServer: "https://localhost:12346/v2/?id=server-device" },
    { host: "127.0.0.1" },
    { port: 22400 },
    { enableRelayFallback: false },
  ]) assert.notEqual(key(overrides), key(), JSON.stringify(overrides));
  assert.notEqual(key({}, 1), key());
  assert.notEqual(serializeConnectionKey(options, "other-cert", "key"), key());
});

test("a lifecycle retry waiter unsubscribes if connect finishes during subscription", async () => {
  let unsubscribeCalls = 0;
  const lifecycle = {
    getState: () => ({ phase: "waiting" }),
    subscribe: (listener: (state: { phase: string }) => void) => {
      listener({ phase: "connected" });
      return () => { unsubscribeCalls += 1; };
    },
  } as never;

  assert.equal(await waitForLifecyclePhase(lifecycle, "connected", 60_000), true);
  assert.equal(unsubscribeCalls, 1);
});

test("legacy global discovery migrates to automatic", () => {
  const stored = fromConnectionSettings({
    host: "example.invalid",
    port: 22000,
    cert: "",
    key: "",
    remoteId: "",
    deviceName: "test",
    timeoutMs: 1000,
    discoveryMode: "global",
    discoveryServer: "",
    enableRelayFallback: true,
    autoAcceptNewDevices: false,
    autoAcceptIntroducedFolders: false,
  });
  assert.equal(stored.discoveryMode, "automatic");
  assert.equal(fromConnectionSettings(null).discoveryMode, "automatic");
});

test("the incoming listen port is independent of the remote peer port and survives settings storage", () => {
  const defaults = fromConnectionSettings(null);
  assert.equal(defaults.listenPort, 22000);
  const configured = fromConnectionSettings({ ...defaults, port: 22001, listenPort: 22999 });
  assert.equal(buildConnectionDetails(configured, {}).port, 22001);
  assert.equal(buildConnectionDetails(configured, {}).listenPort, 22999);
  assert.equal(fromConnectionSettings(toConnectionSettings(configured)).listenPort, 22999);
  assert.equal(fromConnectionSettings({ ...configured, listenPort: 70000 }).listenPort, 22000);
});

test("direct QUIC survives settings storage and reaches the connector", () => {
  const configured = { ...fromConnectionSettings(null), discoveryMode: "direct" as const, quicOnly: true };
  const restored = fromConnectionSettings(toConnectionSettings(configured));
  assert.equal(restored.quicOnly, true);
  assert.equal(buildConnectionDetails(restored, {}).quicOnly, true);
});

test("retry backoff is bounded and supports deterministic jitter", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 9].map((streak) => retryDelayMs(streak, () => 0.5)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000],
  );
  assert.equal(retryDelayMs(0, () => 0), 800);
  assert.equal(retryDelayMs(0, () => 1), 1200);
});

test("candidate preference and cooldown match Syncthing ordering", () => {
  const candidate = (protocol: "tcp" | "quic" | "relay", scope: "lan" | "wan") => ({
    address: `${protocol}://test.invalid:22000`,
    protocol,
    host: "test.invalid",
    port: 22000,
    scope,
  });
  assert.deepEqual([
    candidatePreferenceScore(candidate("tcp", "lan")),
    candidatePreferenceScore(candidate("quic", "lan")),
    candidatePreferenceScore(candidate("tcp", "wan")),
    candidatePreferenceScore(candidate("quic", "wan")),
    candidatePreferenceScore(candidate("relay", "wan")),
  ], [500, 400, 300, 200, 0]);
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(candidateCooldownMs), [5000, 10000, 20000, 40000, 60000, 60000]);
});

test("reconnect candidates prioritize authenticated LAN addresses and quarantine failures", () => {
  const ipv4 = { address: "tcp://192.168.0.10:22000", protocol: "tcp" as const,
    host: "192.168.0.10", port: 22000, scope: "lan" as const, source: "local" as const };
  const ipv6 = { address: "tcp://[fe80::10]:22000", protocol: "tcp" as const,
    host: "fe80::10", port: 22000, scope: "lan" as const, source: "global" as const };
  const quic = { address: "quic://192.168.0.10:22000", protocol: "quic" as const,
    host: "192.168.0.10", port: 22000, scope: "lan" as const, source: "local" as const };
  const history = new Map([["tcp:fe80::10:22000", {
    failures: 0, successes: 1, shortLived: 0, cooldownUntilMs: 0,
    lastAuthenticatedAtMs: 10_000, candidate: ipv6,
  }]]);
  const rank = (now: number) => orderCandidatesForReconnect([quic, ipv6, ipv4], history, now);
  assert.equal(rank(10_500)[0], ipv6, "Authenticated IPv6 can beat default IPv4 preference");
  assert.equal(rank(611_000)[0], ipv4, "Stale endpoint success must expire");
  history.set("tcp:fe80::10:22000", {
    ...history.get("tcp:fe80::10:22000")!, cooldownUntilMs: 31_000,
  });
  assert.equal(rank(12_000)[0], ipv4, "Failing addresses cannot block healthy candidates");
  assert.equal(rank(31_001)[0], ipv6, "Cooldown expiry restores a recently authenticated endpoint");
});

function cooldownFixture(runtime?: Parameters<typeof createSyncpeerCoreClient>[1]) {
  let attempts = 0;
  const client = createSyncpeerCoreClient({
    connectTls: async () => { attempts++; throw new Error("Synthetic dial failure"); },
    sha256: async () => new Uint8Array(32), randomBytes: async size => new Uint8Array(size),
    discoveryFetch: async () => ({ ok: true, status: 200, text: async () => "",
      json: async () => ({ addresses: ["tcp://synthetic.invalid:22000"] }) }),
  }, runtime);
  const options = { host: "", port: 22000, discoveryMode: "global" as const,
    expectedDeviceId: "SYNTHETIC", certPem: "synthetic", keyPem: "synthetic",
    deviceName: "synthetic", timeoutMs: 15000 };
  return { client, options, attempts: () => attempts };
}

test("repeated early peer closes do not invent a missing-approval diagnosis", async () => {
  let attempted = 0;
  const client = createSyncpeerCoreClient({
    connectTls: async () => { attempted++; throw new Error("Connection closed"); },
    sha256: async () => new Uint8Array(32), randomBytes: async size => new Uint8Array(size),
    discoveryFetch: async () => ({ ok: true, status: 200, text: async () => "",
      json: async () => ({ addresses: ["tcp://192.0.2.10:22000", "tcp://192.0.2.11:22000"] }) }),
  });
  const error = await client.openSession({
    host: "", port: 22000, discoveryMode: "global", expectedDeviceId: "SYNTHETIC",
    certPem: "synthetic", keyPem: "synthetic", deviceName: "synthetic", timeoutMs: 3000,
  }).then(() => new Error("Unexpectedly connected"), failure => failure as Error);
  assert.equal(attempted, 2);
  assert.match(error.message, /closed before BEP session readiness/);
  assert.doesNotMatch(error.message, /remote peer rejected|waiting for approval|accept the new device/i);
});

test("a reconnect waits for candidate cooldown instead of reporting an undialed failure", async () => {
  let timeMs = 0;
  const sleeps: number[] = [];
  const f = cooldownFixture({ now: () => timeMs,
    sleep: async ms => { sleeps.push(ms); timeMs += ms; } });
  await assert.rejects(f.client.openSession(f.options), /Synthetic dial failure/);
  await assert.rejects(f.client.openSession(f.options), /Synthetic dial failure/);
  assert.equal(f.attempts(), 2);
  assert.deepEqual(sleeps, [5000]);
});

test("aborting a candidate cooldown removes its pending timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const f = cooldownFixture();
  await assert.rejects(f.client.openSession(f.options), /Synthetic dial failure/);
  const stop = new AbortController();
  const opening = f.client.openSession(f.options, stop.signal);
  await new Promise(resolve => setImmediate(resolve));
  stop.abort();
  await assert.rejects(opening);
  assert.equal(f.attempts(), 1);
  t.mock.timers.runAll();
  assert.equal(Date.now(), 0, "Cancelled cooldown must not leave a timer to advance the clock");
});

test("automatic candidates combine, normalize, deduplicate, and rank all sources", () => {
  const candidates = normalizeDiscoveredCandidates([
    { address: "tcp://HOST.invalid:22000", protocol: "tcp", host: "HOST.invalid", port: 22000, scope: "wan", source: "manual" },
    { address: "quic://HOST.invalid:22000", protocol: "quic", host: "HOST.invalid", port: 22000, scope: "wan", source: "manual" },
    { address: "tcp://host.invalid:22000", protocol: "tcp", host: "host.invalid", port: 22000, scope: "wan", source: "global" },
    { address: "relay://relay.invalid:22067", protocol: "relay", host: "relay.invalid", port: 22067, scope: "wan", source: "global" },
    { address: "quic://192.168.1.3:22000", protocol: "quic", host: "192.168.1.3", port: 22000, scope: "lan", source: "local" },
    { address: "tcp://192.168.1.2:22000", protocol: "tcp", host: "192.168.1.2", port: 22000, scope: "lan", source: "local" },
  ]);
  assert.deepEqual(candidates.map((candidate) => candidate.address), [
    "tcp://192.168.1.2:22000",
    "quic://192.168.1.3:22000",
    "tcp://HOST.invalid:22000",
    "quic://HOST.invalid:22000",
    "relay://relay.invalid:22067",
  ]);
});

test("socket closure updates state and reconnects without polling", async () => {
  const first = session();
  const second = session();
  const opened = [first, second];
  const sleeps: Array<() => void> = [];
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => opened.shift()!,
    keyFor: (value) => value,
    sleep: () => new Promise<void>((resolve) => sleeps.push(resolve)),
    random: () => 0.5,
  });

  await lifecycle.connect("peer");
  assert.equal(lifecycle.getState().phase, "connected");
  first.finish({ kind: "transport", message: "connection reset" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lifecycle.getState().phase, "waiting");
  assert.equal(lifecycle.getState().attempt, 1);
  sleeps.shift()?.();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.disconnect();
});

test("a manually closed active socket retries if the peer is still desired", async () => {
  const first = session();
  const second = session();
  const opened = [first, second];
  const sleeps: Array<() => void> = [];
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => opened.shift()!,
    keyFor: value => value,
    sleep: () => new Promise<void>(resolve => sleeps.push(resolve)),
    random: () => 0.5,
  });
  await lifecycle.connect("peer");
  first.finish({ kind: "manual", message: "BEP connection superseded by peer arbitration" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lifecycle.getState().phase, "waiting");
  assert.equal(lifecycle.getSession(), null);
  sleeps.shift()?.();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lifecycle.getSession(), second);
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.disconnect();
});

test("manual disconnect cancels a pending retry", async () => {
  const first = session();
  let opens = 0;
  const sleeps: Array<() => void> = [];
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => { opens += 1; return first; },
    keyFor: (value) => value,
    sleep: () => new Promise<void>((resolve) => sleeps.push(resolve)),
    random: () => 0.5,
  });
  await lifecycle.connect("peer");
  first.finish({ kind: "transport", message: "eof" });
  await Promise.resolve();
  await lifecycle.disconnect();
  sleeps.shift()?.();
  await Promise.resolve();
  assert.equal(opens, 1);
  assert.equal(lifecycle.getState().phase, "idle");
});

test("an authenticated incoming session can satisfy the desired connection", async () => {
  const outgoing = deferred<ReturnType<typeof session>>();
  const incoming = session();
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => outgoing.promise,
    keyFor: (value) => value,
  });

  const connecting = lifecycle.connect("peer");
  await Promise.resolve();
  assert.equal(await lifecycle.adopt("peer", incoming), true);
  assert.equal(lifecycle.getSession(), incoming);
  assert.equal(lifecycle.getState().phase, "connected");

  const obsolete = session();
  outgoing.resolve(obsolete);
  assert.equal(await connecting, incoming);
  assert.equal(obsolete.isClosed(), true);

  const wrongPeer = session();
  assert.equal(await lifecycle.adopt("different-peer", wrongPeer), false);
  assert.equal(wrongPeer.isClosed(), true);
  await lifecycle.disconnect();
});

test("preferred outgoing wins after an adopted incoming socket is superseded", async () => {
  const opening = deferred<ReturnType<typeof session>>();
  const incoming = session();
  const outgoing = session();
  const sleeps: Array<() => void> = [];
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => opening.promise,
    keyFor: value => value,
    sleep: () => new Promise<void>(resolve => sleeps.push(resolve)),
    random: () => 0.5,
  });

  const connecting = lifecycle.connect("peer");
  await Promise.resolve();
  assert.equal(await lifecycle.adopt("peer", incoming), true);
  incoming.finish({ kind: "manual", message: "Incoming superseded by preferred outgoing" });
  await Promise.resolve();
  await Promise.resolve();
  opening.resolve(outgoing);
  assert.equal(await connecting, outgoing);
  assert.equal(lifecycle.getSession(), outgoing);
  assert.equal(outgoing.isClosed(), false);
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.disconnect();
  for (const release of sleeps) release();
});

test("an opening keeps the same incoming session that was adopted before it resolved", async () => {
  const opening = deferred<ReturnType<typeof session>>();
  const incoming = session();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      opens += 1;
      return opening.promise;
    },
    keyFor: value => value,
  });

  const connecting = lifecycle.connect("peer");
  await Promise.resolve();
  assert.equal(await lifecycle.adopt("peer", incoming), true);
  opening.resolve(incoming);

  assert.equal(await connecting, incoming);
  assert.equal(lifecycle.getSession(), incoming);
  assert.equal(incoming.isClosed(), false);
  assert.equal(opens, 1, "The already-adopted incoming session should finish the opening.");
  await lifecycle.disconnect();
});

test("an opening accepts the refreshed active session after its configuration key changes", async () => {
  let revision = 0;
  let rejectFirstOpening!: (error: Error) => void;
  const firstOpening = new Promise<ReturnType<typeof session>>((_, reject) => {
    rejectFirstOpening = reject;
  });
  const refreshed = session();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      opens += 1;
      return opens === 1 ? firstOpening : refreshed;
    },
    keyFor: (value) => `${value}:${revision}`,
  });

  const connecting = lifecycle.connect("peer");
  await Promise.resolve();
  revision += 1;
  const refreshing = lifecycle.ensureSession("peer");
  rejectFirstOpening(new Error("The incoming listener refreshed."));

  assert.equal(await refreshing, refreshed);
  assert.equal(await connecting, refreshed);
  assert.equal(lifecycle.getSession(), refreshed);
  await lifecycle.disconnect();
});

test("a stale opening cannot close the incoming session adopted for the current revision", async () => {
  let revision = 0;
  const opening = deferred<ReturnType<typeof session>>();
  const incoming = session();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      opens += 1;
      if (opens > 1) throw new Error("The adopted session should satisfy the opening.");
      return opening.promise;
    },
    keyFor: value => `${value}:${revision}`,
    sleep: () => new Promise(() => {}),
  });
  const connecting = lifecycle.connect("peer");
  await Promise.resolve();
  revision += 1;
  assert.equal(await lifecycle.adopt("peer", incoming), true);
  opening.resolve(incoming);
  try {
    assert.equal(await connecting, incoming);
    assert.equal(incoming.isClosed(), false);
    assert.equal(lifecycle.getSession(), incoming);
    assert.equal(opens, 1);
  } finally {
    await lifecycle.disconnect();
  }
});

test("manual disconnect aborts and cleans up a pending opening", async () => {
  const pending = deferred<ReturnType<typeof session>>();
  let openingSignal: AbortSignal | undefined;
  const lifecycle = createConnectionLifecycle<string>({
    open: async (_options, signal) => {
      openingSignal = signal;
      return pending.promise;
    },
    keyFor: (value) => value,
  });
  const connecting = lifecycle.connect("peer");
  await Promise.resolve();
  await lifecycle.disconnect();
  assert.equal(openingSignal?.aborted, true);
  const opened = session();
  let closes = 0;
  const close = opened.close;
  opened.close = async () => { closes += 1; await close(); };
  pending.resolve(opened);
  await assert.rejects(connecting, /cancelled/i);
  assert.equal(closes, 1);
  assert.equal(lifecycle.getState().phase, "idle");
});

test("session store stays stopping until transport shutdown finishes", async () => {
  const shutdown = deferred<void>();
  const store = createSyncpeerSessionStore({
    transport: {
      connectAndSync: async () => remoteFs,
      connectAndGetOverview: async () => { throw new Error("not used"); },
      connectAndGetFolderVersions: async () => [],
      disconnect: () => shutdown.promise,
    },
  });

  const disconnecting = store.actions.disconnect();
  assert.equal(store.getState().phase, "stopping");
  shutdown.resolve();
  await disconnecting;
  assert.equal(store.getState().phase, "idle");
});

test("an automatic reconnect rehydrates the session overview", async () => {
  let attempts = 0;
  let timeMs = 0;
  let onLifecycle: ((state: ConnectionLifecycleState) => void) | undefined;
  const store = createSyncpeerSessionStore({
    now: () => timeMs,
    sleep: async (ms) => { timeMs += ms; },
    transport: {
      connectAndSync: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("connection closed");
        return remoteFs;
      },
      connectAndGetOverview: async () => ({
        folders: [],
        device: null,
        folderSyncStates: [],
        connectedVia: "redacted-test-path",
        transportKind: "direct-tcp",
      }),
      connectAndGetFolderVersions: async () => [],
      subscribeLifecycle: (listener) => {
        onLifecycle = listener;
        return () => undefined;
      },
    },
  });
  const options = { host: "test.invalid", port: 22000, deviceName: "test" };

  await assert.rejects(store.actions.connect(options), /connection closed/);
  assert.equal(store.getState().pending.connecting, false);
  assert.equal(store.getState().remoteFs, null);
  onLifecycle?.({
    phase: "connected",
    attempt: 1,
    nextRetryAtMs: null,
    closureReason: null,
    upgradeStatus: "idle",
  });
  assert.equal(store.getState().phase, "reconnecting");
  for (let index = 0; index < 20 && store.getState().phase !== "connected"; index += 1) {
    await Promise.resolve();
  }
  assert.equal(store.getState().phase, "connected");
  assert.equal(store.getState().remoteFs, remoteFs);
  assert.equal(attempts, 2, "A later lifecycle reconnect should recover the missing runtime.");
});

test("a transport reconnect refreshes the overview while the recovering remoteFs stays bound", async () => {
  let onLifecycle: ((state: ConnectionLifecycleState) => void) | undefined;
  let overviewVersion = 0;
  let overviewCalls = 0;
  const store = createSyncpeerSessionStore({
    transport: {
      connectAndSync: async () => remoteFs,
      connectAndGetOverview: async () => {
        overviewCalls += 1;
        return {
          folders: [{ id: overviewVersion ? "new-folder" : "old-folder",
            label: overviewVersion ? "New folder" : "Old folder", readOnly: false }],
          device: null,
          folderSyncStates: [],
          connectedVia: "redacted-test-path",
          transportKind: "direct-tcp" as const,
        };
      },
      connectAndGetFolderVersions: async () => [],
      subscribeLifecycle: listener => {
        onLifecycle = listener;
        return () => undefined;
      },
    },
  });
  const options = { host: "test.invalid", port: 22000, deviceName: "test" };

  await store.actions.connect(options);
  assert.deepEqual(store.getState().folders.map(folder => folder.id), ["old-folder"]);
  const callsBeforeReconnect = overviewCalls;
  overviewVersion = 1;
  onLifecycle?.({
    phase: "reconnecting",
    attempt: 1,
    nextRetryAtMs: null,
    closureReason: "configuration changed",
    upgradeStatus: "idle",
  });
  onLifecycle?.({
    phase: "connected",
    attempt: 0,
    nextRetryAtMs: null,
    closureReason: null,
    upgradeStatus: "idle",
  });
  for (let index = 0; index < 20 &&
    store.getState().folders[0]?.id !== "new-folder"; index += 1) {
    await Promise.resolve();
  }
  assert.ok(overviewCalls > callsBeforeReconnect,
    "A replacement transport session must refresh the existing UI overview.");
  assert.deepEqual(store.getState().folders.map(folder => folder.id), ["new-folder"]);});


test("a reconnect does not drop an open folder for a transient partial overview", async () => {
  let onLifecycle: ((state: ConnectionLifecycleState) => void) | undefined;
  let reconnecting = false;
  let reconnectOverviewCalls = 0;
  let timeMs = 0;
  const folder = { id: "shared", label: "Shared", readOnly: false };
  const otherFolder = { id: "other", label: "Other", readOnly: false };
  const sessionRemoteFs = {
    listFolders: async () => [folder],
    requestFolderIndex: async () => undefined,
    setFocusedFolder: () => undefined,
    waitForFolderIndex: async () => true,
    readDir: async () => [{ name: "ready.txt", path: "ready.txt", type: "file" as const,
      size: 1, modifiedMs: 1 }],
    readFileFully: async () => new Uint8Array(),
    writeFileFully: async () => undefined,
    writeFileStream: async () => undefined,
  } as SyncpeerSessionHandle["remoteFs"];
  const overview = (folders: typeof folder[]) => ({
    folders,
    device: null,
    folderSyncStates: [{ folderId: "shared", remoteIndexId: "1", remoteMaxSequence: "1", indexReceived: true }],
    connectedVia: "redacted-test-path",
    transportKind: "direct-tcp" as const,
  });
  const store = createSyncpeerSessionStore({
    now: () => timeMs,
    sleep: async (ms) => { timeMs += ms; },
    transport: {
      connectAndSync: async () => sessionRemoteFs,
      connectAndGetOverview: async () => {
        if (!reconnecting) return overview([folder]);
        reconnectOverviewCalls += 1;
        return overview(reconnectOverviewCalls === 1 ? [otherFolder] : [folder]);
      },
      connectAndGetFolderVersions: async () =>
        [{ folderId: "shared", remoteIndexId: "1", remoteMaxSequence: "1", indexReceived: true }],
      subscribeLifecycle: listener => {
        onLifecycle = listener;
        return () => undefined;
      },
    },
  });
  const options = { host: "test.invalid", port: 22000, deviceName: "test" };

  await store.actions.connect(options);
  await store.actions.openFolder("shared", options);
  assert.equal(store.getState().directory.folderId, "shared");
  reconnecting = true;
  onLifecycle?.({ phase: "reconnecting", attempt: 1, nextRetryAtMs: null,
    closureReason: "configuration changed", upgradeStatus: "idle" });
  onLifecycle?.({ phase: "connected", attempt: 0, nextRetryAtMs: null,
    closureReason: null, upgradeStatus: "idle" });
  for (let index = 0; index < 30 && reconnectOverviewCalls < 2; index += 1) await Promise.resolve();

  assert.ok(reconnectOverviewCalls >= 2, "Reconnect refresh should retry a transiently missing selected folder.");
  assert.equal(store.getState().directory.folderId, "shared",
    "A transient partial overview must not kick the user back to the folder root.");
});


test("a connected lifecycle never reports connected without a runtime session", async () => {
  let timeMs = 0;
  let onLifecycle: ((state: ConnectionLifecycleState) => void) | undefined;
  const firstSync = deferred<SyncpeerSessionHandle["remoteFs"]>();
  let syncCalls = 0;
  let overviewCalls = 0;
  const store = createSyncpeerSessionStore({
    now: () => timeMs,
    sleep: async (ms) => { timeMs += ms; },
    transport: {
      connectAndSync: async () => {
        syncCalls += 1;
        return syncCalls === 1 ? firstSync.promise : remoteFs;
      },
      connectAndGetOverview: async () => {
        overviewCalls += 1;
        return {
          folders: [],
          device: null,
          folderSyncStates: [],
          connectedVia: "redacted-test-path",
          transportKind: "direct-tcp",
        };
      },
      connectAndGetFolderVersions: async () => [],
      subscribeLifecycle: (listener) => {
        onLifecycle = listener;
        return () => undefined;
      },
    },
  });
  const options = { host: "test.invalid", port: 22000, deviceName: "test" };

  const opening = store.actions.connect(options).catch(() => undefined);
  assert.equal(syncCalls, 1, "The initial runtime connection should be in flight.");
  onLifecycle?.({
    phase: "connected",
    attempt: 0,
    nextRetryAtMs: null,
    closureReason: null,
    upgradeStatus: "idle",
  });
  assert.notEqual(store.getState().phase, "connected",
    "A connected lifecycle without a runtime session must not report connected.");
  assert.equal(store.getState().phase, "connecting");
  assert.equal(store.getState().pending.connecting, true,
    "The lifecycle event must preserve the pending initial connection.");
  assert.equal(store.getState().remoteFs, null);
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
  assert.equal(syncCalls, 1,
    "A connected lifecycle during the initial connect must not start a duplicate recovery.");
  assert.equal(overviewCalls, 0,
    "The pending initial connection has not bound a runtime or requested its overview yet.");
  firstSync.resolve(remoteFs);
  await opening;
  assert.equal(syncCalls, 1);
  assert.ok(overviewCalls > 0,
    "The original connection requests its overview after binding the runtime session.");
  assert.equal(store.getState().remoteFs, remoteFs);
  assert.equal(store.getState().phase, "connected");
  assert.equal(store.getState().pending.connecting, false);
});

test("an aborted opening recovers when the transport authenticated before the rejection", async () => {
  let rejectOpening: ((error: Error) => void) | undefined;
  let onLifecycle: ((state: ConnectionLifecycleState) => void) | undefined;
  let attempts = 0;
  let elapsedMs = 0;
  const store = createSyncpeerSessionStore({
    now: () => elapsedMs,
    sleep: async ms => { elapsedMs += ms; },
    transport: {
      connectAndSync: () => {
        attempts += 1;
        return attempts === 1
          ? new Promise<SyncpeerSessionHandle["remoteFs"]>((_resolve, reject) => { rejectOpening = reject; })
          : Promise.resolve(remoteFs);
      },
      connectAndGetOverview: async () => ({
        folders: [], device: null, folderSyncStates: [],
        connectedVia: "redacted-test-path", transportKind: "direct-tcp",
      }),
      connectAndGetFolderVersions: async () => [],
      subscribeLifecycle: listener => { onLifecycle = listener; return () => undefined; },
    },
  });
  const opening = store.actions.connect({ host: "test.invalid", port: 22000, deviceName: "test" });
  assert.equal(attempts, 1);
  onLifecycle?.({ phase: "connected", attempt: 0, nextRetryAtMs: null,
    closureReason: null, upgradeStatus: "idle" });
  assert.equal(store.getState().phase, "connecting");
  rejectOpening?.(new Error("signal is aborted without reason"));
  await assert.rejects(opening, /aborted/);
  for (let index = 0; index < 50 && store.getState().phase !== "connected"; index += 1) {
    await Promise.resolve();
  }
  assert.equal(attempts, 2, "A failed initial promise must rebind the already-connected transport once.");
  assert.equal(store.getState().phase, "connected");
  assert.equal(store.getState().remoteFs, remoteFs);
});

test("a cancelled opening cannot resurrect an explicitly disconnected or unauthorized peer", async () => {
  for (const caseName of ["disconnect", "authorization"] as const) {
    let rejectOpening: ((error: Error) => void) | undefined;
    let onLifecycle: ((state: ConnectionLifecycleState) => void) | undefined;
    let attempts = 0;
    const store = createSyncpeerSessionStore({
      transport: {
        connectAndSync: () => {
          attempts += 1;
          return new Promise<SyncpeerSessionHandle["remoteFs"]>((_resolve, reject) => { rejectOpening = reject; });
        },
        connectAndGetOverview: async () => ({
          folders: [], device: null, folderSyncStates: [],
          connectedVia: "redacted-test-path", transportKind: "direct-tcp",
        }),
        connectAndGetFolderVersions: async () => [],
        subscribeLifecycle: listener => { onLifecycle = listener; return () => undefined; },
      },
    });
    const opening = store.actions.connect({ host: "test.invalid", port: 22000, deviceName: "test" });
    onLifecycle?.({ phase: "connected", attempt: 0, nextRetryAtMs: null,
      closureReason: null, upgradeStatus: "idle" });
    if (caseName === "disconnect") await store.actions.disconnect();
    rejectOpening?.(new Error(caseName === "disconnect"
      ? "Connection attempt was cancelled." : "Peer identity is not authorized."));
    await assert.rejects(opening);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    assert.equal(attempts, 1, "Cancelled or denied peers must never be redialed by recovery.");
    assert.notEqual(store.getState().phase, "connected");
  }
});

test("concurrent connects share one validated opening", async () => {
  const pending = deferred<ReturnType<typeof session>>();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      opens += 1;
      return pending.promise;
    },
    keyFor: (value) => value,
  });
  const first = lifecycle.connect("peer");
  const second = lifecycle.connect("peer");
  const opened = session();
  pending.resolve(opened);
  assert.equal(await first, opened);
  assert.equal(await second, opened);
  assert.equal(opens, 1);
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.disconnect();
});

test("changed connection options close the old session before opening", async () => {
  const first = session();
  const second = session();
  const events: string[] = [];
  const lifecycle = createConnectionLifecycle<string>({
    open: async (options) => {
      events.push(`open:${options}`);
      return options === "first" ? first : second;
    },
    keyFor: (value) => value,
  });
  const originalClose = first.close;
  first.close = async () => {
    events.push("close:first");
    await originalClose();
  };
  await lifecycle.connect("first");
  await lifecycle.connect("second");
  assert.deepEqual(events, ["open:first", "close:first", "open:second"]);
  await lifecycle.disconnect();
});

test("mutable session configuration key reopens the live session", async () => {
  const first = session();
  const second = session();
  const opened = [first, second];
  const events: string[] = [];
  let revision = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      events.push(`open:${revision}`);
      return opened.shift()!;
    },
    keyFor: (value) => `${value}:${revision}`,
  });
  const originalClose = first.close;
  first.close = async () => {
    events.push("close:first");
    await originalClose();
  };

  await lifecycle.connect("peer");
  revision += 1;
  assert.equal(await lifecycle.ensureSession(), second);
  assert.deepEqual(events, ["open:0", "close:first", "open:1"]);
  await lifecycle.disconnect();
});

test("a configuration refresh aborts a pending opening with the old key", async () => {
  let revision = 0;
  let openingSignal: AbortSignal | undefined;
  const refreshed = session();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async (_value, signal) => {
      opens += 1;
      if (opens > 1) return refreshed;
      openingSignal = signal;
      return new Promise((_, reject) => signal.addEventListener("abort",
        () => reject(new Error("stale opening cancelled")), { once: true }));
    },
    keyFor: value => `${value}:${revision}`,
  });
  const connecting = lifecycle.connect("peer").catch(error => error);
  try {
    await Promise.resolve();
    revision += 1;
    const refreshing = lifecycle.ensureSession("peer").catch(error => error);
    await Promise.resolve();

    assert.equal(openingSignal?.aborted, true,
      "A listener refresh must not wait for an opening that captured the old configuration.");
    assert.equal(await refreshing, refreshed);
    assert.equal(await connecting, refreshed);
    assert.equal(lifecycle.getSession(), refreshed);
    assert.equal(opens, 2);
  } finally {
    await lifecycle.disconnect();
  }
});

test("a superseded session refresh joins the latest configuration opening", async () => {
  let revision = 0;
  let rejectStaleOpening!: (error: Error) => void;
  const staleOpening = new Promise<ReturnType<typeof session>>((_, reject) => {
    rejectStaleOpening = reject;
  });
  const first = session();
  const refreshed = session();
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      opens += 1;
      if (opens === 1) return first;
      if (opens === 2) return staleOpening;
      return refreshed;
    },
    keyFor: (value) => `${value}:${revision}`,
  });

  await lifecycle.connect("peer");
  revision = 1;
  const staleRefresh = lifecycle.ensureSession("peer");
  revision = 2;
  const latestRefresh = lifecycle.ensureSession("peer");
  rejectStaleOpening(new Error("The listener was superseded."));

  assert.equal(await latestRefresh, refreshed);
  assert.equal(await staleRefresh, refreshed);
  assert.equal(lifecycle.getSession(), refreshed);
  await lifecycle.disconnect();
});

test("metadata recovery retries transport closure but not application errors", async () => {
  const closedSession = session();
  closedSession.finish({ kind: "transport", message: "connection closed" });
  let ensures = 0;
  let operations = 0;
  await assert.rejects(withMetadataSession(
    "peer",
    async () => { ensures += 1; return closedSession; },
    null,
    async () => {
      operations += 1;
      throw new Error("Unknown folder");
    },
  ), /Unknown folder/);
  assert.deepEqual({ ensures, operations }, { ensures: 1, operations: 1 });

  operations = 0;
  await assert.rejects(withMetadataSession(
    "peer",
    async () => closedSession,
    null,
    async () => {
      operations += 1;
      throw new Error("connection closed");
    },
  ), /connection closed/);
  assert.equal(operations, 3);
});

test("background transfer defers suspension until transfer ends", async () => {
  const active = session();
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => active,
    keyFor: (value) => value,
  });
  await lifecycle.connect("peer");
  lifecycle.setTransferActive(true);
  await lifecycle.setForeground(false);
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.setTransferActive(false);
  assert.equal(lifecycle.getState().phase, "suspended");
});

test("foreground and online transitions retry immediately", async () => {
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => { opens += 1; return session(); },
    keyFor: (value) => value,
  });
  await lifecycle.setOnline(false);
  await assert.rejects(lifecycle.connect("peer"), /suspended|offline/i);
  assert.equal(opens, 0);
  await lifecycle.setOnline(true);
  assert.equal(opens, 1);
  await lifecycle.setForeground(false);
  assert.equal(lifecycle.getState().phase, "suspended");
  await lifecycle.setForeground(true);
  assert.equal(opens, 2);
  await lifecycle.disconnect();
});

test("foreground return without a desired connection clears suspension", async () => {
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => { throw new Error("no connection was requested"); },
    keyFor: (value) => value,
  });
  await lifecycle.setForeground(false);
  assert.equal(lifecycle.getState().phase, "suspended");
  await lifecycle.setForeground(true);
  assert.equal(lifecycle.getState().phase, "idle");
});

test("upgrade probes swap only after replacement readiness and then close the old path", async () => {
  const relay = { ...session(), transportKind: "relay" as const, connectionScope: "wan" as const };
  const direct = { ...session(), transportKind: "direct-tcp" as const, connectionScope: "lan" as const };
  const replacement = deferred<typeof direct>();
  const sleeps: Array<{ ms: number; resolve: () => void }> = [];
  const events: string[] = [];
  relay.close = async () => { events.push("close:relay"); relay.finish({ kind: "manual", message: "upgraded" }); };
  let opens = 0;
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => {
      opens += 1;
      return opens === 1 ? relay : replacement.promise;
    },
    keyFor: (value) => value,
    sleep: (ms) => new Promise<void>((resolve) => sleeps.push({ ms, resolve })),
  });
  await lifecycle.connect("peer");
  assert.equal(sleeps[0]?.ms, 60_000);
  sleeps.shift()?.resolve();
  await Promise.resolve();
  assert.equal(lifecycle.getSession(), relay);
  replacement.resolve(direct);
  for (let index = 0; index < 10 && lifecycle.getSession() !== direct; index += 1) await Promise.resolve();
  assert.equal(lifecycle.getSession(), direct);
  assert.deepEqual(events, ["close:relay"]);
  await lifecycle.disconnect();
});

test("failure streak survives flaps and resets after a stable session", async () => {
  let now = 0;
  const first = session();
  const second = session();
  const third = session();
  const opened = [first, second, third, session()];
  const sleeps: Array<{ ms: number; resolve: () => void }> = [];
  const lifecycle = createConnectionLifecycle<string>({
    open: async () => opened.shift()!,
    keyFor: (value) => value,
    now: () => now,
    random: () => 0.5,
    sleep: (ms) => new Promise<void>((resolve) => sleeps.push({ ms, resolve })),
  });
  await lifecycle.connect("peer");
  now = 10_000;
  first.finish({ kind: "transport", message: "flap one" });
  await Promise.resolve();
  const firstRetry = sleeps.shift();
  assert.equal(firstRetry?.ms, 1000);
  firstRetry?.resolve();
  await Promise.resolve();
  await Promise.resolve();
  now = 20_000;
  second.finish({ kind: "transport", message: "flap two" });
  await Promise.resolve();
  const secondRetry = sleeps.shift();
  assert.equal(secondRetry?.ms, 2000);
  secondRetry?.resolve();
  await Promise.resolve();
  await Promise.resolve();
  now = 51_000;
  third.finish({ kind: "transport", message: "stable closure" });
  await Promise.resolve();
  assert.equal(sleeps.shift()?.ms, 1000);
  await lifecycle.disconnect();
});

test("download checkpoints keep sinks open and skip completed ranges", async () => {
  const writes: number[] = [];
  let aborts = 0;
  const checkpointed = createCheckpointedDownloadSink({
    begin: () => undefined,
    write: (offset) => { writes.push(offset); },
    commit: () => undefined,
    abort: () => { aborts += 1; },
  });
  const metadata = {
    folderId: "folder",
    path: "file",
    sizeBytes: 8,
    encrypted: false,
    contentId: "blocks:first",
  };
  await checkpointed.sink.begin(metadata);
  await checkpointed.sink.write(0, new Uint8Array(4));
  assert.equal(checkpointed.sink.hasRange?.(0, 4), true);
  await checkpointed.sink.begin(metadata);
  await checkpointed.sink.write(0, new Uint8Array(4));
  await checkpointed.sink.write(4, new Uint8Array(4));
  assert.deepEqual(writes, [0, 4]);
  await assert.rejects(
    checkpointed.sink.begin({ ...metadata, sizeBytes: 9 }),
    RemoteMetadataChangedError,
  );
  assert.equal(aborts, 1);
});

test("download checkpoints reject same-size remote content changes", async () => {
  let aborts = 0;
  const checkpointed = createCheckpointedDownloadSink({
    begin: () => undefined,
    write: () => undefined,
    commit: () => undefined,
    abort: () => { aborts += 1; },
  });
  const metadata = {
    folderId: "folder",
    path: "file",
    sizeBytes: 8,
    encrypted: false,
    contentId: "blocks:first",
  };
  await checkpointed.sink.begin(metadata);
  await checkpointed.sink.write(0, new Uint8Array(4));
  await assert.rejects(
    checkpointed.sink.begin({ ...metadata, contentId: "blocks:second" }),
    RemoteMetadataChangedError,
  );
  assert.equal(aborts, 1);
});

test("terminal download failures abort the retained sink exactly once", async () => {
  const active = {
    ...session(),
    remoteFs: {
      readFileToSink: async () => { throw new Error("Unknown folder"); },
    } as SyncpeerSessionHandle["remoteFs"],
  };
  let aborts = 0;
  const recovering = createRecoveringRemoteFs({
    getOptions: () => ({ host: "test.invalid", port: 22000, deviceName: "test" }),
    ensureSession: async () => active,
    getFocusedFolderId: () => null,
    setFocusedFolderId: () => undefined,
    getActiveSession: () => active,
  });
  await assert.rejects(recovering.readFileToSink!(
    "folder",
    "file",
    {
      begin: () => undefined,
      write: () => undefined,
      commit: () => undefined,
      abort: () => { aborts += 1; },
    },
    undefined,
    undefined,
  ), /Unknown folder/);
  assert.equal(aborts, 1);
});

test("download recovery resumes missing ranges without duplicating sink writes", async () => {
  const metadata = {
    folderId: "folder",
    path: "file",
    sizeBytes: 8,
    encrypted: false,
    contentId: "blocks:stable",
  };
  const first = session({
    readFileToSink: async (_folderId, _path, sink) => {
      await sink.begin(metadata);
      await sink.write(0, new Uint8Array(4));
      first.finish({ kind: "transport", message: "connection closed" });
      throw new Error("connection closed");
    },
  } as SyncpeerSessionHandle["remoteFs"]);
  const second = session({
    readFileToSink: async (_folderId, _path, sink) => {
      await sink.begin(metadata);
      await sink.write(0, new Uint8Array(4));
      await sink.write(4, new Uint8Array(4));
      await sink.commit();
    },
  } as SyncpeerSessionHandle["remoteFs"]);
  const sessions = [first, second];
  const writes: number[] = [];
  let aborts = 0;
  const recovering = createRecoveringRemoteFs({
    getOptions: () => ({ host: "test.invalid", port: 22000, deviceName: "test" }),
    ensureSession: async () => sessions.shift()!,
    getFocusedFolderId: () => null,
    setFocusedFolderId: () => undefined,
    getActiveSession: () => sessions[0] ?? null,
  });

  await recovering.readFileToSink!("folder", "file", {
    begin: () => undefined,
    write: (offset) => { writes.push(offset); },
    commit: () => undefined,
    abort: () => { aborts += 1; },
  });
  assert.deepEqual(writes, [0, 4]);
  assert.equal(aborts, 0);
});

test("exhausted transport retries suspend resumable downloads instead of aborting", async () => {
  let suspends = 0;
  const recovering = createRecoveringRemoteFs({
    getOptions: () => ({ host: "test.invalid", port: 22000, deviceName: "test" }),
    ensureSession: async () => { throw new Error("connection closed"); },
    getFocusedFolderId: () => null,
    setFocusedFolderId: () => {},
    getActiveSession: () => null,
  });
  await assert.rejects(recovering.readFileToSink!("folder", "file", {
    begin: () => {}, write: () => {}, commit: () => {},
    abort: () => assert.fail("interrupted download was discarded"),
    suspend: async () => { suspends += 1; },
  }), DownloadInterruptedError);
  assert.equal(suspends, 1);
});

test("ambiguous uploads are verified by hashes and never replayed", async () => {
  const run = async (matches: boolean) => {
    let publications = 0;
    const first = session({
      writeFileFully: async () => {
        publications += 1;
        first.finish({ kind: "transport", message: "connection closed" });
        throw new Error("connection closed");
      },
    } as SyncpeerSessionHandle["remoteFs"]);
    const replacement = session({
      setFocusedFolder: () => undefined,
      requestFolderIndex: async () => undefined,
      matchesFileContent: async () => matches,
    } as SyncpeerSessionHandle["remoteFs"]);
    const sessions = [first, replacement];
    const recovering = createRecoveringRemoteFs({
      getOptions: () => ({ host: "test.invalid", port: 22000, deviceName: "test" }),
      ensureSession: async () => sessions.shift()!,
      getFocusedFolderId: () => null,
      setFocusedFolderId: () => undefined,
      getActiveSession: () => sessions[0] ?? null,
    });
    const upload = recovering.writeFileFully(
      "folder",
      "file",
      new Uint8Array([1, 2, 3]),
    );
    if (matches) await upload;
    else await assert.rejects(upload, UploadOutcomeUnknownError);
    assert.equal(publications, 1);
  };

  await run(true);
  await run(false);
});

test("ambiguous deletions are not replayed after a transport closure", async () => {
  let publications = 0;
  const first = session({
    deleteFile: async () => {
      publications += 1;
      first.finish({ kind: "transport", message: "connection closed" });
      throw new Error("connection closed");
    },
  } as SyncpeerSessionHandle["remoteFs"]);
  let ensured = 0;
  const recovering = createRecoveringRemoteFs({
    getOptions: () => ({ host: "test.invalid", port: 22000, deviceName: "test" }),
    ensureSession: async () => {
      ensured += 1;
      return first;
    },
    getFocusedFolderId: () => null,
    setFocusedFolderId: () => undefined,
    getActiveSession: () => first,
  });
  await assert.rejects(recovering.deleteFile!("folder", "file"), /connection closed/);
  assert.equal(publications, 1);
  assert.equal(ensured, 1);
});

test("remote file block offsets normalize protobuf long values", async () => {
  const longOffset = {
    valueOf: () => 131072,
    toString: () => "131072",
  };
  const folders = new Map([["folder", {
    id: "folder",
    label: "Folder",
    readOnly: true,
    advertisedDevices: [],
    encrypted: false,
    needsPassword: false,
    indexReceived: true,
    files: new Map([["blob.bin", {
      indexFile: {
        name: "blob.bin",
        size: 262144,
        blocks: [{ offset: longOffset, size: 131072, hash: new Uint8Array() }],
      },
    }]]),
  }]]);
  const fs = new RemoteFs(
    folders as never,
    async () => new Uint8Array(),
    async () => undefined,
    () => undefined,
  );

  const [entry] = await fs.readDir("folder", "");
  assert.equal(entry.blocks?.[0]?.offset, 131072);
  assert.equal(typeof entry.blocks?.[0]?.offset, "number");
});

test("generated diagnostics redact peer and filesystem metadata", () => {
  assert.deepEqual(sanitizeDiagnosticArtifact({
    host: "192.0.2.1",
    deviceId: "DEVICE",
    server_device_id: "REMOTE-DEVICE",
    output: "candidate\ttcp://192.0.2.1:22000",
    nested: { path: "/private/file", count: 2 },
  }), {
    host: "[redacted]",
    deviceId: "[redacted]",
    server_device_id: "[redacted]",
    output: "[redacted]",
    nested: { path: "[redacted]", count: 2 },
  });
});

test("generated diagnostics redact prefixed identifiers, hosts and folder secrets", () => {
  assert.deepEqual(sanitizeDiagnosticArtifact({
    remoteDeviceId: "REMOTE-DEVICE",
    localDeviceId: "LOCAL-DEVICE",
    connectedHost: "192.0.2.2",
    deviceName: "personal-phone",
    relayAddress: "192.0.2.3",
    folderPasswords: { camera: "synthetic-folder-password" },
    connectionPasswords: { camera: "synthetic-folder-password" },
    signedCredential: "synthetic-credential",
    passwordToken: "synthetic-password-token",
    needsPassword: true,
    hasFolderPassword: false,
    folderPasswordCount: 1,
    passwordError: null,
    tokenValid: true,
  }), {
    remoteDeviceId: "[redacted]",
    localDeviceId: "[redacted]",
    connectedHost: "[redacted]",
    deviceName: "[redacted]",
    relayAddress: "[redacted]",
    folderPasswords: "[redacted]",
    connectionPasswords: "[redacted]",
    signedCredential: "[redacted]",
    passwordToken: "[redacted]",
    needsPassword: true,
    hasFolderPassword: false,
    folderPasswordCount: 1,
    passwordError: null,
    tokenValid: true,
  });
});

test("free-text service messages stay readable but redacted", () => {
  assert.deepEqual(sanitizeDiagnosticArtifact({
    errorMessage: `device ${"A".repeat(56)} was not approved`,
    peerMessage: "tcp://192.0.2.10:22000 closed",
    message: "saved to /home/synthetic/file.txt",
  }), {
    errorMessage: "device [redacted] was not approved",
    peerMessage: "[redacted] closed",
    message: "saved to [path]",
  });
});

test("diagnostic text redacts candidate addresses, paths and long identifiers", () => {
  assert.equal(
    sanitizeDiagnosticText(`tcp://192.0.2.10:22000 closed; relay://192.0.2.11:22067/?id=${'A'.repeat(56)} timed out; ` +
      "quic://[fda4:0:0:0:1]:22000 refused; saved to /home/synthetic/file.txt; " +
      "device 55KM6B52CSRRQAU2L3GEFJBAE6MLYK4BH25GIQW3ULKGAZYHKTGA"),
    "[redacted] closed; [redacted] timed out; [redacted] refused; saved to [path]; device [redacted]",
  );
});

test("a stale opening is closed instead of resolving a newer generation", async () => {
  const first = deferred<ReturnType<typeof session>>();
  let opened = 0;
  const lifecycle = createConnectionLifecycle<string>({
    keyFor: peer => peer,
    open: async () => { opened += 1; return opened === 1 ? await first.promise : session(); },
  });
  const stale = session();
  const connecting = lifecycle.connect("synthetic-peer");
  await new Promise(resolve => setTimeout(resolve, 0));
  // The user cancels and reconnects before the first handshake completes.
  await lifecycle.disconnect();
  const current = await lifecycle.connect("synthetic-peer");
  first.resolve(stale);
  // The cancelled attempt may resolve with the live same-key session, but its
  // own socket must never be adopted.
  const settled = await connecting.then(value => value, () => undefined);
  assert.ok(settled === undefined || settled === current);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stale.isClosed(), true, "a late stale socket is closed, never adopted");
  assert.equal(lifecycle.getSession(), current);
  assert.equal(current.isClosed(), false);
  assert.equal(lifecycle.getState().phase, "connected");
  await lifecycle.disconnect();
});

test("one successful connect emits exactly one connecting and connected transition", async () => {
  const lifecycle = createConnectionLifecycle<string>({
    keyFor: peer => peer,
    open: async () => session(),
  });
  const phases: string[] = [];
  lifecycle.subscribe(state => phases.push(state.phase));
  await lifecycle.connect("synthetic-peer");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(phases.filter(phase => phase === "connecting").length, 1);
  assert.equal(phases.filter(phase => phase === "connected").length, 1,
    "duplicate connection transitions are suppressed");
  await lifecycle.disconnect();
  assert.equal(phases.filter(phase => phase === "idle" || phase === "closed").at(-1), "idle");
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { normalizeDeviceId } from "../packages/core/src/ui/helpers.ts";

import { create, emulatorArguments, profile } from "./android-emulator.mjs";
import {
  adb,
  listDeviceSerials,
  listDeviceTransports,
  run,
  stopEmulator,
  uninstallIfPresent,
  waitForBoot,
} from "./test-android.mjs";
import { createLanFixture, freePort, generateSyncthingIdentity } from "./lan-test/syncthing.ts";
import { videoFixtureBytes, videoFixtureName } from "./lan-test/video-fixture.mjs";
import { checkKeepassCli, createKeepassFixture, getKeepassApk, keepassFilename, keepassPackage } from "./lan-test/keepass-fixture.mjs";

const appPackage = "dev.syncpeer.app";
const editorPackage = "dev.syncpeer.synthetic.editor";
const appApk = "packages/tauri-shell/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk";
const editorApk = "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/build/outputs/apk/debug/syncpeer-document-editor-debug.apk";
// Playback needs an image with working H.264 codecs; retain API29 for other gates.
const peerApiLevel = Number(process.env.SYNCPEER_ANDROID_PEER_API ||
  (process.env.SYNCPEER_ANDROID_PEER_PLAYBACK_ONLY === "1" || process.env.SYNCPEER_ANDROID_PEER_KEEPASS_ONLY === "1" ||
    process.env.SYNCPEER_ANDROID_PEER_KEEPASS_INTERRUPT_ONLY === "1" ? 36 : 29));
type RunningEmulator = { child: ChildProcess | null; serial: string };

const peerProfile = peerApiLevel === 26 ? "minimum" : peerApiLevel === 36 ? "modern" : "compat";
const requestedDiscoveryMode = process.env.SYNCPEER_ANDROID_PEER_DISCOVERY_MODE;
const discoveryMode = requestedDiscoveryMode === "automatic" || requestedDiscoveryMode === "global"
  ? requestedDiscoveryMode : "direct";

/** Pinned, disposable Syncthing discovery endpoint. No public discovery or real credentials. */
const startSyntheticDiscovery = async (
  root: string,
  remoteId: string,
  peerPort: number,
  additionalPeers: ReadonlyArray<{ remoteId: string; peerPort: number }> = [],
) => {
  const identity = generateSyncthingIdentity(path.join(root, "discovery"));
  const addresses = new Map(
    [{ remoteId, peerPort }, ...additionalPeers].map(peer =>
      [normalizeDeviceId(peer.remoteId), peer.peerPort]),
  );
  const lookupsByDevice = new Map<string, number>();
  let lookups = 0;
  let handshakes = 0;
  const server = createServer({
    cert: fs.readFileSync(identity.certPath, "utf8"),
    key: fs.readFileSync(identity.keyPath, "utf8"),
    requestCert: true,
    rejectUnauthorized: false,
  }, (request, response) => {
    if (request.method === "POST") {
      response.writeHead((request.socket as TLSSocket).getPeerCertificate()?.raw ? 204 : 403).end();
      return;
    }
    const device = normalizeDeviceId(new URL(request.url ?? "/", "https://localhost")
      .searchParams.get("device") ?? "");
    const port = addresses.get(device);
    if (request.method !== "GET" || !port) {
      console.warn("Synthetic discovery unexpected query", {
        method: request.method, device, expectedDevices: [...addresses.keys()],
      });
      response.writeHead(404).end();
      return;
    }
    lookups += 1;
    lookupsByDevice.set(device, (lookupsByDevice.get(device) ?? 0) + 1);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ addresses: [`tcp://127.0.0.1:${port}`] }));
  });
  server.on("secureConnection", () => { handshakes += 1; });
  server.on("tlsClientError", error => console.warn(`Synthetic discovery TLS rejected: ${error.message}`));
  await new Promise<void>((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Synthetic discovery failed to bind.");
  return {
    port: address.port,
    // Use the per-emulator ADB reverse listener with a DNS hostname, so the
    // HTTP client also exercises the TLS SNI path rather than an IP literal.
    url: `https://localhost:${address.port}/v2/?id=${identity.deviceId}`,
    lookupCount: () => lookups,
    lookupCountFor: (deviceId: string) => lookupsByDevice.get(normalizeDeviceId(deviceId)) ?? 0,
    handshakeCount: () => handshakes,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
};

const startEmulator = async (): Promise<RunningEmulator> => {
  // An existing, isolated emulator may use a different ADB server or transport.
  // Validate it before touching only its disposable test packages.
  const serial = process.env.SYNCPEER_ANDROID_EXISTING_SERIAL?.trim();
  if (serial) {
    if (!listDeviceSerials().includes(serial)) throw new Error("Configured Android emulator is not online.");
    const isEmulator = adb(["-s", serial, "shell", "getprop", "ro.kernel.qemu"]).trim() === "1";
    if (!isEmulator) throw new Error("Destructive Android E2E requires a disposable emulator, never a physical device.");
    const sdk = Number(adb(["-s", serial, "shell", "getprop", "ro.build.version.sdk"]).trim());
    const booted = adb(["-s", serial, "shell", "getprop", "sys.boot_completed"]).trim();
    if (sdk !== peerApiLevel || booted !== "1")
      throw new Error("Configured Android emulator has the wrong API level or is not booted.");
    process.env.ANDROID_SERIAL = serial;
    return { child: null, serial };
  }
  const selected = profile(peerProfile);
  create(selected);
  const knownSerials = listDeviceTransports();
  const child = spawn("emulator", emulatorArguments(selected, ["-no-window", "-no-snapshot"]), {
    stdio: "ignore",
  });
  try {
    const serial = await waitForBoot(child, selected.avdName, knownSerials);
    process.env.ANDROID_SERIAL = serial;
    if (peerApiLevel < 29) {
      // The API 26/29 google_apis images allow adb root. Wi-Fi cannot be
      // disabled as the shell user on API 26, and the session-policy test needs
      // a real loss of the active default network.
      try {
        adb(["root"]);
        await new Promise(resolve => setTimeout(resolve, 2_000));
        adb(["wait-for-device"], { timeout: 30_000 });
      } catch {
        // The policy phase reports the exact unsupported transition.
      }
    }
    return { child, serial };
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
};

const killEmulatorAbruptly = async (emulator: RunningEmulator): Promise<void> => {
  if (!emulator.child) throw new Error("Cannot force-stop an externally managed Android emulator.");
  const child = emulator.child;
  child.kill("SIGKILL");
  const deadline = Date.now() + 30_000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (child.exitCode === null && child.signalCode === null) {
    throw new Error("Android emulator did not terminate after SIGKILL.");
  }
  const deviceDeadline = Date.now() + 30_000;
  while (Date.now() < deviceDeadline) {
    if (!listDeviceSerials().includes(emulator.serial)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Abruptly terminated emulator remained visible to adb.");
};

/** Do not block the parent event loop: it owns the synthetic HTTPS discovery
 * server that the Android subprocess must contact during acceptance tests. */
const runPhase = async (phase: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath,
      ["scripts/test-android-e2e.mjs", "--expect-sdk", String(peerApiLevel), phase],
      { env, stdio: "inherit", signal });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Android E2E ${phase} failed with ${code === null ? `signal ${signal}` : `exit ${code}`}.`));
    });
  });
};

const waitForHostIndex = async (guiUrl: string, apiKey: string, folderId: string, minimumBytes: number) => {
  const url = `${guiUrl}/rest/db/status?folder=${encodeURIComponent(folderId)}`;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const response = await fetch(url, { headers: { "X-API-Key": apiKey } });
    if (!response.ok) throw new Error(`Host Syncthing status failed: ${response.status}.`);
    const database = await response.json() as { localBytes?: number };
    if (Number(database.localBytes ?? 0) >= minimumBytes) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Host Syncthing did not index the large transfer fixture.");
};

const peerOutBytes = async (guiUrl: string, apiKey: string): Promise<number> => {
  const response = await fetch(`${guiUrl}/rest/system/connections`, {
    headers: { "X-API-Key": apiKey },
  });
  if (!response.ok) throw new Error(`Host Syncthing connections failed: ${response.status}.`);
  const result = await response.json() as {
    connections?: Record<string, { outBytesTotal?: number }>;
  };
  const connections = Object.values(result.connections ?? {});
  if (connections.length !== 1) {
    throw new Error(`Expected one synthetic Syncthing peer, found ${connections.length}.`);
  }
  return Number(connections[0].outBytesTotal ?? 0);
};

const waitForPeerTransfer = async (
  guiUrl: string,
  apiKey: string,
  startingBytes: number,
): Promise<void> => {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await peerOutBytes(guiUrl, apiKey) - startingBytes >= 512 * 1024) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Android headless replica did not begin the large-file transfer.");
};

const setPeerPaused = async (guiUrl: string, apiKey: string, paused: boolean): Promise<void> => {
  const state = await fetch(`${guiUrl}/rest/system/connections`, {
    headers: { "X-API-Key": apiKey },
  });
  if (!state.ok) throw new Error(`Host Syncthing connections failed: ${state.status}.`);
  const result = await state.json() as { connections?: Record<string, unknown> };
  const deviceIds = Object.keys(result.connections ?? {});
  if (deviceIds.length !== 1) {
    throw new Error(`Expected one synthetic Syncthing connection, found ${deviceIds.length}.`);
  }
  const operation = paused ? "pause" : "resume";
  const response = await fetch(
    `${guiUrl}/rest/system/${operation}?device=${encodeURIComponent(deviceIds[0])}`,
    { method: "POST", headers: { "X-API-Key": apiKey } },
  );
  if (!response.ok) throw new Error(`Host Syncthing peer ${operation} failed: ${response.status}.`);
};

/** Serialise real-peer emulator acceptance across independent invocations.
 * Android 36 E2E is particularly sensitive to competing emulator boots and
 * shared adb state. Recover a lock left by a killed test process. */
const acquirePeerE2ELock = async (): Promise<() => void> => {
  // Nix shells often assign a distinct TMPDIR to each invocation, so a lock
  // inside os.tmpdir() would NOT protect separate E2E emulator processes.
  // The user's home directory remains stable across those shells.
  const lockPath = path.join(os.homedir(), ".syncpeer-android-peer-e2e.lock");
  const deadline = Date.now() + 10 * 60_000;
  let announcedWait = false;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (fs.readFileSync(lockPath, "utf8").trim() === String(process.pid)) fs.unlinkSync(lockPath);
        } catch { /* The lock can already be gone after a forced process kill. */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let ownerPid = 0;
    try { ownerPid = Number(fs.readFileSync(lockPath, "utf8").trim()); }
    catch { /* Previous owner may be exiting. */ }
    if (Number.isSafeInteger(ownerPid) && ownerPid > 1) {
      try { process.kill(ownerPid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          try { fs.unlinkSync(lockPath); } catch { /* Another contender recovered it. */ }
          continue;
        }
      }
    }
    if (!announcedWait) {
      console.log("Waiting for another real-peer Android E2E test to release the emulator lock.");
      announcedWait = true;
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  throw new Error("Timed out waiting for the shared Android real-peer E2E emulator lock.");
};

const main = async (): Promise<void> => {
  const releasePeerLock = await acquirePeerE2ELock();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-android-peer-"));
  const previousSerial = process.env.ANDROID_SERIAL;
  let emulator: RunningEmulator | null = null;
  let fixture: Awaited<ReturnType<typeof createLanFixture>> | null = null;
  let secondFixture: Awaited<ReturnType<typeof createLanFixture>> | null = null;
  let forwardedPort: number | null = null;
  let discovery: Awaited<ReturnType<typeof startSyntheticDiscovery>> | null = null;
  const approvalOnly = process.env.SYNCPEER_ANDROID_PEER_APPROVAL_ONLY === "1";
  const switchApproval = process.env.SYNCPEER_ANDROID_PEER_SWITCH_APPROVAL === "1";
  const playbackOnly = process.env.SYNCPEER_ANDROID_PEER_PLAYBACK_ONLY === "1";
  const keepassOnly = process.env.SYNCPEER_ANDROID_PEER_KEEPASS_ONLY === "1";
  const keepassInterruptOnly = process.env.SYNCPEER_ANDROID_PEER_KEEPASS_INTERRUPT_ONLY === "1";
  const keepassTreeOnly = process.env.SYNCPEER_ANDROID_PEER_KEEPASS_TREE_ONLY === "1";
  const conversionOnly = process.env.SYNCPEER_ANDROID_PEER_CONVERSION_ONLY === "1";
  const passwordStabilityOnly = process.env.SYNCPEER_ANDROID_PEER_PASSWORD_STABILITY_ONLY === "1";
  const connectionOnly = ["CONNECTION_ONLY", "STARTUP_ONLY", "LATENCY_ONLY"]
    .some(flag => process.env["SYNCPEER_ANDROID_PEER_" + flag] === "1");
  const unlockOnly = process.env.SYNCPEER_ANDROID_PEER_UNLOCK_ONLY === "1";
  const requiresEditor = keepassOnly || keepassInterruptOnly || keepassTreeOnly || playbackOnly || unlockOnly ||
    !(approvalOnly || switchApproval || conversionOnly || connectionOnly || passwordStabilityOnly);
  // Host-initiated connections could make acceptance pass without Android
  // dispatching the outbound pairing request.
  const outboundOnly = approvalOnly || switchApproval || discoveryMode !== "direct" ||
    process.env.SYNCPEER_ANDROID_PEER_OUTBOUND_ONLY === "1";
  try {
    const keepassApk = keepassOnly || keepassTreeOnly ? await getKeepassApk(root) : null;
    if (keepassOnly || keepassInterruptOnly || keepassTreeOnly) console.log("Independent KDBX validator:", checkKeepassCli());
    emulator = await startEmulator();
    uninstallIfPresent(editorPackage);
    uninstallIfPresent("dev.syncpeer.plugin.android.test");
    uninstallIfPresent(appPackage);
    // A native debug fixture contains unstripped Rust symbols and may require
    // several minutes to push and install under a software emulator. Keep the
    // operation bounded without mistaking slow ADB for a product failure.
    const install = (apk: string) => run("adb", ["-s", emulator!.serial, "install",
      "--no-streaming", "-r", apk], { timeout: 360_000 });
    install(appApk);
    if (requiresEditor) install(editorApk);
    if (keepassApk) {
      if (!adb(["shell", "getprop", "ro.product.cpu.abilist"]).includes("x86_64")) {
        throw new Error("Pinned KeePass2Android APK requires an x86_64 disposable emulator.");
      }
      uninstallIfPresent(keepassPackage);
      install(keepassApk);
    }
    if (playbackOnly) {
      const reference = adb(["shell", "content", "call", "--uri", `content://${editorPackage}.commands`,
        "--method", "probeVideoDecoder", "--extra", `fixture:s:${videoFixtureBytes.toString("base64")}`]);
      if (!/result=3:\d+/.test(reference)) {
        throw new Error(`Android API ${peerApiLevel} cannot decode the local H.264 reference; check emulator video codecs or select another API image.`);
      }
      console.log("Android local reference video decoder passed: " + reference.trim());
    }

    const deviceIdPath = path.join(root, "android-device-id");
    run(process.execPath, [
      "scripts/test-android-e2e.mjs", "--expect-sdk", String(peerApiLevel), "--write-device-id", deviceIdPath,
    ]);
    const deviceId = fs.readFileSync(deviceIdPath, "utf8").trim();
    const runtimeProbePath = path.join(root, "document-runtime-capability");
    run(process.execPath, [
      "scripts/test-android-e2e.mjs", "--expect-sdk", String(peerApiLevel),
      "--probe-document-runtime", runtimeProbePath,
    ]);
    if (fs.readFileSync(runtimeProbePath, "utf8").trim() !== "supported") {
      throw new Error("Android document runtime is unavailable; real-peer acceptance cannot be skipped.");
    }
    if (!outboundOnly) {
      forwardedPort = await freePort();
      run("adb", ["forward", `tcp:${forwardedPort}`, "tcp:22000"]);
    }
    fixture = await createLanFixture({
      root: path.join(root, "host"),
      serverHost: "10.0.2.2",
      untrustedDeviceId: approvalOnly || switchApproval ? undefined : deviceId,
      untrustedDeviceAddress: outboundOnly ? "tcp://127.0.0.1:9" : `tcp://127.0.0.1:${forwardedPort}`,
      mode: "direct",
      publicNetwork: false,
      encryptedFolderType: "sendreceive",
      includeBlob: false,
      prepareEncryptedShare: keepassOnly || keepassInterruptOnly || keepassTreeOnly
        ? directory => createKeepassFixture(path.join(directory, keepassFilename))
        : undefined,
    });
    run("adb", ["reverse", `tcp:${fixture.fixture.directPort}`, `tcp:${fixture.fixture.directPort}`]);
    if (switchApproval) {
      secondFixture = await createLanFixture({
        root: path.join(root, "second-host"),
        serverHost: "10.0.2.2",
        mode: "direct",
        publicNetwork: false,
        encryptedFolderType: "sendreceive",
        includeBlob: false,
      });
      run("adb", ["reverse",
        `tcp:${secondFixture.fixture.directPort}`, `tcp:${secondFixture.fixture.directPort}`]);
    }
    if (discoveryMode !== "direct") {
      discovery = await startSyntheticDiscovery(root, fixture.fixture.remoteDeviceId,
        fixture.fixture.directPort, secondFixture
          ? [{ remoteId: secondFixture.fixture.remoteDeviceId, peerPort: secondFixture.fixture.directPort }]
          : []);
      run("adb", ["reverse", `tcp:${discovery.port}`, `tcp:${discovery.port}`]);
    }
    // The ordinary Android transfer suite covers 128 MiB. This fixture stays
    // smaller so it can prove multi-block journal recovery plus a full
    // DocumentsProvider hash within emulator time limits. The speed harness
    // sets SYNCPEER_E2E_LARGE_FILE_SIZE to request a larger device workload.
    const requestedLargeFileSize = Number(process.env.SYNCPEER_E2E_LARGE_FILE_SIZE);
    const largeFileSize = Number.isSafeInteger(requestedLargeFileSize) && requestedLargeFileSize > 0
      ? requestedLargeFileSize
      : (playbackOnly ? 16 : 4) * 1024 * 1024;
    const env = {
      ...process.env,
      SYNCPEER_DEV_SERVER_DEVICE_ID: fixture.fixture.remoteDeviceId,
      SYNCPEER_ANDROID_DISCOVERY_MODE: discoveryMode,
      ...(discovery ? { SYNCPEER_LAN_DISCOVERY_SERVER: discovery.url } : {}),
      SYNCPEER_ANDROID_DIRECT_HOST: "127.0.0.1",
      SYNCPEER_ANDROID_DIRECT_PORT: String(fixture.fixture.directPort),
      SYNCPEER_E2E_FOLDER_ID: fixture.fixture.encryptedFolderId,
      SYNCPEER_E2E_FOLDER_TITLE: fixture.fixture.encryptedFolderId,
      SYNCPEER_E2E_FOLDER_PASSWORD: fixture.fixture.encryptedPassword,
      SYNCPEER_E2E_FILE_NAME: fixture.fixture.encryptedExpected.path,
      SYNCPEER_E2E_LARGE_FILE_SIZE: String(largeFileSize),
      SYNCPEER_PEER_HOST_FOLDER: fixture.encryptedSharePath,
      SYNCPEER_PEER_GUI_URL: fixture.syncGuiUrl,
      SYNCPEER_PEER_API_KEY: fixture.apiKey,
    };
    if (conversionOnly) {
      await runPhase("--peer-conversion", env);
      console.log("Android existing-directory conversion and two-way peer sync passed.");
      return;
    }
    if (keepassOnly || keepassInterruptOnly || keepassTreeOnly) {
      // The fixture is present before the Syncthing process starts, so the
      // first index scan includes it without racing folder initialization.
      await waitForHostIndex(fixture.syncGuiUrl, fixture.apiKey, fixture.fixture.encryptedFolderId,
        fs.statSync(path.join(fixture.encryptedSharePath, keepassFilename)).size);
      const keepassPhase = keepassTreeOnly ? "--peer-keepass-tree"
        : keepassInterruptOnly ? "--peer-keepass-interrupt" : "--peer-keepass";
      await runPhase(keepassPhase, { ...env, SYNCPEER_KEEPASS_DEVICE_ID: deviceId });
      console.log(keepassTreeOnly ? "KeePass tree-grant acceptance passed."
        : keepassInterruptOnly ? "Android interrupted KDBX SAF write acceptance passed."
        : "KeePass2Android real-peer acceptance passed.");
      return;
    }
    if (passwordStabilityOnly) {
      await runPhase("--peer-password-stability", env);
      console.log("Android real-peer wrong-password and connected-memory soak acceptance passed.");
      return;
    }
    if (switchApproval) {
      if (!secondFixture || !discovery) {
        throw new Error("Two-peer approval requires two fixtures and pinned automatic discovery.");
      }
      const secondId = secondFixture.fixture.remoteDeviceId;
      const continuePath = path.join(root, "first-peer-observed");
      const controller = new AbortController();
      let phaseError: unknown;
      let phaseCompleted = false;
      const phase = runPhase("--peer-switch-approval", {
        ...env,
        SYNCPEER_PEER_SECOND_DEVICE_ID: secondId,
        SYNCPEER_PEER_SWITCH_CONTINUE_PATH: continuePath,
      }, controller.signal).catch(error => { phaseError = error; })
        .finally(() => { phaseCompleted = true; });
      const awaitRequest = async (peerFixture: NonNullable<typeof fixture>, name: string) => {
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline && !phaseCompleted) {
          const pending = await peerFixture.listPendingDevices();
          if (pending.some(peer => normalizeDeviceId(peer.deviceId) === normalizeDeviceId(deviceId))) return;
          await new Promise(resolve => setTimeout(resolve, 350));
        }
        throw phaseError ?? new Error(`Peer ${name} did not receive a pairing request without restart.`);
      };
      try {
        await awaitRequest(fixture, "A");
        console.log("Peer A pairing request received while unapproved.");
        fs.writeFileSync(continuePath, "continue", { mode: 0o600 });
        await awaitRequest(secondFixture, "B");
        console.log("Peer B pairing request received while peer A is still unapproved.");
        if (!(await fixture.listPendingDevices()).some(peer =>
          normalizeDeviceId(peer.deviceId) === normalizeDeviceId(deviceId))) {
          throw new Error("Peer A is unexpectedly no longer pending before B approval.");
        }
        await secondFixture.approveDevice({ deviceId, untrusted: true });
        await phase;
        if (phaseError) throw phaseError;
        if (!(await fixture.listPendingDevices()).some(peer =>
          normalizeDeviceId(peer.deviceId) === normalizeDeviceId(deviceId))) {
          throw new Error("Peer A was unexpectedly approved or removed after B connected.");
        }
        if (discovery.lookupCountFor(fixture.fixture.remoteDeviceId) === 0 ||
            discovery.lookupCountFor(secondId) === 0) {
          throw new Error("Both peers must independently use pinned discovery.");
        }
        console.log("Peer B connected after approval, peer A remained unapproved, no restart.");
        return;
      } finally {
        if (!phaseCompleted) controller.abort();
        await phase;
      }
    }
    if (approvalOnly) {
      const controller = new AbortController();
      let phaseError: unknown;
      let phaseCompleted = false;
      const phase = runPhase("--peer-connect-smoke", env, controller.signal)
        .catch(error => { phaseError = error; })
        .finally(() => { phaseCompleted = true; });
      try {
        const deadline = Date.now() + 90_000;
        let arrived = false;
        while (Date.now() < deadline && !phaseCompleted) {
          const pending = await fixture.listPendingDevices();
          if (pending.some(peer => normalizeDeviceId(peer.deviceId) === normalizeDeviceId(deviceId))) {
            arrived = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (!arrived) {
          throw phaseError ?? new Error("New Android peer request never reached Syncthing before restart.");
        }
        console.log("Unapproved Android pairing request arrived before any restart.");
        await fixture.approveDevice({ deviceId, untrusted: true });
        await phase;
        if (phaseError) throw phaseError;
        console.log("Android connected after remote approval without restarting the app.");
        return;
      } finally {
        if (!phaseCompleted) controller.abort();
        await phase;
      }
    }

    if (connectionOnly || unlockOnly) {
      await runPhase("--peer-connect-smoke", env);
      // Keep startup reconnection in the ordinary automatic-peer CI gate,
      // not only in a manually selected profiling scenario.
      if (connectionOnly) {
        await runPhase("--peer-startup-auto-connect", env);
      }
      if (process.env.SYNCPEER_ANDROID_PEER_LATENCY_ONLY === "1") {
        await runPhase("--peer-connection-latency", env);
      }
      if (discovery && discovery.lookupCount() === 0) {
        throw new Error("Automatic Android connection never queried pinned synthetic discovery.");
      }
      console.log(`Android ${discoveryMode} real-peer connection E2E passed.`);
      return;
    }
    if (process.env.SYNCPEER_ANDROID_PEER_GRACE_ONLY === "1") {
      await runPhase("--session-grace", env);
      console.log("Android default background grace E2E passed.");
      return;
    }
    if (process.env.SYNCPEER_ANDROID_PEER_POLICY_ONLY === "1") {
      await runPhase("--session-policy-transition", env);
      return;
    }
    if (process.env.SYNCPEER_ANDROID_PEER_CROSSAPP_ONLY === "1") {
      await runPhase("--peer-cross-app", env);
      console.log("Android real-peer cross-app E2E passed.");
      return;
    }
    const powerCutOnly = process.env.SYNCPEER_ANDROID_PEER_POWER_CUT_ONLY === "1";
    if (powerCutOnly || playbackOnly) {
      await runPhase("--peer-power-cut-setup", env);
    } else {
      await runPhase("--peer-cross-app", env);
      // Transfer-only acceptance must not depend on airplane/Doze policy
      // simulation. That scenario has its own dedicated deterministic gate.
      if (process.env.SYNCPEER_ANDROID_PEER_TRANSFER_ONLY !== "1") {
        await runPhase("--session-policy-transition", env);
      }
    }
    if (playbackOnly) {
      fs.writeFileSync(path.join(fixture.encryptedSharePath, videoFixtureName), videoFixtureBytes);
      const headers = { "X-API-Key": fixture.apiKey };
      const scan = await fetch(`${fixture.syncGuiUrl}/rest/db/scan?folder=${encodeURIComponent(fixture.fixture.encryptedFolderId)}`,
        { method: "POST", headers });
      if (!scan.ok) throw new Error("Could not index video fixture.");
      await runPhase("--prepare-concurrent-playback", env);
      // Bound the peer bandwidth so a fast emulator cannot finish the entire
      // download before the independent media decoder has exercised its reads.
      const limit = await fetch(`${fixture.syncGuiUrl}/rest/config/options`, {
        method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ maxSendKbps: 512, limitBandwidthInLan: true }),
      });
      if (!limit.ok) throw new Error("Could not configure synthetic peer bandwidth.");
    }
    const transferStarted = performance.now();
    const startingPeerOutBytes = await peerOutBytes(fixture.syncGuiUrl, fixture.apiKey);
    const largeFile = Buffer.allocUnsafe(largeFileSize);
    for (let index = 0; index < largeFile.length; index += 1) largeFile[index] = index % 251;
    fs.writeFileSync(path.join(fixture.encryptedSharePath, "blob.bin"), largeFile);
    const scan = await fetch(
      `${fixture.syncGuiUrl}/rest/db/scan?folder=${encodeURIComponent(fixture.fixture.encryptedFolderId)}`,
      { method: "POST", headers: { "X-API-Key": fixture.apiKey } },
    );
    if (!scan.ok) throw new Error(`Host Syncthing scan failed: ${scan.status}.`);
    await waitForHostIndex(
      fixture.syncGuiUrl,
      fixture.apiKey,
      fixture.fixture.encryptedFolderId,
      largeFileSize,
    );
    if (!playbackOnly) await runPhase("--prepare-transfer-power-cut", env);
    await waitForPeerTransfer(
      fixture.syncGuiUrl,
      fixture.apiKey,
      startingPeerOutBytes,
    );
    if (playbackOnly) await runPhase("--verify-concurrent-playback", env);
    if (playbackOnly || process.env.SYNCPEER_ANDROID_PEER_TRANSFER_ONLY === "1") {
      await runPhase("--verify-transfer-no-power-cut", env);
      console.log(`Android ${largeFileSize / 1048576} MiB transfer integrity E2E passed without a power cut; total test interval ${Math.round(performance.now() - transferStarted)}ms (includes setup, publication and digest).`);
      if (playbackOnly) await runPhase("--verify-sustained-playback", env);
      return;
    }
    await killEmulatorAbruptly(emulator);
    emulator = await startEmulator();
    if (forwardedPort !== null) run("adb", ["forward", `tcp:${forwardedPort}`, "tcp:22000"]);
    run("adb", ["reverse", `tcp:${fixture.fixture.directPort}`, `tcp:${fixture.fixture.directPort}`]);
    await runPhase("--verify-transfer-power-cut", env);

    await setPeerPaused(fixture.syncGuiUrl, fixture.apiKey, true);
    await runPhase("--prepare-edit-power-cut", env);
    await killEmulatorAbruptly(emulator);
    emulator = await startEmulator();
    if (forwardedPort !== null) run("adb", ["forward", `tcp:${forwardedPort}`, "tcp:22000"]);
    run("adb", ["reverse", `tcp:${fixture.fixture.directPort}`, `tcp:${fixture.fixture.directPort}`]);
    await setPeerPaused(fixture.syncGuiUrl, fixture.apiKey, false);
    await runPhase("--verify-edit-power-cut", env);
    console.log(powerCutOnly
      ? "Android real-peer abrupt-termination recovery E2E passed."
      : "Android real-peer, cross-app, and abrupt-termination acceptance passed.");
  } catch (error) {
    if (fixture) {
      try {
        const headers = { "X-API-Key": fixture.apiKey };
        const [connections, folder] = await Promise.all([
          fetch(`${fixture.syncGuiUrl}/rest/system/connections`, { headers })
            .then(response => response.json()) as Promise<{ connections?: Record<string, { connected?: boolean }> }>,
          fetch(`${fixture.syncGuiUrl}/rest/db/status?folder=${encodeURIComponent(fixture.fixture.encryptedFolderId)}`,
            { headers }).then(response => response.json()) as Promise<{
              localFiles?: number; globalFiles?: number; needFiles?: number; state?: string; error?: string }>,
        ]);
        console.error("Synthetic Syncthing failure state:", JSON.stringify({
          connectedPeers: Object.values(connections.connections ?? {}).filter(value => value.connected).length,
          localFiles: folder.localFiles, globalFiles: folder.globalFiles,
          needFiles: folder.needFiles, folderState: folder.state,
          folderError: folder.error?.replace(/\/[^\s]+/g, "[path]"),
        }));
      } catch { console.error("Synthetic Syncthing failure state could not be read."); }
    }
    if (discovery) console.error("Synthetic discovery observations:",
      { lookups: discovery.lookupCount(), tlsHandshakes: discovery.handshakeCount() });
    if (emulator && process.env.SYNCPEER_ANDROID_FAILURE_DIAGNOSTICS === "1") {
      try {
        const diagnosticAdb = (args: string[]) => adb(["-s", emulator!.serial, ...args], { timeout: 15_000 });
        console.error("Android process:", diagnosticAdb(["shell", "pidof", appPackage]).trim());
        console.error("Android focus:", diagnosticAdb(["shell", "dumpsys", "activity", "activities"])
          .split("\n").filter(line => /mResumedActivity|mCurrentFocus|mFocusedApp/.test(line)).join(" | "));
        console.error("Android WebView:", diagnosticAdb(["shell", "dumpsys", "webviewupdate"])
          .split("\n").filter(line => /Current WebView package/.test(line)).join(" | "));
        const runtimeLog = diagnosticAdb(["logcat", "-d", "-s", "SyncpeerRuntime:W"]).split("\n")
          .slice(-60).join("\n");
        console.error("Android SyncpeerRuntime log:", runtimeLog);
        // Bound the logcat output: the complete emulator buffer can exceed
        // Node's execFileSync maxBuffer and hide the original test failure.
        const failureLog = diagnosticAdb(["logcat", "-d", "-t", "700"]).split("\n")
          .filter(line => /AndroidRuntime|FATAL EXCEPTION|chromium|Tauri\/Console|WebViewFactory|crash/i.test(line))
          .slice(-60).join("\n");
        console.error("Android failure log:", failureLog);
        if (keepassOnly || keepassInterruptOnly || keepassTreeOnly) {
          const pickerLog = diagnosticAdb(["logcat", "-d", "-t", "4000"]).split("\n")
            .filter(line => /DocumentsUI|DocumentsProvider|DocumentsContract|RootsCache|PickActivity|KP2A|FileNotFoundException/i.test(line))
            .slice(-60).join("\n");
          console.error("Synthetic Android picker and KeePass diagnostics:", pickerLog);
        }
        if (playbackOnly) {
          const mediaLog = diagnosticAdb(["logcat", "-d", "-s", "MediaMetadataRetriever:V", "StagefrightMetadataRetriever:V", "MediaCodec:W", "ACodec:W", "MPEG4Extractor:W", "OMXNodeInstance:W"]).split("\n")
            .slice(-80).join("\n");
          console.error("Android media failure log:", mediaLog);
        }
      } catch (diagnosticError) {
        console.error("Android failure diagnostics unavailable.", diagnosticError);
      }
    }
    try {
      const runtimeEvents = (emulator ? adb(["-s", emulator.serial, "logcat", "-d", "-s", "SyncpeerRuntime:W"], { timeout: 15_000 }) : "")
        .split("\n")
        .flatMap(line => {
          const event = /SyncpeerRuntime.*?:\s+((?:core|document|session)\.[a-z0-9_.-]+)/i.exec(line)?.[1];
          return event ? [event] : [];
        })
        .slice(-60);
      console.error("Android runtime event names:", JSON.stringify(runtimeEvents));
    } catch { console.error("Android runtime event names unavailable."); }
    throw error;
  } finally {
    if (process.env.SYNCPEER_ANDROID_RUNTIME_PROFILE === "1" && emulator) {
      try {
        const timing = adb(["-s", emulator.serial, "logcat", "-d", "-s", "SyncpeerRuntime:W"], { timeout: 15_000 })
          .split("\n")
          .flatMap(line => {
            const match = /document\.runtime\.(queue_slow|execution_slow|async_slow) operation=([A-Za-z]{1,48}) durationMs=(\d+)/.exec(line);
            return match ? [{ phase: match[1], operation: match[2], durationMs: Number(match[3]) }] : [];
          }).slice(-80);
        console.log("Android document worker latency:", JSON.stringify(timing));
      } catch { console.log("Android document worker latency was unavailable."); }
    }
    if (discovery) {
      try { adb(["reverse", "--remove", `tcp:${discovery.port}`]); } catch { /* Emulator stopped. */ }
      await discovery.close();
    }
    if (secondFixture) {
      try { adb(["reverse", "--remove", `tcp:${secondFixture.fixture.directPort}`]); }
      catch { /* Emulator may already be stopped. */ }
    }
    if (fixture) {
      try { adb(["reverse", "--remove", `tcp:${fixture.fixture.directPort}`]); }
      catch { /* The emulator may already have been abruptly terminated. */ }
    }
    if (forwardedPort !== null) {
      try { adb(["forward", "--remove", `tcp:${forwardedPort}`]); }
      catch { /* The emulator may already have been abruptly terminated. */ }
    }
    if (emulator?.child && process.env.SYNCPEER_KEEP_ANDROID_EMULATOR !== "1") {
      await stopEmulator(emulator.child, emulator.serial);
    }
    if (previousSerial === undefined) delete process.env.ANDROID_SERIAL;
    else process.env.ANDROID_SERIAL = previousSerial;
    if (fixture) await fixture.stop();
    if (secondFixture) await secondFixture.stop();
    const chmodTree = (target: string) => {
      try { fs.chmodSync(target, 0o700); } catch { /* Disposable fixture. */ }
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const child = path.join(target, entry.name);
        if (entry.isDirectory()) chmodTree(child);
        else { try { fs.chmodSync(child, 0o600); } catch { /* Disposable fixture. */ } }
      }
    };
    try { chmodTree(root); fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { console.warn("Disposable Android fixture cleanup was incomplete:", error); }
    releasePeerLock();
  }
};

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});

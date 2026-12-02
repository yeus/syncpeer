#!/usr/bin/env node
/**
 * Device smoke test for the document runtime: encrypted folder round trip,
 * restart persistence, provider roots, and (opt-in) a native SAF folder.
 *
 * Preconditions: a booted emulator or device visible to `adb`, and a built
 * Android e2e APK. This drives the real document runtime WebView over the
 * Chrome DevTools Protocol, so it exercises the same code the provider uses.
 * The native-folder part opens the system directory picker and therefore has to
 * be requested explicitly.
 *
 *   node scripts/android-native-folder-smoke.mjs
 *   SYNCPEER_ANDROID_SAF_FOLDER=1 node scripts/android-native-folder-smoke.mjs
 *
 * Nothing here is committed or published; results stay on stdout.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import WebSocket from "ws";

const PACKAGE = "dev.syncpeer.app";
const ACTIVITY = `${PACKAGE}/.MainActivity`;
const APK = process.env.SYNCPEER_ANDROID_APK ??
  "packages/tauri-shell/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk";
const PORT = 9333;
const DEVICE_SAF_FOLDER = process.env.SYNCPEER_ANDROID_SAF_FOLDER === "1";
const DEVICE_DIRECT_FOLDER = process.env.SYNCPEER_ANDROID_DIRECT_FOLDER === "1";
const DEVICE_PERF_FOLDER = process.env.SYNCPEER_ANDROID_PERF_FOLDER === "1";
const PERF_FILES = 500;
const DIRECT_PATH = "/sdcard/Documents/syncpeer-direct-smoke";
const PASSWORD = "synthetic-device-smoke-password";

const adb = (...args) =>
  execFileSync("adb", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trim();
const sleep = async ms => new Promise(resolve => setTimeout(resolve, ms));

const requireDevice = () => {
  const attached = adb("devices").split("\n").slice(1).filter(line => line.endsWith("device"));
  if (!attached.length) throw new Error("No device is attached. Start an emulator first.");
};

const install = () => {
  if (!fs.existsSync(APK)) throw new Error(`APK not found: ${APK}`);
  adb("install", "--no-streaming", "-r", APK);
};

const launch = async () => {
  adb("shell", "am", "force-stop", PACKAGE);
  adb("shell", "am", "start", "-n", ACTIVITY);
  await sleep(20_000);
};

const devtoolsSocketOf = () => {
  const sockets = adb("shell", "cat", "/proc/net/unix").split("\n")
    .map(line => /webview_devtools_remote_\d+/.exec(line)?.[0])
    .filter(Boolean);
  const socket = [...new Set(sockets)].at(-1);
  if (!socket) throw new Error("The app did not expose a WebView devtools socket.");
  return socket;
};

const forward = socket => {
  try { adb("forward", "--remove-all"); } catch { /* no forwards yet */ }
  adb("forward", `tcp:${PORT}`, `localabstract:${socket}`);
};

const targets = async () => (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();

const runtimeTargetOf = async () => {
  for (let attempt = 0; attempt < 30; attempt++) {
    const runtime = (await targets()).find(page => page.url?.includes("runtime.html"));
    if (runtime) return runtime;
    await sleep(1_000);
  }
  throw new Error("The document runtime page never appeared.");
};

const appTargetOf = async () => (await targets()).find(page => page.url?.includes("tauri.localhost"));

/** Minimal CDP client: evaluate one expression with awaited promises. */
const evaluate = async (target, expression) => {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  socket.on("message", raw => {
    const message = JSON.parse(raw);
    const resolve = pending.get(message.id);
    if (resolve) { pending.delete(message.id); resolve(message.result); }
  });
  await new Promise(resolve => socket.on("open", resolve));
  const call = (method, params) => new Promise(resolve => {
    const id = nextId++;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
  const reply = await call("Runtime.evaluate", { expression, awaitPromise: true,
    returnByValue: true, userGesture: true });
  socket.close();
  if (reply?.exceptionDetails) throw new Error(reply.exceptionDetails.text ?? "Evaluation failed.");
  const value = reply?.result?.value;
  if (typeof value === "string" && value.startsWith("ERR ")) throw new Error(value);
  return value;
};

const command = async (runtime, request) => JSON.parse(await evaluate(runtime,
  `(async () => { try { const r = await window.syncpeerDocuments.command(${JSON.stringify(request)}); ` +
  `return JSON.stringify(r ?? null); } catch (e) { return 'ERR ' + (e?.message ?? String(e)); } })()`));

const overwriteDocument = async (runtime, documentId, text) => {
  const handle = await command(runtime, { operation: "open", id: documentId, mode: "w" });
  try {
    await command(runtime, { operation: "write", handle, offset: 0,
      bytes: [...new TextEncoder().encode(text)] });
    await command(runtime, { operation: "flush", handle });
  } finally {
    await command(runtime, { operation: "release", handle });
  }
};

const writeDocument = async (runtime, parentId, name, text) => {
  const file = await command(runtime, { operation: "create", id: parentId, name, directory: false });
  await overwriteDocument(runtime, file.id, text);
  return file.id;
};

const readDocument = async (runtime, documentId) => {
  const stat = await command(runtime, { operation: "stat", id: documentId });
  const handle = await command(runtime, { operation: "open", id: documentId, mode: "r" });
  try {
    const encoded = await command(runtime, { operation: "read", handle, offset: 0,
      size: stat.size, encoding: "base64" });
    return Buffer.from(encoded, "base64").toString("utf8");
  } finally {
    await command(runtime, { operation: "release", handle });
  }
};

const uiNodes = () => {
  adb("shell", "uiautomator", "dump", "/sdcard/ui.xml");
  const xml = adb("shell", "cat", "/sdcard/ui.xml");
  return [...xml.matchAll(/text="([^"]*)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)]
    .map(([, text, x1, y1, x2, y2]) => ({ text: text.trim(),
      center: [Math.round((Number(x1) + Number(x2)) / 2), Math.round((Number(y1) + Number(y2)) / 2)] }))
    .filter(node => node.text);
};

const tapText = async (label, { timeoutMs = 20_000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const node = uiNodes().find(candidate => candidate.text.toLowerCase() === label.toLowerCase());
    if (node) {
      adb("shell", "input", "tap", String(node.center[0]), String(node.center[1]));
      return true;
    }
    await sleep(1_000);
  }
  return false;
};

const ensureVault = async runtime => {
  const status = await command(runtime, { operation: "status" });
  if (status.vault.phase === "unlocked") return;
  await command(runtime, { operation: "createLocalVault" });
  const after = await command(runtime, { operation: "status" });
  if (after.vault.phase !== "unlocked") throw new Error("The local vault could not be unlocked.");
};

const pickSafFolder = async () => {
  const app = await appTargetOf();
  if (!app) throw new Error("The app page is unavailable for the SAF picker.");
  await evaluate(app, `window.__pickResult = 'pending'; window.__TAURI__.core.invoke(
    'syncpeer_android_pick_native_folder')
    .then(v => { window.__pickResult = 'ok:' + v; })
    .catch(e => { window.__pickResult = 'err:' + (e?.message ?? e); }); 'started'`);
  await sleep(3_000);
  // The picker opens on the storage root; entering Documents keeps the grant
  // away from the whole shared volume.
  const documents = uiNodes().find(node => node.text.toLowerCase() === "documents");
  if (documents) {
    adb("shell", "input", "tap", String(documents.center[0]), String(documents.center[1]));
    await sleep(2_000);
  }
  if (!await tapText("USE THIS FOLDER")) throw new Error("SAF picker did not offer 'Use this folder'.");
  await sleep(2_000);
  await tapText("ALLOW");
  await sleep(2_000);
  const picked = await evaluate(app, "String(window.__pickResult)");
  if (!picked.startsWith("ok:")) throw new Error(`SAF selection failed: ${picked}`);
  return `native:${picked.slice(3)}`;
};

const run = async () => {
  requireDevice();
  install();
  await launch();
  forward(devtoolsSocketOf());
  let runtime = await runtimeTargetOf();
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
    if (!ok) throw new Error(`${name} failed${detail ? `: ${detail}` : ""}`);
  };

  await ensureVault(runtime);
  const folderId = "synthetic-smoke";
  await command(runtime, { operation: "register", id: folderId, label: "Device smoke",
    password: PASSWORD }).catch(() => undefined);
  const rootId = `${folderId}/`;
  const content = "device smoke round trip";
  const existing = await command(runtime, { operation: "list", id: rootId });
  if (existing.some(entry => entry.name === "smoke.txt")) {
    check("virtual folder persists", await readDocument(runtime, `${rootId}smoke.txt`) === content);
  } else {
    await writeDocument(runtime, rootId, "smoke.txt", content);
    check("virtual folder round trip", await readDocument(runtime, `${rootId}smoke.txt`) === content);
  }

  // KeePass-style identity: the same file name in two folders must stay distinct
  // and stable, and the provider must return the canonical folder-qualified id.
  for (const folderId of ["keepass-private", "keepass-work"]) {
    await command(runtime, { operation: "register", id: folderId, label: folderId,
      password: PASSWORD }).catch(() => undefined);
    const listing = await command(runtime, { operation: "list", id: `${folderId}/` });
    if (!listing.some(entry => entry.name === "keepass2db.kdbx")) {
      await writeDocument(runtime, `${folderId}/`, "keepass2db.kdbx", "synthetic kdbx");
    }
  }
  const privateVault = await command(runtime, { operation: "providerStat", id: "keepass-private/keepass2db.kdbx" });
  const workVault = await command(runtime, { operation: "providerStat", id: "keepass-work/keepass2db.kdbx" });
  check("KeePass ids keep their folder", privateVault.id === "keepass-private/keepass2db.kdbx" &&
    workVault.id === "keepass-work/keepass2db.kdbx");
  check("identical file names never share an id", privateVault.id !== workVault.id);

  const roots = await command(runtime, { operation: "providerRoots" });
  check("two provider roots", roots.length === 2 &&
    roots.some(root => root.rootId === "syncpeer-local") &&
    roots.some(root => root.rootId === "syncpeer"), roots.map(root => root.rootId).join(","));
  const all = await command(runtime, { operation: "providerList", id: "syncpeer-root" });
  check("All files lists the folder", all.some(entry => entry.id === rootId));
  const scoped = await command(runtime, { operation: "providerList", id: `local/${rootId}` });
  check("Local scope lists children", Array.isArray(scoped));

  await launch();
  forward(devtoolsSocketOf());
  runtime = await runtimeTargetOf();
  const after = await command(runtime, { operation: "status" });
  check("vault survives restart", after.vault.phase === "unlocked", after.vault.phase);
  check("content survives restart", await readDocument(runtime, `${rootId}smoke.txt`) === content);
  check("KeePass ids survive restart",
    (await command(runtime, { operation: "providerStat", id: "keepass-work/keepass2db.kdbx" })).id ===
      "keepass-work/keepass2db.kdbx");

  if (DEVICE_SAF_FOLDER) {
    const registered = (await command(runtime, { operation: "status" })).folders
      .some(folder => folder.id === "smoke-native");
    if (registered) {
      // Re-running must not silently rebind a folder; the picker is exercised on
      // the first run for this installation.
      console.log("note: reusing the existing native folder registration");
    } else {
      const nativeRootId = await pickSafFolder();
      // The operator just chose this folder for the smoke test, so adopting the
      // files already in it is explicit here; a silent adoption is still refused.
      await command(runtime, { operation: "register", id: "smoke-native", label: "Device smoke native",
        password: PASSWORD, storageBackend: "native", nativeRootId, confirmInitialMerge: true });
    }
    const nativeRoot = "smoke-native/";
    const listed = await command(runtime, { operation: "list", id: nativeRoot });
    const existingFile = listed.some(entry => entry.name === "plain.txt");
    const fileId = existingFile ? `${nativeRoot}plain.txt`
      : await writeDocument(runtime, nativeRoot, "plain.txt", content);
    // Re-runs overwrite the smoke file so the check compares known content.
    if (existingFile) await overwriteDocument(runtime, fileId, content);
    check("native folder round trip", await readDocument(runtime, fileId) === content);
    const folder = (await command(runtime, { operation: "status" })).folders
      .find(value => value.id === "smoke-native");
    check("native binding is recorded", folder?.storageBackend === "native" && Boolean(folder?.nativeRootId));
  }

  if (DEVICE_DIRECT_FOLDER) {
    // Requires `adb shell appops set dev.syncpeer.app MANAGE_EXTERNAL_STORAGE allow`.
    adb("shell", "mkdir", "-p", DIRECT_PATH);
    const app = await appTargetOf();
    if (!app) throw new Error("The app page is unavailable for direct folder registration.");
    // The request must stay open while the settings screen is shown and resolve
    // with the actual grant once the user returns; a page that read the grant
    // right after opening settings never noticed the later toggle.
    await evaluate(app, "window.__allFilesRequest = 'pending'; " +
      "window.__TAURI__.core.invoke('syncpeer_android_request_all_files_access')" +
      ".then(value => { window.__allFilesRequest = value; }, () => { window.__allFilesRequest = 'rejected'; }); 0");
    await sleep(3_000);
    check("all-files request waits for the settings screen",
      await evaluate(app, "window.__allFilesRequest") === "pending");
    adb("shell", "appops", "set", PACKAGE, "MANAGE_EXTERNAL_STORAGE", "allow");
    adb("shell", "input", "keyevent", "KEYCODE_BACK");
    await sleep(3_000);
    check("all-files request reports the grant on return",
      await evaluate(app, "window.__allFilesRequest") === true);
    const granted = await evaluate(app, "window.__TAURI__.core.invoke('syncpeer_android_has_all_files_access')");
    if (!granted) {
      throw new Error("Direct folders need all-files access. Run "
        + "`adb shell appops set dev.syncpeer.app MANAGE_EXTERNAL_STORAGE allow` and restart the app.");
    }
    const folderId = await evaluate(app, `window.__TAURI__.core.invoke(
      'syncpeer_android_register_native_direct_folder', { path: '${DIRECT_PATH}' })`);
    const nativeRootId = `native:${folderId}`;
    await command(runtime, { operation: "register", id: "smoke-direct", label: "Device smoke direct",
      password: PASSWORD, storageBackend: "native", nativeRootId, confirmInitialMerge: true });
    const nativeRoot = "smoke-direct/";
    const listed = await command(runtime, { operation: "list", id: nativeRoot });
    const fileId = listed.some(entry => entry.name === "direct.txt")
      ? `${nativeRoot}direct.txt` : await writeDocument(runtime, nativeRoot, "direct.txt", content);
    if (listed.some(entry => entry.name === "direct.txt")) await overwriteDocument(runtime, fileId, content);
    check("direct folder round trip", await readDocument(runtime, fileId) === content);
    check("direct file is a real file", adb("shell", "cat", `${DIRECT_PATH}/direct.txt`) === content);
  }

  if (DEVICE_PERF_FOLDER) {
    // Large-folder metadata measurement on the device: seed a real directory,
    // adopt it once, then measure listing latency and the process memory sample.
    const perfPath = "/sdcard/Documents/syncpeer-perf";
    adb("shell", "rm", "-rf", perfPath);
    adb("shell", "mkdir", "-p", `${perfPath}/album`);
    for (let index = 0; index < PERF_FILES; index++) {
      const folder = index < 200 ? `${perfPath}/album` : perfPath;
      adb("shell", "sh", "-c", `echo entry > ${folder}/f${String(index).padStart(4, "0")}.txt`);
    }
    const app = await appTargetOf();
    const granted = await evaluate(app, "window.__TAURI__.core.invoke('syncpeer_android_has_all_files_access')");
    if (!granted) throw new Error("The perf folder needs all-files access; grant it and restart the app.");
    const folderId = await evaluate(app, `window.__TAURI__.core.invoke(
      'syncpeer_android_register_native_direct_folder', { path: '${perfPath}' })`);
    await command(runtime, { operation: "register", id: "smoke-perf", label: "Device perf",
      password: PASSWORD, storageBackend: "native", nativeRootId: `native:${folderId}`, confirmInitialMerge: true });
    const timed = async (operation, runs) => {
      const samples = [];
      for (let index = 0; index < runs; index++) {
        const startedAt = Date.now();
        await operation();
        samples.push(Date.now() - startedAt);
      }
      samples.sort((left, right) => left - right);
      return { medianMs: samples[Math.floor(samples.length / 2)], p95Ms: samples.at(-1) };
    };
    const rootTiming = await timed(() => command(runtime, { operation: "providerList", id: "smoke-perf/" }), 10);
    const albumTiming = await timed(() => command(runtime, { operation: "providerList", id: "smoke-perf/album/" }), 10);
    const meminfo = adb("shell", "dumpsys", "meminfo", PACKAGE);
    const totalPss = /TOTAL PSS:\s+(\d+)/.exec(meminfo)?.[1] ?? "unknown";
    const totalRss = /TOTAL RSS:\s+(\d+)/.exec(meminfo)?.[1] ?? "unknown";
    console.log("device metadata baseline " + JSON.stringify({ files: PERF_FILES, root: rootTiming, album: albumTiming,
      processPssKb: totalPss, processRssKb: totalRss }));
    const listed = await command(runtime, { operation: "providerList", id: "smoke-perf/" });
    check("large directory lists every entry", listed.length === PERF_FILES - 200 + 1);
  }

  for (const entry of checks) console.log(`${entry.ok ? "ok  " : "FAIL"}  ${entry.name}`);
  console.log(`\n${checks.filter(entry => entry.ok).length}/${checks.length} device checks passed.`);
};

run().catch(error => {
  console.error(`device smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

// code-analysis-disable lines -- Large Android E2E scenario kept linear for readability.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { build, transformWithEsbuild } from "vite";
import { createOwnedRecoveryKit, encodeDocumentId } from "@syncpeer/core/filesystem";
import { defaultFolderSettings, normalizeDeviceId } from "@syncpeer/core/browser";
import { createBrowserBepSchemaPlugin } from "./vite-plugins/browserBepSchema.mjs";
import { measureConnectionReadiness, probeServiceReadiness } from "./connection-performance.mjs";
import { videoFixtureBytes, videoFixtureName } from "./lan-test/video-fixture.mjs";
import { runKeepassAcceptance } from "./lan-test/keepass-android.mjs";
import { runKeepassInterruptedSave } from "./lan-test/keepass-interrupt.mjs";

const cliArguments = process.argv.slice(2);
const hasArgument = (name) => cliArguments.includes(name);
const argumentValue = (name) => {
  const index = cliArguments.indexOf(name);
  return index < 0 ? undefined : cliArguments[index + 1];
};

const config = JSON.parse(
  fs.readFileSync("packages/tauri-shell/src-tauri/tauri.conf.json", "utf8"),
);
const packageName = process.env.SYNCPEER_ANDROID_PACKAGE?.trim() || config.identifier;
const transferServiceClass = process.env.SYNCPEER_ANDROID_TRANSFER_SERVICE?.trim()
  || "dev.syncpeer.plugin.android.SyncpeerTransferService";
const transferServiceComponent = `${packageName}/${transferServiceClass}`;
const sessionServiceClass = process.env.SYNCPEER_ANDROID_SESSION_SERVICE?.trim()
  || "dev.syncpeer.plugin.android.DocumentRuntimeService";
const sessionServiceComponent = `${packageName}/${sessionServiceClass}`;
const transferJobServiceClass = process.env.SYNCPEER_ANDROID_TRANSFER_JOB_SERVICE?.trim()
  || "dev.syncpeer.plugin.android.SyncpeerTransferJobService";
const transferJobServiceComponent = `${packageName}/${transferJobServiceClass}`;
const transferJobId = Number(process.env.SYNCPEER_ANDROID_TRANSFER_JOB_ID || 22067);
const documentsProviderAuthority = process.env.SYNCPEER_ANDROID_DOCUMENTS_AUTHORITY?.trim()
  || `${packageName}.documents`;
const serverDeviceId = process.env.SYNCPEER_DEV_SERVER_DEVICE_ID?.trim() || "";
const discoveryServer = process.env.SYNCPEER_LAN_DISCOVERY_SERVER?.trim() || "";
const relayPoolUrl = process.env.SYNCPEER_LAN_RELAY_POOL_URL?.trim() || "";
// Global mode is relay-only in E2E builds; local TCP fixtures opt into automatic.
const discoveryMode = process.env.SYNCPEER_ANDROID_DISCOVERY_MODE?.trim() || "global";
if (!["automatic", "global", "direct"].includes(discoveryMode)) {
  throw new Error("SYNCPEER_ANDROID_DISCOVERY_MODE must be automatic, global, or direct.");
}
const directHost = process.env.SYNCPEER_ANDROID_DIRECT_HOST?.trim() || "10.0.2.2";
const directPort = process.env.SYNCPEER_ANDROID_DIRECT_PORT?.trim() || "22000";
const androidListenPort = process.env.SYNCPEER_ANDROID_LISTEN_PORT?.trim() || "22000";
const connectionTimeoutMs = Number(process.env.SYNCPEER_LAN_TIMEOUT_MS || 120_000);
const downloadTimeoutMs = Number(process.env.SYNCPEER_ANDROID_DOWNLOAD_TIMEOUT_MS || 240_000);
const targetFolderId = process.env.SYNCPEER_E2E_FOLDER_ID?.trim() || "syncpeer-lan";
const targetFolderTitle = process.env.SYNCPEER_E2E_FOLDER_TITLE?.trim() || targetFolderId;
const targetFolderPassword = process.env.SYNCPEER_E2E_FOLDER_PASSWORD?.trim() || "";
const targetFileName = process.env.SYNCPEER_E2E_FILE_NAME?.trim() || "hello.txt";
const targetLargeFileName = process.env.SYNCPEER_E2E_LARGE_FILE_NAME?.trim() || "blob.bin";
const targetLargeFileSize = Number(
  process.env.SYNCPEER_E2E_LARGE_FILE_SIZE || 30 * 1024 * 1024,
);
const targetLargeFileSha256 = process.env.SYNCPEER_E2E_LARGE_FILE_SHA256?.trim() || "";
const rebootForDocumentRuntimeCheck = process.env.SYNCPEER_ANDROID_REBOOT_CHECK === "1"
  || hasArgument("--reboot");
const requireDocumentRuntime = process.env.SYNCPEER_REQUIRE_DOCUMENT_RUNTIME === "1"
  || hasArgument("--require-document-runtime");
const skipNetworkWorkflow = hasArgument("--skip-network");
const modernSmoke = hasArgument("--modern-smoke");
const legacySmoke = hasArgument("--legacy-smoke");
const expectedSdk = Number(argumentValue("--expect-sdk") || 0);
const editorPackage = "dev.syncpeer.synthetic.editor";
const editorAuthority = `${editorPackage}.commands`;
const peerHostFolder = process.env.SYNCPEER_PEER_HOST_FOLDER?.trim() || "";
const peerGuiUrl = process.env.SYNCPEER_PEER_GUI_URL?.trim() || "";
const peerApiKey = process.env.SYNCPEER_PEER_API_KEY?.trim() || "";
const deviceSerial = process.env.ANDROID_SERIAL?.trim() || "";

const runAdb = (args, timeout = 30_000, stderr = "pipe") => {
  try {
    return execFileSync("adb", args[0] === "devices" || !deviceSerial
      ? args
      : ["-s", deviceSerial, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", stderr],
      timeout,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`adb ${args.join(" ")} failed: ${message}`, { cause: error });
  }
};

const listDevices = () => runAdb(["devices"]).split("\n")
  .slice(1)
  .filter((line) => /^\S+\s+device(?:\s|$)/.test(line))
  .filter((line) => !deviceSerial || line.split(/\s+/)[0] === deviceSerial);

const androidSdkVersion = () => Number(
  runAdb(["shell", "getprop", "ro.build.version.sdk"]).trim(),
);

const wait = (milliseconds) => new Promise((resolve) => {
  setTimeout(resolve, milliseconds);
});

const waitForAndroidBoot = async () => {
  runAdb(["wait-for-device"], 60_000);
  const deadline = Date.now() + 120_000;
  let state = "unknown";
  while (Date.now() < deadline) {
    try {
      state = runAdb(["shell", "getprop", "sys.boot_completed"], 10_000).trim();
      if (state === "1") return;
    } catch {
      // A reboot can briefly report an offline device while adbd restarts.
    }
    await wait(1_000);
  }
  throw new Error(`Android did not finish booting after reboot (sys.boot_completed=${state}).`);
};

const runDocumentInstrumentation = (method, argument, value) => {
  runAdb(["shell", "am", "force-stop", "dev.syncpeer.plugin.android.test"]);
  const result = runAdb(["shell", "am", "instrument", "-w", "-r", "-e", "class",
    `dev.syncpeer.plugin.android.DocumentRuntimeServiceTest#${method}`,
    "-e", argument, value,
    "dev.syncpeer.plugin.android.test/androidx.test.runner.AndroidJUnitRunner"], 60_000);
  if (!result.includes("OK (1 test)")) {
    throw new Error(`Android instrumentation check failed (${method}:${value}).`);
  }
};

const assertForeground = async () => {
  const deadline = Date.now() + 30_000;
  let lastFocus = "no focus record";
  while (Date.now() < deadline) {
    const activities = runAdb(["shell", "dumpsys", "activity", "activities"]);
    const focusLine = activities.split("\n").find((line) =>
      /mResumedActivity|mCurrentFocus|mFocusedApp/.test(line),
    );
    const appFocusLine = activities.split("\n").find((line) =>
      /mResumedActivity|mFocusedApp/.test(line),
    );
    lastFocus = focusLine ?? appFocusLine ?? lastFocus;
    if (focusLine?.includes(packageName) || appFocusLine?.includes(packageName)) return;
    await wait(250);
  }
  throw new Error(`Android app is not foregrounded: ${lastFocus}`);
};

const transferServiceDump = () => runAdb([
  "shell",
  "dumpsys",
  "activity",
  "services",
  packageName,
]);

const sessionServiceDump = () => runAdb([
  "shell",
  "dumpsys",
  "activity",
  "services",
  packageName,
]);

const sessionForegroundActive = () => {
  const record = sessionServiceDump().split("* ServiceRecord{")
    .find((value) => value.includes(sessionServiceClass));
  return record?.includes("isForeground=true") === true &&
    record.includes("foregroundId=22068");
};

const waitForSessionService = async (expected, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (sessionForegroundActive() === expected) return;
    await wait(250);
  }
  throw new Error(
    `Android session service did not become ${expected ? "foreground" : "inactive"}: ${sessionServiceComponent}`,
  );
};

const transferJobServiceRunning = () =>
  transferServiceDump().includes(transferJobServiceClass);

const transferForegroundServiceRunning = () =>
  transferServiceDump().includes(transferServiceClass);

const usesUserInitiatedTransferJob = () => androidSdkVersion() >= 34;

const transferJobState = () => {
  try {
    return runAdb([
      "shell",
      "cmd",
      "jobscheduler",
      "get-job-state",
      packageName,
      String(transferJobId),
    ]).trim();
  } catch {
    return "";
  }
};

const transferJobRunning = () =>
  ["pending", "active", "ready", "waiting"].some((state) => transferJobState().includes(state));

const transferOwnerState = () => usesUserInitiatedTransferJob()
  ? transferJobState() || "unknown"
  : transferForegroundServiceRunning() ? "foreground-service" : "stopped";

const transferOwnerRunning = () => usesUserInitiatedTransferJob()
  ? transferJobRunning()
  : transferForegroundServiceRunning();

const waitForTransferOwner = async (expected, timeout = 5_000) => {
  const deadline = Date.now() + timeout;
  let lastState = "unknown";
  while (Date.now() < deadline) {
    lastState = transferOwnerState();
    if (transferOwnerRunning() === expected) return lastState;
    await wait(250);
  }
  throw new Error(
    `Android transfer owner did not become ${expected ? "active" : "stopped"}: ${lastState}`,
  );
};

const stopTransferService = () => {
  try {
    runAdb([
      "shell",
      "run-as",
      packageName,
      "/system/bin/am",
      "stopservice",
      "--user",
      "0",
      "-n",
      transferServiceComponent,
    ]);
  } catch {
    // Cleanup is best-effort after a failed assertion.
  }
  try {
    runAdb([
      "shell",
      "cmd",
      "jobscheduler",
      "cancel",
      packageName,
      String(transferJobId),
    ]);
  } catch {
    // Cleanup is best-effort after a failed assertion.
  }
};

const waitForCdpPage = async (port = 9222) => {
  // A fresh emulator boot with a resuming background session can take longer
  // than 30s before the activity's WebView exposes its debug socket.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = pages.find((candidate) =>
        candidate.type === "page" && candidate.url !== "https://syncpeer.invalid/runtime.html");
      if (page?.webSocketDebuggerUrl) return page;
    } catch {
      // The WebView debug socket appears shortly after the process starts.
    }
    await wait(250);
  }
  throw new Error("Timed out waiting for the Android WebView debug page.");
};

const connectCdp = async () => {
  let port = Number(process.env.SYNCPEER_ANDROID_CDP_PORT || 0);
  const pid = runAdb(["shell", "pidof", packageName]).trim().split(/\s+/)[0];
  if (!pid) throw new Error(`Could not find the Android process for ${packageName}.`);
  const target = `localabstract:webview_devtools_remote_${pid}`;
  try {
    const assigned = runAdb(["forward", "--no-rebind", `tcp:${port}`, target]);
    if (port === 0) port = Number(assigned.trim());
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error("adb did not allocate a valid WebView debugging port.");
    }
  } catch (error) {
    // Test runs sometimes inherit a stale forward after an emulator crash.
    // Ask adb for an ephemeral local port rather than retrying the occupied
    // port or attaching to the wrong test's WebView.
    if (!/cannot bind listener|Address already in use|cannot rebind/i.test(String(error))) throw error;
    port = Number(runAdb(["forward", "tcp:0", target]).trim());
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error("adb did not allocate a valid WebView debugging port.", { cause: error });
    }
    console.warn(`Android CDP requested port occupied; using adb-assigned port ${port}.`);
  }
  const page = await waitForCdpPage(port);
  const socket = new globalThis.WebSocket(page.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  const rejectPending = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  const onMessage = (event) => {
    const message = JSON.parse(String(event.data));
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  };
  socket.addEventListener("message", onMessage);
  socket.addEventListener("error", () => {
    rejectPending(new Error("Android WebView CDP connection failed."));
  });
  socket.addEventListener("close", () => {
    rejectPending(new Error("Android WebView CDP connection closed."));
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not open Android WebView CDP.")), { once: true });
  });
  const command = (method, params = {}, timeout = 30_000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Android WebView CDP command timed out: ${method}`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const expressionCache = new Map();
  const client = {
    pid,
    evaluate: async (expression, timeout = 30_000) => {
      let result;
      try {
        let compatibleExpression = expressionCache.get(expression);
        if (!compatibleExpression) {
          compatibleExpression = (await transformWithEsbuild(
            expression,
            "android-cdp-expression.js",
            { target: "chrome69" },
          )).code;
          expressionCache.set(expression, compatibleExpression);
        }
        result = await command("Runtime.evaluate", {
          expression: compatibleExpression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        }, timeout);
      } catch (error) {
        const preview = expression.replaceAll(/\s+/g, " ").slice(0, 160);
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; expression=${preview}`,
          { cause: error },
        );
      }
      if (result?.exceptionDetails) {
        const exception = result.exceptionDetails.exception;
        const raw = exception?.description ?? exception?.value ??
          result.exceptionDetails.text ?? result.exceptionDetails;
        // CDP often returns a structured error as Runtime.RemoteObject.value;
        // coercing it via Error(raw) turns the entire useful payload into
        // "[object Object]" and obscures a real native initialization failure.
        const detail = typeof raw === "string" ? raw : JSON.stringify(raw) || String(raw);
        throw new Error(detail.slice(0, 800));
      }
      return result?.result?.value;
    },
    close: () => {
      rejectPending(new Error("Android WebView CDP client closed."));
      socket.close();
      try { runAdb(["forward", "--remove", `tcp:${port}`]); }
      catch { /* The emulator can disappear during crash-recovery acceptance. */ }
    },
  };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const available = await client.evaluate(
        '(globalThis.__TAURI_INTERNALS__ && typeof globalThis.__TAURI_INTERNALS__.invoke === "function") || ' +
        '(globalThis.__TAURI__ && globalThis.__TAURI__.core && ' +
        'typeof globalThis.__TAURI__.core.invoke === "function")',
        5_000,
      );
      if (available) return client;
    } catch {
      // Tauri injects the bridge shortly after the WebView page appears.
    }
    await wait(250);
  }
  client.close();
  throw new Error("Timed out waiting for the Tauri invoke bridge in the Android WebView.");
};

/** Only retry a read-only observation after CDP disconnection. Never replay
 * clicks, Tauri mutations or transfers, since those could duplicate actions. */
const observeCdp = async (cdp, expression) => {
  try { return await cdp.evaluate(expression); }
  catch (error) {
    if (!/Android WebView CDP (?:connection|command timed out)/.test(String(error))) throw error;
    const currentPid = runAdb(["shell", "pidof", packageName]).trim().split(/\s+/)[0];
    if (!currentPid || currentPid !== cdp.pid) {
      throw new Error("Android app process exited or restarted during the E2E observation.", { cause: error });
    }
    const replacement = await connectCdp();
    cdp.close();
    Object.assign(cdp, replacement);
    console.warn("Android CDP observation reattached to the existing app process.");
    return cdp.evaluate(expression);
  }
};

const waitForUiCondition = async (cdp, expression, label, timeout = 60_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await cdp.evaluate(expression)) return;
    await wait(250);
  }
  throw new Error(`Timed out waiting for Android UI condition: ${label}`);
};

const waitForUiText = (cdp, text, timeout = 60_000) => waitForUiCondition(
  cdp,
  `document.body?.innerText?.includes(${JSON.stringify(text)}) === true`,
  `text ${JSON.stringify(text)}`,
  timeout,
);

const runAndroidDocumentsProviderChecks = async () => {
  const packageDump = runAdb(["shell", "dumpsys", "package", packageName]);
  if (!packageDump.includes(documentsProviderAuthority) ||
      !packageDump.includes("dev.syncpeer.plugin.android.SyncpeerDocumentsProvider")) {
    throw new Error(`Syncpeer DocumentsProvider is not registered for ${documentsProviderAuthority}.`);
  }
  runAdb(["shell", "am", "force-stop", packageName]);
  // DocumentsUI keeps its picker task alive across app restarts.  Start a
  // fresh picker so its provider-root cache is rebuilt for this installation.
  runAdb(["shell", "am", "force-stop", "com.android.documentsui"]);
  runAdb([
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.OPEN_DOCUMENT",
    "-c",
    "android.intent.category.OPENABLE",
    "-t",
    "text/plain",
  ]);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await wait(500);
    const picker = await captureUiHierarchy("/sdcard/syncpeer-documents-provider.xml");
    if (picker.includes("com.android.documentsui") && picker.includes("Syncpeer")) {
      console.log(`Android DocumentsProvider registered and offered by DocumentsUI at ${documentsProviderAuthority}.`);
      return;
    }
  }
  throw new Error("Android document picker did not offer the Syncpeer provider.");
};

const readUiDownloadState = async (cdp, name) => observeCdp(cdp, `(() => {
  const text = document.body?.innerText || "";
  if (text.includes(${JSON.stringify(`Download cancelled: ${name}`)})) return "cancelled";
  if (text.includes(${JSON.stringify(`Download failed: ${name}`)})) return "failed";
  if (text.includes(${JSON.stringify(`Downloading ${name}`)})) return "active";
  if (text.includes(${JSON.stringify(`Downloaded ${name}`)})) return "done";
  return "pending";
})()`);

const waitForUiDownloadState = async (cdp, name, timeout = 60_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await readUiDownloadState(cdp, name);
    if (state === "failed") throw new Error(`Android UI download failed: ${name}`);
    if (state === "done" || state === "active") return state;
    await wait(250);
  }
  throw new Error(`Timed out waiting for Android UI download state: ${name}`);
};

const waitForLargeDownloadState = async (cdp, name, previous, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  let changed = previous !== "done" && previous !== "failed";
  while (Date.now() < deadline) {
    const state = await readUiDownloadState(cdp, name);
    if (state === "active" || transferRuntimeRunning()) return "active";
    if (state === "failed" && (previous !== "failed" || changed)) {
      const detail = await cdp.evaluate(`(document.body?.innerText || "").split("\\n")
        .find((line) => line.includes(${JSON.stringify(`Download failed: ${name}`)})) || ""`);
      throw new Error(`Android UI download failed: ${name}${detail ? ` (${detail})` : ""}`);
    }
    if (state !== previous) changed = true;
    if (state === "done" && changed) return "done";
    await wait(250);
  }
  throw new Error(`Timed out waiting for Android UI download state transition: ${name}`);
};

const waitForUiDownloadDone = async (cdp, name, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await readUiDownloadState(cdp, name);
    if (state === "failed") throw new Error(`Android UI download failed: ${name}`);
    if (state === "done") return;
    await wait(250);
  }
  throw new Error(`Timed out waiting for Android UI download completion: ${name}`);
};

const clickUiTestId = async (cdp, testId) => {
  const clicked = await cdp.evaluate(`(() => {
  const element = document.querySelector(${JSON.stringify(`[data-testid="${testId}"]`)});
  if (!(element instanceof HTMLElement)) return false;
  element.click();
  return true;
})()`);
  if (!clicked) throw new Error(`Android UI control not found: ${testId}`);
};
const closeAndroidSettings = async cdp => {
  for (let depth = 0; depth < 4; depth++) {
    const back = await cdp.evaluate('document.querySelector("[data-testid=settings-back]") !== null');
    if (!back) return;
    await clickUiTestId(cdp, "settings-back");
    await wait(150);
  }
  throw new Error("Could not return from Android settings.");
};
const openAndroidSettingsSection = async (cdp, section) => {
  if (await cdp.evaluate(`document.querySelector("[data-testid=settings-${section}]") !== null`)) return;
  if (!await cdp.evaluate('document.querySelector("[data-testid=settings-overview]") !== null')) {
    await closeAndroidSettings(cdp);
    await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=connection-settings-toggle]")', "settings gear");
    await clickUiTestId(cdp, "connection-settings-toggle");
  }
  const id = section === "personal-space" ? "general-settings" : `open-settings-${section}`;
  await waitForUiCondition(cdp, `!!document.querySelector("[data-testid=${id}]")`, "settings category");
  await clickUiTestId(cdp, id);
  await waitForUiCondition(cdp, `!!document.querySelector("[data-testid=settings-${section}]")`, section + " settings");
};
const openAndroidAddDevice = async cdp => {
  await closeAndroidSettings(cdp);
  await clickUiTestId(cdp, "tab-devices");
  if (!await cdp.evaluate('!!document.querySelector("[data-testid=new-peer-device-id]")')) await clickUiTestId(cdp, "open-add-device");
  await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=new-peer-device-id]")', "add device form");
};


const setUiValue = async (cdp, testId, value) => {
  const updated = await cdp.evaluate(`(() => {
  const element = document.querySelector(${JSON.stringify(`[data-testid="${testId}"]`)});
  if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) return false;
  if (element.value === String(${JSON.stringify(value)})) return true;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
  setter?.call(element, ${JSON.stringify(value)});
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return element.value === ${JSON.stringify(value)};
})()`);
  if (!updated) throw new Error(`Android UI value could not be set: ${testId}`);
};

const clickUiItem = (cdp, title) => cdp.evaluate(`(() => {
  const item = [...document.querySelectorAll(".item-title")]
    .find((element) => element.textContent?.trim() === ${JSON.stringify(title)});
  const target = item?.closest(".item-main-hit-clickable");
  if (!(target instanceof HTMLElement)) return false;
  target.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, view: window }),
  );
  return true;
})()`);

const clickUiDownload = (cdp, title) => cdp.evaluate(`(() => {
  const item = [...document.querySelectorAll(".item-title")]
    .find((element) => element.textContent?.trim() === ${JSON.stringify(title)});
  const button = item?.closest("li")?.querySelector("button[aria-label^='Download']");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
  button.click();
  return true;
})()`);

const clickUiCancelDownload = (cdp, title) => cdp.evaluate(`(() => {
  const item = [...document.querySelectorAll(".item-title")]
    .find((element) => element.textContent?.trim() === ${JSON.stringify(title)});
  const button = item?.closest("li")?.querySelector("button[aria-label='Cancel download']");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
  button.click();
  return true;
})()`);

const waitForUiDownloadButton = async (cdp, title, timeout = 30_000) => {
  try {
    await waitForUiCondition(
      cdp,
      `(() => {
        const item = [...document.querySelectorAll(".item-title")]
          .find((element) => element.textContent?.trim() === ${JSON.stringify(title)});
        const button = item?.closest("li")?.querySelector("button[aria-label^='Download']");
        return button instanceof HTMLButtonElement && !button.disabled;
      })()`,
      `enabled download button for ${title}`,
      timeout,
    );
  } catch (cause) {
    const buttons = await cdp.evaluate(`(() => {
      const item = [...document.querySelectorAll(".item-title")]
        .find((element) => element.textContent?.trim() === ${JSON.stringify(title)});
      return [...(item?.closest("li")?.querySelectorAll("button") ?? [])]
        .map(button => ({ action: button.getAttribute("aria-label"), disabled: button.disabled }));
    })()`).catch(() => []);
    const folder = await readAndroidFolderState(cdp);
    const download = await readUiDownloadState(cdp, title);
    throw new Error(`Download action unavailable: ${JSON.stringify({ buttons, folder, download })}`, { cause });
  }
};

const tauriInvoke = async (cdp, command, args = undefined, timeout = 30_000) => {
  // Return a tagged result by value from CDP. Throwing inside the browser
  // forces JSON errors through RemoteObject.exceptionDetails, which sometimes
  // strips the message and leaves only an opaque [object Object] or {}.
  const outcome = await cdp.evaluate(`(async () => {
    const tauri = globalThis.__TAURI__;
    const internals = globalThis.__TAURI_INTERNALS__;
    try {
      const invoke = typeof tauri?.core?.invoke === "function"
        ? (cmd, options) => tauri.core.invoke(cmd, options)
        : typeof internals?.invoke === "function"
          ? (cmd, options) => internals.invoke(cmd, options) : null;
      if (!invoke) throw new Error("Tauri invoke is unavailable in the Android WebView.");
      return { ok: true, result: await invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) };
    } catch (error) {
      const message = typeof error === "string"
        ? error
        : typeof error?.message === "string"
          ? error.message
          : JSON.stringify(error) || String(error);
      return { ok: false, error: String(message).slice(0, 800) };
    }
  })()`, timeout);
  if (!outcome || outcome.ok !== true) {
    throw new Error(outcome?.error || "Android Tauri native command failed.");
  }
  return outcome.result;
};

const captureUiHierarchy = async (path, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      runAdb(["shell", "rm", "-f", path]);
      runAdb(["shell", "uiautomator", "dump", path]);
      return runAdb(["shell", "cat", path]);
    } catch (error) {
      lastError = error;
      await wait(500);
    }
  }
  throw lastError ?? new Error(`Android UI hierarchy was not written to ${path}.`);
};

const hierarchyTextBounds = (xml, text) => {
  const escaped = text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return notificationBounds(xml, escaped, true);
};

const hierarchyContentDescriptionBounds = (xml, description) => {
  const escaped = description.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  const nodes = xml.match(/<node\b[^>]*>/g) ?? [];
  const node = nodes.find((candidate) =>
    candidate.includes(`content-desc="${escaped}"`) && candidate.includes("clickable=\"true\""));
  return node ? nodeBounds(node) : null;
};

// Cold Android 36 emulator images can briefly show a Pixel Launcher/System UI
// ANR over the document picker. Choosing Wait permits the system process to
// recover without silently abandoning the actual DocumentsProvider assertion.
const recoverEmulatorAnr = (xml) => {
  if (!xml.includes("isn't responding")) return false;
  const bounds = hierarchyTextBounds(xml, "Wait");
  if (!bounds) return false;
  console.warn("Android emulator system app became unresponsive; requesting Wait.");
  runAdb(["shell", "input", "tap", String(bounds.x), String(bounds.y)]);
  return true;
};

const tapDocumentUiContentDescription = async (description, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const xml = await captureUiHierarchy("/sdcard/syncpeer-editor-picker.xml");
    if (recoverEmulatorAnr(xml)) { await wait(1_000); continue; }
    const bounds = hierarchyContentDescriptionBounds(xml, description);
    if (bounds) {
      runAdb(["shell", "input", "tap", String(bounds.x), String(bounds.y)]);
      return;
    }
    await wait(500);
  }
  throw new Error(`Android document picker did not show content description ${JSON.stringify(description)}.`);
};

const hierarchyResourceBounds = (xml, resourceId) => {
  const nodes = xml.match(/<node\b[^>]*>/g) ?? [];
  const node = nodes.find((candidate) => candidate.includes(`resource-id="${resourceId}"`));
  return node ? nodeBounds(node) : null;
};

const tapDocumentUiText = async (text, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  let lastXml = "";
  while (Date.now() < deadline) {
    const xml = await captureUiHierarchy("/sdcard/syncpeer-editor-picker.xml");
    lastXml = xml;
    if (recoverEmulatorAnr(xml)) { await wait(1_000); continue; }
    const bounds = hierarchyTextBounds(xml, text);
    if (bounds) {
      runAdb(["shell", "input", "tap", String(bounds.x), String(bounds.y)]);
      return;
    }
    await wait(500);
  }
  const visible = [...lastXml.matchAll(/text="([^"]*)"/g)]
    .map(match => match[1]).filter(Boolean).slice(0, 12);
  throw new Error(`Android document picker did not show ${JSON.stringify(text)}; visible=${JSON.stringify(visible)}.`);
};

const tapDocumentUiResource = async (resourceId, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const xml = await captureUiHierarchy("/sdcard/syncpeer-editor-picker.xml");
    if (recoverEmulatorAnr(xml)) { await wait(1_000); continue; }
    const bounds = hierarchyResourceBounds(xml, resourceId);
    if (bounds) {
      runAdb(["shell", "input", "tap", String(bounds.x), String(bounds.y)]);
      return;
    }
    await wait(500);
  }
  throw new Error(`Android document picker did not show resource ${JSON.stringify(resourceId)}.`);
};

const grantEditorFolder = async () => {
  runAdb(["shell", "am", "force-stop", editorPackage]);
  // A stale tree preference from a revoked earlier grant would let
  // waitForEditorGrant pass without a live persistable permission.
  // PackageManager can be slow on a freshly booted software emulator.
  const cleared = runAdb(["shell", "pm", "clear", editorPackage], 90_000);
  if (cleared.trim() !== "Success") throw new Error(`Could not clear test editor: ${cleared}`);
  runAdb(["shell", "am", "start", "-n", `${editorPackage}/.GrantActivity`]);
  try {
    await tapDocumentUiText(targetFolderTitle, 30_000);
  } catch (error) {
    // API 26 DocumentsUI may ignore EXTRA_INITIAL_URI and start at the roots.
    console.warn(String(error instanceof Error ? error.message : error));
    await tapDocumentUiContentDescription("Show roots", 15_000);
    await tapDocumentUiText("Syncpeer", 30_000);
    await tapDocumentUiText(targetFolderTitle, 60_000);
  }
  await tapDocumentUiResource("android:id/button1");
  try {
    await waitForEditorGrant(1_500);
    return;
  } catch {
    // API 29 presents a second confirmation dialog; other versions may grant
    // the selected tree immediately.
  }
  await tapDocumentUiText("Allow", 30_000);
};

const editorCommand = (method, name = "", extras = {}) => {
  const args = ["shell", "content", "call", "--uri", `content://${editorAuthority}`,
    "--method", method];
  if (name) args.push("--arg", name);
  for (const [key, value] of Object.entries(extras)) {
    args.push("--extra", `${key}:s:${value}`);
  }
  // Reading a multi-MiB file through the Android proxy descriptor requires
  // multiple native/TypeScript round trips; do not use the metadata timeout.
  // Android's content CLI can report an exception on stderr with exit status 0.
  // Preserve the synthetic provider's diagnostics rather than reporting only an empty result.
  const output = runAdb(args, ["digest", "decodeVideo", "holdVideo"].includes(method) ? 150_000 : 30_000, "inherit").trim();
  const result = output.match(/result=([^}]*)/)?.[1];
  if (result === undefined) throw new Error(`Synthetic editor ${method} returned ${output}.`);
  return result;
};

const waitForEditorGrant = async (timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (editorCommand("status")) return;
    } catch {
      // The editor process may still be receiving the picker result.
    }
    await wait(250);
  }
  throw new Error("Synthetic editor did not persist its SAF grant.");
};

const waitForHostFile = async (name, expected, timeout = 120_000) => {
  const target = `${peerHostFolder}/${name}`;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === expected) return;
    await wait(250);
  }
  throw new Error(`Host Syncthing folder did not converge ${name}.`);
};

const waitForHostDeletion = async (name, timeout = 120_000) => {
  const target = `${peerHostFolder}/${name}`;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!fs.existsSync(target)) return;
    await wait(250);
  }
  throw new Error(`Host Syncthing folder did not delete ${name}.`);
};

const waitForAndroidDocumentListed = async (cdp, name, timeout = 120_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const listing = await documentCommand(cdp, { operation: "list", id: `${targetFolderId}/` });
      if (listing.some(entry => entry.name === name)) return;
    } catch {
      // The folder can be reopening while the peer session settles.
    }
    await wait(500);
  }
  throw new Error(`Android document index did not list ${name}.`);
};

const waitForAndroidFolderError = async (cdp, pattern, timeout = 120_000) => {
  const deadline = Date.now() + timeout;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const folder = (await documentCommand(cdp, { operation: "status" })).folders
        .find(value => value.id === targetFolderId);
      lastError = folder?.caseCollision?.length
        ? folder.caseCollision.map(value => `${value.left} / ${value.right}`).join("; ")
        : folder?.error ?? "";
      if (folder?.caseCollision?.length || pattern.test(lastError)) return lastError;
    } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
    await wait(1_000);
  }
  throw new Error(`Android folder did not report the expected collision: ${lastError}`);
};

const waitForAndroidFileContent = async (cdp, name, expected, timeout = 120_000) => {
  const deadline = Date.now() + timeout;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const listing = await documentCommand(cdp, { operation: "list", id: `${targetFolderId}/` });
      if (listing.some(entry => entry.name === name)) {
        const id = encodeDocumentId(targetFolderId, name);
        const stat = await documentCommand(cdp, { operation: "stat", id });
        const handle = await documentCommand(cdp, { operation: "open", id, mode: "r" });
        try {
          const encoded = await documentCommand(cdp, { operation: "read", handle, offset: 0,
            size: stat.size, encoding: "base64" });
          if (Buffer.from(encoded, "base64").toString("utf8") === expected) return;
        } finally {
          await documentCommand(cdp, { operation: "release", handle });
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await wait(500);
  }
  throw new Error(`Android did not converge ${name}${lastError ? `: ${lastError}` : ""}.`);
};

const writeAndroidFile = async (cdp, parentId, name, text) => {
  const file = await documentCommand(cdp, { operation: "create", id: parentId, name, directory: false });
  const handle = await documentCommand(cdp, { operation: "open", id: file.id, mode: "w" });
  try {
    await documentCommand(cdp, { operation: "write", handle, offset: 0,
      bytes: [...Buffer.from(text)] });
    await documentCommand(cdp, { operation: "flush", handle });
  } finally {
    await documentCommand(cdp, { operation: "release", handle });
  }
  return file.id;
};

const scanPeerFolder = async () => {
  if (!peerGuiUrl || !peerApiKey) return;
  const response = await fetch(
    `${peerGuiUrl}/rest/db/scan?folder=${encodeURIComponent(targetFolderId)}`,
    { method: "POST", headers: { "X-API-Key": peerApiKey } },
  );
  if (!response.ok) throw new Error(`Host Syncthing scan failed: ${response.status}.`);
};

const ensurePeerDocumentVault = async (cdp) => {
  const command = async (request) => {
    const response = await tauriInvoke(cdp, "syncpeer_document_command", { request }, 60_000);
    return response.result;
  };
  // Production first-run creates a device-protected vault automatically.
  // Do not race that initialization with a second, password-based createVault.
  let status = await command({ operation: "status" });
  const deadline = Date.now() + 60_000;
  while (status.vault.phase === "uninitialized" && Date.now() < deadline) {
    await wait(250);
    status = await command({ operation: "status" });
  }
  if (status.vault.phase === "locked") {
    try {
      await command({ operation: "unlockRemembered" });
    } catch {
      await command({ operation: "unlock", password: "synthetic-android-vault" });
    }
  } else if (status.vault.phase !== "unlocked") {
    throw new Error(`Automatic device-local vault did not initialize: ${status.vault.phase}`);
  }
  if (targetFolderPassword) {
    await command({
      operation: "saveConnectionPasswords",
      passwords: { [targetFolderId]: targetFolderPassword },
    });
  }
};

const ensureRootFavorite = async (cdp) => {
  const settings = await documentCommand(cdp, { operation: "profileSettings" });
  const current = settings.folders[targetFolderId] ?? defaultFolderSettings();
  if (current.favorites.some(favorite => favorite.kind === "folder" && favorite.path === "" &&
    favorite.folderId === targetFolderId)) return;
  await documentCommand(cdp, { operation: "saveProfileSettings", settings: {
    ...settings,
    folders: {
      ...settings.folders,
      [targetFolderId]: { ...current, favorites: [...current.favorites,
        { key: `folder:${targetFolderId}:`, folderId: targetFolderId, path: "",
          name: targetFolderTitle, kind: "folder" }] },
    },
  } });
};

const enableBackgroundSyncOptIn = async (cdp) => {
  const settings = await documentCommand(cdp, { operation: "profileSettings" });
  await documentCommand(cdp, { operation: "saveProfileSettings", settings: {
    ...settings,
    // This test isolates airplane/power/idle transitions. The emulator may
    // report its Wi-Fi as metered after airplane-mode restoration; opt in to
    // metered sync explicitly rather than mistaking that policy for a failure.
    profile: { ...settings.profile, keepSyncingInBackground: true, allowMetered: true },
  } });
};

const setPowerSaveMode = (enabled) => {
  // Emulators stay on AC power, and Android refuses to enter battery saver
  // while powered. Unplug for the test and restore the battery afterwards.
  if (enabled) runAdb(["shell", "dumpsys", "battery", "unplug"]);
  runAdb(["shell", "cmd", "power", "set-mode", enabled ? "1" : "0"]);
  if (!enabled) runAdb(["shell", "dumpsys", "battery", "reset"]);
};

const powerSaveModeActive = () =>
  runAdb(["shell", "settings", "get", "global", "low_power"]).trim() === "1" ||
  runAdb(["shell", "dumpsys", "power"]).includes("mSettingBatterySaverEnabled=true") ||
  runAdb(["shell", "dumpsys", "power"]).includes("mPowerSaveMode=true");

/** Exercise the default no-sync 90s grace against a real authenticated peer.
 * It must retain the service-owned socket on HOME, avoid forced redials on a
 * quick return, and demote after expiration without enabling favorite sync. */
const runSessionGrace = async () => {
  if (!serverDeviceId) throw new Error("Background grace requires a provisioned approved peer.");
  const cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    const settings = await documentCommand(cdp, { operation: "profileSettings" });
    await documentCommand(cdp, { operation: "saveProfileSettings", settings: {
      ...settings, profile: { ...settings.profile, keepSyncingInBackground: false },
    } });
    if (!await openAndroidConnection(cdp)) throw new Error("Background grace peer connection failed.");
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
      "connected before background grace", 45_000);
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 20_000);
    await wait(3_000);
    if (!sessionForegroundActive()) throw new Error("Default grace dropped foreground protection too soon.");
    runAdb(["shell", "monkey", "-p", packageName, "1"]);
    await assertForeground();
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
      "warm connection after background grace", 15_000);
    await waitForSessionService(false, 15_000);
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 20_000);
    await wait(92_000);
    await waitForSessionService(false, 20_000);
    runAdb(["shell", "monkey", "-p", packageName, "1"]);
    await assertForeground();
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
      "reconnected after grace expiration", 45_000);
    console.log("Android default 90s grace: retained, warm-resumed, expired and reconnected.");
  } finally { cdp.close(); }
};

const runSessionPolicyTransition = async () => {
  let cdp = await launchAndroidApp(true);
  let airplaneMode = false;
  let powerSave = false;
  let deviceIdle = false;
  try {
    await ensurePeerDocumentVault(cdp);
    await enableBackgroundSyncOptIn(cdp);
    cdp.close();
    cdp = await launchAndroidApp(true);
    if (!await openAndroidConnection(cdp)) throw new Error("Policy transition did not connect.");
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 30_000);
    await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);

    setAirplaneMode(true);
    airplaneMode = true;
    await waitForSessionNotificationText("Waiting for a network connection.", 30_000);
    setAirplaneMode(false);
    airplaneMode = false;
    await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);

    let powerSaveSupported = true;
    try { setPowerSaveMode(true); } catch { powerSaveSupported = false; }
    powerSave = powerSaveSupported && powerSaveModeActive();
    if (powerSave) {
      await waitForSessionNotificationText("Waiting for normal power mode.", 30_000);
      setPowerSaveMode(false);
      powerSave = false;
      await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
    } else {
      console.log("Android power-save session policy check skipped: emulator did not enter power saver.");
    }

    if (supportsDeviceIdleControl()) {
      setDeviceIdle(true);
      deviceIdle = true;
      await waitForSessionNotificationText("Waiting for the device to leave idle mode.", 30_000);
      setDeviceIdle(false);
      deviceIdle = false;
      await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
    } else {
      console.log("Android doze session policy check skipped: emulator does not expose deviceidle force-idle.");
    }
    console.log("Android session policy transitions passed for network loss, power saver and device idle.");
  } finally {
    if (airplaneMode) {
      try { setAirplaneMode(false); } catch { /* Best effort after a failed assertion. */ }
    }
    if (powerSave) {
      try { setPowerSaveMode(false); } catch { /* Best effort after a failed assertion. */ }
    }
    if (deviceIdle) {
      try { setDeviceIdle(false); } catch { /* Best effort after a failed assertion. */ }
    }
    cdp.close();
  }
};

/** Initialize only the real-peer foreground service prerequisites for the
 * isolated power-cut acceptance case; policy/CRUD run in separate tests. */
const preparePeerPowerCutSession = async () => {
  let cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    await enableBackgroundSyncOptIn(cdp);
    cdp.close();
    cdp = await launchAndroidApp(true);
    if (!await openAndroidConnection(cdp)) throw new Error("Power-cut setup did not connect.");
    // The standalone test must initialize the same encrypted folder,
    // background favorite and independent DocumentsProvider grant that the
    // full cross-app acceptance initializes in its earlier phase.
    await openAndroidFolder(cdp, false);
    // Request this file explicitly before the whole-folder favorite starts
    // automatic caching; a cached file intentionally has no Download action.
    await startAndroidFileDownload(cdp, targetFileName);
    await favoriteWholeFolder(cdp, targetFolderId);
    await disconnectAndroidSession(cdp);
    await waitForSessionService(false, 30_000);
    await grantEditorFolder();
    await waitForEditorGrant();
    if (!await openAndroidConnection(cdp)) throw new Error("Power-cut setup did not reconnect after editor grant.");
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 30_000);
    await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
    console.log("Android headless peer session established for power-cut acceptance.");
  } finally {
    cdp.close();
  }
};

/** Use Android's native Back dispatcher, not window.history.back() or breadcrumbs,
 * to exercise the same app history consumed by the system edge gesture. */
const verifyAndroidFolderBackHistory = async (cdp) => {
  const expectLocation = (folder, path, label, rowId) => waitForUiCondition(cdp, `(() => {
    const route = new URLSearchParams(location.hash.slice(1));
    return route.get("tab") === "folders" &&
      (route.get("folder") ?? "") === ${JSON.stringify(folder)} &&
      (route.get("path") ?? "") === ${JSON.stringify(path)} &&
      (document.querySelector(".crumb-current")?.textContent?.trim() ?? "") === ${JSON.stringify(label)} &&
      !!document.querySelector(${JSON.stringify(`[data-testid="${rowId}"]`)});
  })()`, `folder history: ${label}`, 45_000);
  const root = () => expectLocation(targetFolderId, "", targetFolderTitle, "folder-entry-navigation-parent");
  const parent = () => expectLocation(targetFolderId, "navigation-parent", "navigation-parent",
    "folder-entry-navigation-parent/navigation-child");
  const child = () => expectLocation(targetFolderId, "navigation-parent/navigation-child", "navigation-child",
    "folder-entry-navigation-parent/navigation-child/fixture.txt");
  const back = () => runAdb(["shell", "input", "keyevent", "KEYCODE_BACK"]);
  await root();
  await clickUiTestId(cdp, "folder-entry-navigation-parent");
  await parent();
  await clickUiTestId(cdp, "folder-entry-navigation-parent/navigation-child");
  await child();
  // Jump upward explicitly, then Back must restore the deeper previous path.
  await cdp.evaluate(`[...document.querySelectorAll(".crumb-button")]
    .find(element => element.textContent?.trim() === "navigation-parent").click()`);
  await parent();
  back();
  await child();
  back();
  await parent();
  back();
  await root();
  back();
  await expectLocation("", "", "", `folder-root-${targetFolderId}`);
  await assertForeground();
  console.log("Android native Back restores nested directory, breadcrumb jump and folder overview history.");
};

const verifyFavoriteAndSavePicker = async (cdp) => {
  await clickUiTestId(cdp, "tab-devices");
  await waitForUiCondition(cdp, '[...document.querySelectorAll(".status-chip.online")].some(chip => /^connected/i.test(chip.textContent.trim()))',
    "connected peer chip with matching text and color", 15_000);
  await openAndroidFolder(cdp, false);
  await waitForAndroidFileRow(cdp, targetFileName);
  const selected = await cdp.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`[data-testid="folder-entry-${targetFileName}"]`)})?.closest("li");
    const star = row?.querySelector('[aria-label="Toggle favorite"]');
    if (!star || star.getAttribute("aria-pressed") === "true") return false;
    star.click();
    return true;
  })()`);
  if (!selected) throw new Error("Could not select uncached file through the UI star.");
  await waitForUiCondition(cdp, `document.querySelector(${JSON.stringify(`[data-testid="folder-entry-${targetFileName}"]`)})?.closest("li")?.querySelector('[aria-label="Toggle favorite"]')?.getAttribute("aria-pressed") === "true"`,
    "favorite selection", 15_000);
  const deadline = Date.now() + 60_000;
  let cached = false;
  while (Date.now() < deadline) {
    const statuses = await documentCommand(cdp, { operation: "cachedStatuses", folderId: targetFolderId, paths: [targetFileName] });
    if (statuses[0]?.available) { cached = true; break; }
    await wait(500);
  }
  if (!cached) throw new Error("A UI-selected favorite was not automatically downloaded.");
  console.log("Android UI star automatically downloaded an uncached file.");
  // Separate editor uses the OS Save As picker, not a direct provider call.
  runAdb(["shell", "am", "start", "-n", `${editorPackage}/.GrantActivity`, "--ez", "saveAs", "true"]);
  await tapDocumentUiContentDescription("Show roots", 20_000);
  await tapDocumentUiText("Syncpeer", 30_000);
  await tapDocumentUiText(targetFolderTitle, 30_000);
  await tapDocumentUiText("Save", 30_000);
  const savedDeadline = Date.now() + 30_000;
  let saved = "";
  while (Date.now() < savedDeadline) {
    saved = editorCommand("saved");
    if (saved) break;
    await wait(500);
  }
  if (!saved.startsWith(`content://${packageName}.documents/`)) throw new Error("Save As did not write/read back the selected document: " + saved);
  console.log("Android Save As picker created and wrote an encrypted Syncpeer document.");
  await assertForeground();
  await waitForAndroidFileRow(cdp, "save-as-fixture.txt");
  // This must not require starring the newly saved file or its parent folder.
  await waitForUiCondition(cdp, `document.querySelector(${JSON.stringify('[data-testid="folder-entry-save-as-fixture.txt"]')})?.closest("li")?.querySelector('[aria-label="Toggle favorite"]')?.getAttribute("aria-pressed") === "false"`,
    "new Save As file visible without favorite selection", 30_000);
  await waitForHostFile("save-as-fixture.txt", "saved-from-picker");
  await clickUiTestId(cdp, `folder-entry-${targetFileName}`);
  await tapDocumentUiText("Syncpeer synthetic document editor", 30_000);
  const openDeadline = Date.now() + 60_000;
  let opened = "";
  while (Date.now() < openDeadline) {
    opened = editorCommand("opened");
    if (opened) break;
    await wait(500);
  }
  if (opened !== "ok") throw new Error("Direct file editor could not save in place: " + opened);
  await waitForHostFile(targetFileName, "edited-from-syncpeer");
  console.log("Android directly opened favorite edited in place, read back and uploaded to Syncthing.");
};

/** True packaged Android-to-Syncthing smoke: discovery, TLS/BEP and remote folder index. */
const runPeerConnectSmoke = async () => {
  const cdp = await launchAndroidApp(true);
  try {
    const localOnly = process.env.SYNCPEER_ANDROID_PEER_LOCAL_VAULT_ONLY === "1";
    // Test first-run automatic device protection separately from explicit password-vault setup.
    if (process.env.SYNCPEER_ANDROID_PEER_UNLOCK_ONLY === "1") {
      if (!peerHostFolder) throw new Error("Navigation requires the disposable host fixture.");
      fs.mkdirSync(`${peerHostFolder}/navigation-parent/navigation-child`, { recursive: true });
      fs.writeFileSync(`${peerHostFolder}/navigation-parent/navigation-child/fixture.txt`, "navigation fixture");
      await scanPeerFolder();
    }
    if (!localOnly) await ensurePeerDocumentVault(cdp);
    if (!await openAndroidConnection(cdp)) throw new Error("Android real-peer connection did not open.");
    if (localOnly) {
      const status = await documentCommand(cdp, { operation: "status" });
      if (status.vault.phase !== "unlocked") throw new Error("Automatic local vault did not unlock.");
      const owned = await documentCommand(cdp, { operation: "ownedDevices" });
      if (owned.devices.length || owned.localDeviceId) {
        throw new Error("A fresh local-only profile unexpectedly has Personal Space membership.");
      }
      await openAndroidFolder(cdp);
      await waitForAndroidFileRow(cdp, targetFileName);
      const folder = await readAndroidFolderState(cdp);
      if (!folder.status?.registered || !folder.status.downloads) {
        throw new Error(`Automatic local vault did not attach the encrypted Syncthing folder: ${JSON.stringify(folder)}`);
      }
      console.log("Android automatic local vault connected, unlocked and indexed a Syncthing folder without Personal Space.");
      return;
    }
    await openAndroidFolder(cdp, false, process.env.SYNCPEER_ANDROID_PEER_UNLOCK_ONLY === "1");
    // Correct folder-password verification must preserve the authenticated
    // peer socket and avoid replacing the active BEP session.
    await waitForUiCondition(
      cdp,
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
      "connected session after folder password reconfiguration",
      45_000,
    );
    const folder = await readAndroidFolderState(cdp);
    if (process.env.SYNCPEER_ANDROID_PEER_UNLOCK_ONLY === "1") {
      if (!folder.status?.registered || !folder.status?.downloads) {
        throw new Error(`Encrypted folder was not attached after password entry: ${JSON.stringify(folder)}`);
      }
      await waitForAndroidFileRow(cdp, targetFileName);
      await verifyAndroidFolderBackHistory(cdp);
      await verifyFavoriteAndSavePicker(cdp);
      console.log("Android encrypted peer folder unlocked, attached, and remote file indexed.");
    }
    console.log(`Android ${discoveryMode} real-peer connection and remote folder index passed.`);
  } finally { cdp.close(); }
};
const tapPickerText = async (label, timeout = 20_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const xml = await captureUiHierarchy("/sdcard/syncpeer-conversion-picker.xml").catch(() => "");
    const bounds = notificationBounds(xml, label, true) ?? hierarchyTextBounds(xml, label);
    if (bounds) {
      runAdb(["shell", "input", "tap", String(bounds.x), String(bounds.y)]);
      return true;
    }
    await wait(500);
  }
  return false;
};

const pushAndroidTextFile = (targetPath, name, text) => {
  const local = `/tmp/syncpeer-android-push-${process.pid}-${name.replaceAll("/", "-")}`;
  fs.writeFileSync(local, text);
  try { runAdb(["push", local, `${targetPath}/${name}`]); }
  finally { fs.rmSync(local, { force: true }); }
};

const pickSafFolderNamed = async (cdp, folderName) => {
  await cdp.evaluate(`window.__conversionPick = 'pending';
    window.__TAURI__.core.invoke('syncpeer_android_pick_native_folder')
      .then(value => { window.__conversionPick = 'ok:' + value; })
      .catch(error => { window.__conversionPick = 'err:' + (error?.message ?? error); });
    'started'`);
  await wait(2_000);
  // The picker may remember Documents; only navigate when its entry is visible.
  await tapPickerText("Documents", 4_000);
  await wait(1_000);
  if (!await tapPickerText(folderName, 10_000)) {
    throw new Error(`SAF picker did not show the conversion folder ${folderName}.`);
  }
  await wait(1_000);
  if (!await tapPickerText("USE THIS FOLDER")) throw new Error("SAF picker did not offer 'Use this folder'.");
  await wait(1_000);
  await tapPickerText("ALLOW");
  await wait(1_000);
  const picked = await cdp.evaluate("String(window.__conversionPick)");
  if (!picked.startsWith("ok:")) throw new Error(`SAF selection failed: ${picked}`);
  return `native:${picked.slice(3)}`;
};

/**
 * Convert the already-paired virtual folder to a pre-populated native directory,
 * then prove local->host and host->local synchronization, restart persistence,
 * overlap refusal and explicit cleanup.
 */
const runPeerConversionSmoke = async () => {
  if (!peerHostFolder) throw new Error("Conversion acceptance requires the disposable host folder.");
  const cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    if (!await openAndroidConnection(cdp)) throw new Error("Android real-peer connection did not open.");
    await ensureRootFavorite(cdp);
    await openAndroidFolder(cdp, false);
    await waitForAndroidDocumentListed(cdp, targetFileName);

    runAdb(["shell", "rm -rf /sdcard/Documents/syncpeer-conv-*"]);
    const targetName = `syncpeer-conv-${Date.now().toString(36)}`;
    const targetPath = `/sdcard/Documents/${targetName}`;
    runAdb(["shell", "mkdir", "-p", targetPath]);
    const pushTargetFile = (name, text) => {
      const local = `/tmp/syncpeer-conversion-${process.pid}-${name.replaceAll("/", "-")}`;
      fs.writeFileSync(local, text);
      try { runAdb(["push", local, `${targetPath}/${name}`]); }
      finally { fs.rmSync(local, { force: true }); }
    };
    pushTargetFile(targetFileName, "local conflict\n");
    pushTargetFile("local-only.txt", "local only\n");
    pushTargetFile("same.txt", "same\n");
    const nativeRootId = await pickSafFolderNamed(cdp, targetName);

    // Open documents must block the preview before any destination is touched.
    // The valid root isolates the refusal to the open handle; the later preview
    // succeeds after the handle is released.
    const openDocumentId = encodeDocumentId(targetFolderId, targetFileName);
    const openHandle = await documentCommand(cdp, { operation: "open", id: openDocumentId, mode: "r" });
    let openRefused = false;
    try {
      await documentCommand(cdp, { operation: "folderConversionPreview", id: targetFolderId, nativeRootId });
    } catch {
      openRefused = true;
    } finally {
      await documentCommand(cdp, { operation: "release", handle: openHandle });
    }
    if (!openRefused) throw new Error("An open document did not block the conversion preview.");

    // Add one file identical on both sides and one remote-only file.
    fs.writeFileSync(`${peerHostFolder}/same.txt`, "same\n");
    fs.writeFileSync(`${peerHostFolder}/remote-only.txt`, "remote only\n");
    await scanPeerFolder();
    await waitForAndroidDocumentListed(cdp, "same.txt");
    await waitForAndroidDocumentListed(cdp, "remote-only.txt");

    const preview = await documentCommand(cdp, { operation: "folderConversionPreview", id: targetFolderId,
      nativeRootId });
    if (preview.refusals.length) throw new Error(`Conversion preview refused: ${preview.refusals[0]}`);
    if (preview.counts.identicalFiles < 1 || preview.counts.conflicts < 1 ||
      preview.counts.uploads < 1 || preview.counts.downloads < 1) {
      throw new Error(`Conversion preview has unexpected counts: ${JSON.stringify(preview.counts)}`);
    }
    await documentCommand(cdp, { operation: "startFolderConversion", id: targetFolderId, nativeRootId,
      planHash: preview.planHash, confirm: true });
    const folder = (await documentCommand(cdp, { operation: "status" })).folders
      .find(value => value.id === targetFolderId);
    if (folder?.storageBackend !== "native") throw new Error("Conversion did not rebind the folder to native storage.");
    const record = await documentCommand(cdp, { operation: "folderMigrationStatus", id: targetFolderId });
    if (record?.phase !== "committed") throw new Error("Conversion did not commit the migration record.");
    // Shared-folder reconnection names no storage backend; it must reopen the
    // converted folder instead of refusing it as a backend change.
    await documentCommand(cdp, { operation: "register", id: targetFolderId, label: targetFolderId });
    if ((await documentCommand(cdp, { operation: "status" })).folders
      .find(value => value.id === targetFolderId)?.storageBackend !== "native") {
      throw new Error("Reconnecting the converted folder changed its storage binding.");
    }

    const readTarget = name => runAdb(["shell", "cat", `${targetPath}/${name}`]).trim();
    if (readTarget(targetFileName) !== "local conflict") throw new Error("The local conflict original was replaced.");
    if (readTarget("local-only.txt") !== "local only") throw new Error("A local-only file was not adopted.");
    if (readTarget("remote-only.txt") !== "remote only") throw new Error("A remote-only file was not copied.");
    if (readTarget("same.txt") !== "same") throw new Error("An identical file changed content.");
    const conflictCopy = runAdb(["shell", "ls", targetPath]).split("\n")
      .find(name => name.startsWith(`${targetFileName}.sync-conflict-`));
    if (!conflictCopy) throw new Error("The remote conflict version was not preserved.");
    if (runAdb(["shell", "cat", `${targetPath}/${conflictCopy}`]).trim() !== "encrypted LAN secret") {
      throw new Error("The conflict copy does not contain the remote content.");
    }
    await waitForAndroidFileContent(cdp, targetFileName, "local conflict\n");

    await writeAndroidFile(cdp, encodeDocumentId(targetFolderId, ""), "from-android.txt", "from android\n");
    await waitForHostFile("from-android.txt", "from android\n");
    fs.writeFileSync(`${peerHostFolder}/from-host.txt`, "from host\n");
    await scanPeerFolder();
    await waitForAndroidFileContent(cdp, "from-host.txt", "from host\n");

    cdp.close();
    let restarted = await launchAndroidApp(true);
    try {
      await ensurePeerDocumentVault(restarted);
      await openAndroidConnection(restarted);
      const restartedFolder = (await documentCommand(restarted, { operation: "status" })).folders
        .find(value => value.id === targetFolderId);
      if (restartedFolder?.storageBackend !== "native") throw new Error("The native binding did not survive restart.");
      await waitForAndroidFileContent(restarted, "from-host.txt", "from host\n");

      // A real SAF target with photos/a.txt must make conversion preview refuse
      // a virtual folder containing remote Photos/a.txt.
      await documentCommand(restarted, { operation: "register", id: "case-preview",
        label: "Case preview", password: targetFolderPassword });
      const caseRootId = encodeDocumentId("case-preview", "");
      const caseDirectory = await documentCommand(restarted, { operation: "create", id: caseRootId,
        name: "Photos", directory: true });
      const caseFile = await documentCommand(restarted, { operation: "create", id: caseDirectory.id,
        name: "a.txt", directory: false });
      const caseHandle = await documentCommand(restarted, { operation: "open", id: caseFile.id, mode: "w" });
      try {
        await documentCommand(restarted, { operation: "write", handle: caseHandle, offset: 0,
          bytes: [...Buffer.from("remote case preview\n")] });
        await documentCommand(restarted, { operation: "flush", handle: caseHandle });
      } finally { await documentCommand(restarted, { operation: "release", handle: caseHandle }); }
      const previewName = `syncpeer-case-preview-${Date.now().toString(36)}`;
      const previewPath = `/sdcard/Documents/${previewName}`;
      runAdb(["shell", "mkdir", "-p", `${previewPath}/photos`]);
      pushAndroidTextFile(previewPath, "photos/a.txt", "local case preview\n");
      const previewRoot = await pickSafFolderNamed(restarted, previewName);
      const preview = await documentCommand(restarted, { operation: "folderConversionPreview",
        id: "case-preview", nativeRootId: previewRoot });
      if (!preview.refusals.some(refusal => /case-insensitive/i.test(refusal))) {
        throw new Error(`Conversion preview accepted a real /sdcard case collision: ${JSON.stringify(preview)}`);
      }
      await tauriInvoke(restarted, "syncpeer_native_folder_root", {
        request: { action: "forget", folderId: previewRoot.slice("native:".length) },
      }).catch(() => undefined);

      // Real /sdcard case collision: local photos/a.txt vs remote Photos/a.txt.
      runAdb(["shell", "mkdir", "-p", `${targetPath}/photos`]);
      pushTargetFile("photos/a.txt", "local case collision\n");
      fs.mkdirSync(`${peerHostFolder}/Photos`, { recursive: true });
      fs.writeFileSync(`${peerHostFolder}/Photos/a.txt`, "remote case collision\n");
      await scanPeerFolder();
      restarted.close();
      restarted = await launchAndroidApp(true);
      await ensurePeerDocumentVault(restarted);
      await openAndroidConnection(restarted);
      try { await openAndroidFolder(restarted, false); }
      catch { /* The folder may already be open or reporting the collision. */ }
      await waitForAndroidFolderError(restarted, /case-insensitive/i);
      if (runAdb(["shell", "cat", `${targetPath}/photos/a.txt`]).trim() !== "local case collision") {
        throw new Error("The local-only differently-cased file was overwritten.");
      }
      if (runAdb(["shell", "find", targetPath, "-name", "a.txt"]).split("\n")
        .some(path => path.endsWith("/Photos/a.txt"))) {
        throw new Error("The colliding remote path was written on the case-insensitive backend.");
      }

      let overlapRefused = false;
      try {
        await documentCommand(restarted, { operation: "register", id: "conversion-overlap",
          label: "Conversion overlap", password: targetFolderPassword, storageBackend: "native", nativeRootId });
      } catch {
        overlapRefused = true;
      }
      if (!overlapRefused) throw new Error("A second folder accepted the same native root.");
      if ((await documentCommand(restarted, { operation: "status" })).folders
        .some(value => value.id === "conversion-overlap")) {
        throw new Error("The rejected overlap folder was persisted.");
      }
      const outcome = await documentCommand(restarted, { operation: "finalizeFolderMigration",
        id: targetFolderId, confirm: true });
      if (outcome?.kind !== "encrypted-removed") throw new Error("Explicit cleanup did not remove the old virtual copy.");
      if (await documentCommand(restarted, { operation: "folderMigrationStatus", id: targetFolderId }) !== null) {
        throw new Error("The completed migration record was not cleared.");
      }
      if (runAdb(["shell", "cat", `${targetPath}/from-host.txt`]).trim() !== "from host") {
        throw new Error("Cleanup deleted the user's native directory.");
      }
      // A revoked/unmounted native root must fail closed after conversion.
      runAdb(["shell", "rm", "-rf", targetPath]);
      let missingTargetRefused = false;
      try {
        await documentCommand(restarted, { operation: "nativeBulkLossPreview", id: targetFolderId });
      } catch {
        missingTargetRefused = true;
      }
      if (!missingTargetRefused) throw new Error("A missing native root was treated as an empty folder.");
    } finally { restarted.close(); }
    console.log("Android existing-directory conversion, conflict preservation, two-way peer sync, restart, case-collision refusal, overlap refusal and cleanup passed.");
  } finally { cdp.close(); }
};

/** Cold-relaunch acceptance: verify startup connects without any UI "Connect" action. */
const runPeerStartupAutoConnect = async () => {
  if (!serverDeviceId) throw new Error("Startup reconnect requires a synthetic server peer.");
  const startedAt = Date.now();
  const cdp = await launchAndroidApp(true);
  try {
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=tab-devices]") !== null',
      "restored device UI", 60_000);
    await clickUiTestId(cdp, "tab-devices");
    // Observe the restored saved peer without changing the selected connection.
    await waitForUiCondition(cdp,
      `[...document.querySelectorAll("[data-saved-peer-id]")].some(row => row.dataset.savedPeerId.replace(/[^A-Z2-7]/gi, "").toUpperCase() === ${JSON.stringify(normalizeDeviceId(serverDeviceId))})`,
      "restored encrypted peer roster", 60_000);
    const rosterReadyAt = Date.now();
    const deadline = rosterReadyAt + 20_000;
    let lastStatus = "";
    while (Date.now() < deadline) {
      lastStatus = await cdp.evaluate(
        'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() ?? "missing"',
      );
      if (lastStatus === "Connected") {
        console.log(`Android cold-start peer auto-connected: ${Date.now() - rosterReadyAt} ms after saved roster ready, ` +
          `${Date.now() - startedAt} ms from Activity launch.`);
        return;
      }
      await wait(250);
    }
    const events = await readAndroidSessionEvents(cdp);
    throw new Error(`Android did not automatically connect within 20 seconds of restoring the saved roster: ` +
      `${JSON.stringify({ lastStatus, events })}`);
  } finally { cdp.close(); }
};
/** One native service RPC. It never opens a new foreground peer socket. */
const livePeerCommand = async (cdp, operation, parameters = {}) =>
  (await tauriInvoke(cdp, "syncpeer_android_session_command", {
    request: { protocolVersion: 1, operation, ...parameters },
  }, 6_000)).result;

/** A successful BEP overview and current remote-folder query are mandatory. */
const probeAndroidConnectionReadiness = cdp => probeServiceReadiness({
  call: async operation => {
    const started = performance.now();
    try { return await livePeerCommand(cdp, operation); }
    finally {
      const durationMs = Math.round(performance.now() - started);
      if (durationMs > 1_000) {
        console.log(`Android connection probe slow RPC: ${JSON.stringify({ operation, durationMs })}`);
      }
    }
  },
  expectedDeviceId: serverDeviceId,
  expectedFolderId: targetFolderId,
  normalizeDeviceId,
});

const readConnectionLatencyBudgets = () => ({
  authenticationBudgetMs: Number(process.env.SYNCPEER_ANDROID_AUTH_BUDGET_MS ?? 20_000),
  folderBudgetMs: Number(process.env.SYNCPEER_ANDROID_FOLDER_BUDGET_MS ?? 25_000),
  stableWindowMs: Number(process.env.SYNCPEER_ANDROID_STABLE_WINDOW_MS ?? 2_000),
});

/** Disposable-emulator only. A caller must provision an approved synthetic
 * Syncthing peer and prime saved settings via --peer-connect-smoke first.
 */
const runPeerConnectionPerformance = async () => {
  if (!serverDeviceId) throw new Error("Connection latency gate requires a synthetic approved peer.");
  if (runAdb(["shell", "getprop", "ro.kernel.qemu"]).trim() !== "1") {
    throw new Error("Connection performance E2E requires a disposable Android emulator, not a real device.");
  }
  const rounds = Number(process.env.SYNCPEER_ANDROID_LATENCY_ROUNDS ?? 3);
  if (!Number.isSafeInteger(rounds) || rounds < 2 || rounds > 10) {
    throw new Error("Android latency samples must be between 2 and 10 cold launches.");
  }
  const budgets = readConnectionLatencyBudgets();
  const samples = [];
  for (let round = 0; round < rounds; round++) {
    const startedAtMs = performance.now();
    const cdp = await launchAndroidApp(true);
    // Last cold restart deliberately competes with the vault's read-only
    // status/profile operations observed in the physical-device logs.
    const stressed = round === rounds - 1;
    const storage = stressed ? Promise.allSettled(Array.from({ length: 24 }, (_, index) =>
      documentCommand(cdp, { operation: ["status", "cacheRegistrations", "ownedDevices", "connectionPasswords"][index % 4] }))) : null;
    try {
      const result = await measureConnectionReadiness({
        ...budgets, startedAtMs, probe: () => probeAndroidConnectionReadiness(cdp),
      });
      if (storage) {
        const settled = await storage;
        if (settled.some(value => value.status === "rejected")) {
          throw new Error("Android storage contention caused a read-only document command to fail.");
        }
      }
      samples.push({ round: round + 1, kind: stressed ? "cold-with-storage-contention" : "cold", ...result });
      console.log(`Android connection timing: ${JSON.stringify(samples.at(-1))}`);
      if (round === 0) {
        await setAndroidAutomaticConnectionPaused(cdp, true);
        const deadline = Date.now() + 15_000;
        let disconnected = false;
        while (Date.now() < deadline) {
          const state = await probeAndroidConnectionReadiness(cdp);
          if (!state.authenticated) { disconnected = true; break; }
          await wait(250);
        }
        if (!disconnected) throw new Error("Android pause did not end the authenticated session.");
        const warmStartedAtMs = performance.now();
        await setAndroidAutomaticConnectionPaused(cdp, false);
        samples.push({ round: 1, kind: "warm-reconnect", ...await measureConnectionReadiness({
          ...budgets, startedAtMs: warmStartedAtMs, probe: () => probeAndroidConnectionReadiness(cdp),
        }) });
        console.log(`Android connection timing: ${JSON.stringify(samples.at(-1))}`);
      }
    } finally {
      if (storage) await storage;
      cdp.close();
    }
  }
  console.log(`Android native authenticated connection performance (API ${androidSdkVersion()}): ${JSON.stringify(samples)}`);
};
/** Wrong-password retry and bounded idle memory soak against the actual native service. */
const runPeerPasswordStability = async () => {
  if (!targetFolderPassword) throw new Error("Encrypted peer fixture password is required.");
  if (runAdb(["shell", "getprop", "ro.kernel.qemu"]).trim() !== "1") {
    throw new Error("Password stability acceptance requires a disposable emulator.");
  }
  const cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    if (!await openAndroidConnection(cdp)) throw new Error("Password stability did not authenticate.");
    await openAndroidFolder(cdp);
    // Password entry is a foreground action. Background operation is tested
    // separately under its intentional grace-period and sync-policy rules.
    await assertForeground();
    const assertReady = async () => {
      const status = await probeAndroidConnectionReadiness(cdp);
      if (status.authenticated !== true || status.folderReady !== true) {
        throw new Error(`Authenticated peer regressed during folder password retries: ${JSON.stringify(status)}`);
      }
    };
    await assertReady();
    for (const wrong of ["mistyped-1", "mistyped-2", "mistyped-3", "mistyped-4"]) {
      let rejected = false;
      try {
        await livePeerCommand(cdp, "verifyFolderPassword", { folderId: targetFolderId, password: wrong });
      } catch (error) {
        if (!/does not match|invalid password|incorrect/i.test(String(error))) throw error;
        rejected = true;
      }
      if (!rejected) throw new Error("Native service accepted an incorrect folder password.");
      await assertReady();
    }
    const verified = await livePeerCommand(cdp, "verifyFolderPassword",
      { folderId: targetFolderId, password: targetFolderPassword });
    if (verified?.verified !== true) throw new Error("Correct password was not verified.");
    await assertReady();
    const durationMs = Number(process.env.SYNCPEER_ANDROID_SOAK_MS ?? 120_000);
    if (!Number.isSafeInteger(durationMs) || durationMs < 15_000 || durationMs > 600_000) {
      throw new Error("Emulator stability soak must be 15–600 seconds.");
    }
    const deadline = Date.now() + durationMs;
    const samples = [];
    while (Date.now() < deadline) {
      await wait(Math.min(10_000, Math.max(1, deadline - Date.now())));
      await assertReady();
      const raw = runAdb(["shell", "dumpsys", "meminfo", packageName], 15_000);
      const pss = /TOTAL PSS:\s*([\d,]+)/.exec(raw)?.[1] ??
        /^\s*TOTAL\s+([\d,]+)/m.exec(raw)?.[1];
      if (!pss) throw new Error("Android memory sampler did not return process PSS.");
      samples.push(Number(pss.replaceAll(",", "")));
    }
    const maxPss = Math.max(...samples);
    const minPss = Math.min(...samples);
    console.log(`Android connected password-retry memory samples (KiB): ${JSON.stringify({ samples, minPss, maxPss })}`);
    if (maxPss > Number(process.env.SYNCPEER_ANDROID_MAX_PSS_KB ?? 900_000)) {
      throw new Error(`Android process PSS exceeded the emulator budget: ${maxPss} KiB.`);
    }
    if (maxPss - minPss > Number(process.env.SYNCPEER_ANDROID_MAX_PSS_GROWTH_KB ?? 250_000)) {
      throw new Error("Android process PSS grew excessively during idle password-retry soak.");
    }
    console.log("Android wrong-password trials preserved an authenticated peer through the memory soak.");
  } finally { cdp.close(); }
};

const runPeerSwitchApproval = async () => {
  const secondDeviceId = process.env.SYNCPEER_PEER_SECOND_DEVICE_ID?.trim();
  const continuePath = process.env.SYNCPEER_PEER_SWITCH_CONTINUE_PATH?.trim();
  if (!serverDeviceId || !secondDeviceId || !continuePath || !discoveryServer) {
    throw new Error("Two-peer acceptance requires two IDs, a pinned discovery URL, and a synchronization marker.");
  }
  const cdp = await launchAndroidApp(true);
  const initialPid = cdp.pid;
  try {
    await ensurePeerDocumentVault(cdp);
    await tauriInvoke(cdp, "syncpeer_get_default_device_id");
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=device-name-onboarding]") !== null || document.querySelector("[data-testid=tab-devices]") !== null',
      "two-peer initial device UI", 30_000);
    await completeAndroidDeviceNaming(cdp, "Two-peer Android test");
    await clickUiTestId(cdp, "tab-devices");
    await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=open-add-device]")', "encrypted peer state restored", 90_000);
    await openAndroidSettingsSection(cdp, "network");
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=connection-discovery-server]") !== null',
      "automatic discovery settings", 20_000);
    await setUiValue(cdp, "connection-discovery-mode", "automatic");
    await setUiValue(cdp, "connection-timeout", String(connectionTimeoutMs));
    await setUiValue(cdp, "connection-discovery-server", discoveryServer);
    await setUiValue(cdp, "connection-remote-id", serverDeviceId);

    const addPeer = async (remoteId) => {
      await openAndroidAddDevice(cdp);
      const added = await cdp.evaluate(`(() => {
        const editor = document.querySelector(".saved-device-editor");
        const input = editor?.querySelector('input[type="text"]');
        const button = [...(editor?.querySelectorAll("button") || [])]
          .find(element => element.textContent?.trim() === "Add Device");
        if (!(input instanceof HTMLInputElement) || !(button instanceof HTMLButtonElement)) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, ${JSON.stringify(remoteId)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
        button.click();
        return true;
      })()`);
      if (!added) throw new Error("Could not add the next Android peer.");
      await waitForUiCondition(cdp,
        `[...document.querySelectorAll("[data-saved-peer-id]")].some(row => row.dataset.savedPeerId === ${JSON.stringify(normalizeDeviceId(remoteId))})`,
        "peer saved locally", 20_000);
    };

    await addPeer(serverDeviceId);
    await waitForUiCondition(cdp,
      'document.querySelectorAll("[data-testid=peer-first-connection-guidance]").length >= 1',
      "peer A pending first authenticated connection", 15_000);
    if (await cdp.evaluate(
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"')) {
      throw new Error("Peer A unexpectedly connected without remote approval.");
    }
    console.log("Peer A added locally; awaiting confirmation of first remote request.");
    const markerDeadline = Date.now() + 110_000;
    while (!fs.existsSync(continuePath) && Date.now() < markerDeadline) await wait(150);
    if (!fs.existsSync(continuePath)) {
      throw new Error("Host never observed peer A's incoming request.");
    }

    await addPeer(secondDeviceId);
    try {
      await waitForUiCondition(cdp,
        'document.querySelectorAll("[data-testid=peer-first-connection-guidance]").length >= 2',
        "both unconfirmed peers remain visible", 20_000);
    } catch (error) {
      const ui = await observeCdp(cdp, `(() => ({
        status: document.querySelector("[data-testid=connection-status]")?.textContent?.trim(),
        selected: document.querySelector("[data-selected-peer]")?.dataset.selectedPeer,
        saved: [...document.querySelectorAll("[data-saved-peer-id]")].map(row => row.dataset.savedPeerId),
        guidance: document.querySelectorAll("[data-testid=peer-first-connection-guidance]").length,
        chips: [...document.querySelectorAll(".item-title-row")].slice(-8).map(row => row.innerText?.slice(0, 160)),
        error: document.querySelector("p.error")?.textContent?.trim(),
      }))()`);
      const events = await readAndroidSessionEvents(cdp);
      throw new Error(`Two-peer UI state mismatch: ${JSON.stringify({ ui, events })}`, { cause: error });
    }
    console.log("Peer B added while peer A is still awaiting remote approval.");
    await waitForUiCondition(cdp,
      `(() => {
        const status = document.querySelector("[data-testid=connection-status]")?.textContent?.trim();
        const selected = document.querySelector("[data-selected-peer]")?.dataset.selectedPeer;
        return status === "Connected" && selected === ${JSON.stringify(normalizeDeviceId(secondDeviceId))};
      })()`, "peer B connected and selected", connectionTimeoutMs);
    const currentPids = runAdb(["shell", "pidof", packageName]).trim().split(/\s+/);
    if (!currentPids.includes(initialPid)) {
      throw new Error("Android process restarted during the pending-peer switch.");
    }
    await openAndroidFolder(cdp, false, false);
    console.log("Peer B remote folder index visible; peer A still unapproved in the same app process.");
  } finally { cdp.close(); }
};


const runPeerCrossAppWorkflow = async () => {
  if (!peerHostFolder) throw new Error("SYNCPEER_PEER_HOST_FOLDER is required.");
  let cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    // Background DocumentsProvider editing is an explicit opt-in in 0.7.0.
    // Persist it before the relaunch so the UI adapter reads the fresh policy.
    await enableBackgroundSyncOptIn(cdp);
    cdp.close();
    cdp = await launchAndroidApp(true);
    if (!await openAndroidConnection(cdp)) throw new Error("Peer workflow did not connect.");
    await openAndroidFolder(cdp, false);
    await startAndroidFileDownload(cdp, targetFileName);
    await favoriteWholeFolder(cdp, targetFolderId);
    await disconnectAndroidSession(cdp);
    await waitForSessionService(false, 30_000);
    await grantEditorFolder();
    await waitForEditorGrant();
    if (!await openAndroidConnection(cdp)) throw new Error("Peer workflow did not reconnect after the editor grant.");
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 30_000);
    await waitForSessionNotificationText(
      "Peer session connected; selected sync is ready.",
      120_000,
    );
  } finally {
    cdp.close();
  }
  editorCommand("create", "editor-created.txt");
  editorCommand("write", "editor-created.txt", { content: "created-by-editor" });
  if (editorCommand("read", "editor-created.txt") !== "created-by-editor") {
    throw new Error("Synthetic editor write was not readable through the DocumentsProvider.");
  }
  await waitForHostFile("editor-created.txt", "created-by-editor");
  editorCommand("write", "editor-created.txt", { content: "modified-by-editor" });
  await waitForHostFile("editor-created.txt", "modified-by-editor");
  editorCommand("rename", "editor-created.txt", { target: "editor-renamed.txt" });
  await waitForHostFile("editor-renamed.txt", "modified-by-editor");
  await waitForHostDeletion("editor-created.txt");

  fs.writeFileSync(`${peerHostFolder}/host-created.txt`, "created-by-host", "utf8");
  await scanPeerFolder();
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      if (editorCommand("read", "host-created.txt") === "created-by-host") break;
    } catch {
      // The provider sees the host mutation after the live session applies it.
    }
    await wait(250);
  }
  if (editorCommand("read", "host-created.txt") !== "created-by-host") {
    throw new Error("Synthetic editor did not observe the host-created file.");
  }
  editorCommand("delete", "editor-renamed.txt");
  await waitForHostDeletion("editor-renamed.txt");
  console.log("Separate synthetic editor APK CRUD converged through Syncpeer to host Syncthing and back.");
};

const preparePeerTransferPowerCut = async () => {
  await waitForSessionService(true, 30_000);
  await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
  await wait(1_000);
  console.log("Android headless replica received the large-file index and is ready for abrupt emulator termination.");
};

const prepareConcurrentPlayback = async () => {
  await waitForEditorGrant();
  const deadline = Date.now() + downloadTimeoutMs;
  while (Date.now() < deadline) {
    if (editorCommand("stat", videoFixtureName) === "true") {
      const expected = `${videoFixtureBytes.length}:${createHash("sha256").update(videoFixtureBytes).digest("hex")}`;
      const actual = editorCommand("digest", videoFixtureName);
      if (actual !== expected) throw new Error(`Cached video integrity mismatch: expected ${expected}, got ${actual}`);
      console.log("Cached video SHA-256 verified before decoder baseline.");
      const baseline = editorCommand("decodeVideo", videoFixtureName);
      if (!/^3:\d+$/.test(baseline)) throw new Error("Video decode did not return three frames.");
      console.log("Offline video decode baseline (frames:ms): " + baseline);
      return;
    }
    await wait(500);
  }
  throw new Error("Cached video never became visible to Android media APIs.");
};

const verifyConcurrentPlayback = async () => {
  if (editorCommand("stat", targetLargeFileName) !== "false")
    throw new Error("Concurrent media probe started after the transfer was already committed.");
  const decoded = editorCommand("decodeVideo", videoFixtureName);
  if (!/^3:\d+$/.test(decoded)) throw new Error("Concurrent video frame decode failed: " + decoded);
  if (editorCommand("stat", targetLargeFileName) !== "false")
    throw new Error("Transfer finished before overlap could be verified; increase the fixture size.");
  console.log("Video decoded and sought three frames while background download remained unpublished (frames:ms): " + decoded);
};

/** Hold the SAME proxy descriptor beyond the 90s peer-session grace period. */
const verifySustainedPlayback = async () => {
  const cdp = await launchAndroidApp(true);
  try {
    await waitForEditorGrant();
    const settings = await documentCommand(cdp, { operation: "profileSettings" });
    await documentCommand(cdp, { operation: "saveProfileSettings", settings: {
      ...settings, profile: { ...settings.profile, keepSyncingInBackground: false },
    } });
    if (!await openAndroidConnection(cdp)) throw new Error("Playback grace test could not connect.");
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
      "connected before playback grace", 45_000);
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 20_000);
    const result = editorCommand("holdVideo", videoFixtureName);
    if (!/^\d+:\d+:\d+$/.test(result)) throw new Error("Sustained video probe failed: " + result);
    const [frames, elapsedMs, maxReadMs] = result.split(":").map(Number);
    if (frames < 10 || elapsedMs < 100_000) throw new Error("Sustained video probe was too short.");
    await waitForSessionService(false, 20_000);
    console.log("Same open Android video descriptor survived peer grace expiration (frames:ms:maxReadMs): " + result);
    if (maxReadMs > 3_000) throw new Error("Sustained provider read latency exceeded three seconds.");
  } finally { cdp.close(); }
};

const verifyPeerTransferPowerCut = async (afterPowerCut = true) => {
  const cdp = afterPowerCut ? await launchAndroidAppAfterPowerLoss()
    : await launchAndroidApp(true);
  try {
    await waitForEditorGrant();
    if (!await openAndroidConnection(cdp)) throw new Error("Transfer verification did not connect.");
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 30_000);
    await waitForSessionNotificationText(
      "Peer session connected; selected sync is ready.",
      120_000,
    );
    cdp.close();
    const verificationStarted = performance.now();
    let committedAt = 0, digestMs = 0;
    const deadline = Date.now() + downloadTimeoutMs;
    const expectedDigest = `${targetLargeFileSize}:${fixtureBlobHash()}`;
    let summary = "";
    let lastError = "";
    let seenCommitted = false;
    while (Date.now() < deadline) {
      try {
        // Probe metadata first; opening an uncommitted large file repeatedly
        // can stall the proxy descriptor after an abrupt process restart.
        if (editorCommand("stat", targetLargeFileName) === "true") {
          seenCommitted = true;
          committedAt = performance.now();
          summary = editorCommand("digest", targetLargeFileName);
          digestMs = performance.now() - committedAt;
          if (summary === expectedDigest) break;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        // The provider exposes only committed files, never an interrupted draft.
      }
      await wait(500);
    }
    if (!seenCommitted) console.error("Android transfer: large file never became visible to DocumentsProvider.");
    if (summary !== expectedDigest) {
      throw new Error(`Android transfer integrity mismatch: ${summary || "missing"}` +
        `${lastError ? ` (${lastError})` : ""}`);
    }
    console.log("Android transfer measurement: " + JSON.stringify({
      bytes: targetLargeFileSize, waitForPublicationMs: Math.round(committedAt - verificationStarted),
      providerDigestMs: Math.round(digestMs), providerMiBPerSecond: Number((targetLargeFileSize / 1048576 / (digestMs / 1000)).toFixed(3)),
    }));
    console.log(afterPowerCut
      ? "Headless replica recovered after abrupt emulator termination without a corrupt committed file."
      : "Android large-file transfer SHA-256 verified through DocumentsProvider.");
  } finally {
    try { cdp.close(); } catch { /* The backgrounded WebView may already be detached. */ }
  }
};

const preparePeerEditPowerCut = async () => {
  editorCommand("create", "power-edit.txt");
  editorCommand("write", "power-edit.txt", { content: "durable-before-power-cut" });
  if (editorCommand("read", "power-edit.txt") !== "durable-before-power-cut") {
    throw new Error("Synthetic editor write was not durable before the power cut.");
  }
  console.log("Durable provider edit is ready for abrupt emulator termination.");
};

const verifyPeerEditPowerCut = async () => {
  const cdp = await launchAndroidAppAfterPowerLoss();
  try {
    if (!await openAndroidConnection(cdp)) throw new Error("Power-cut edit recovery did not reconnect.");
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 30_000);
    await waitForSessionNotificationText(
      "Peer session connected; selected sync is ready.",
      120_000,
    );
    cdp.close();
    await waitForHostFile("power-edit.txt", "durable-before-power-cut");
    console.log("Provider edit survived abrupt emulator termination and converged to host Syncthing.");
  } finally {
    try { cdp.close(); } catch { /* The backgrounded WebView may already be detached. */ }
  }
};

const nodeBounds = (node) => {
  const bounds = node.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  return bounds ? {
    x: Math.floor((Number(bounds[1]) + Number(bounds[3])) / 2),
    y: Math.floor((Number(bounds[2]) + Number(bounds[4])) / 2),
  } : null;
};

const notificationBounds = (xml, text, ignoreCase = false) => {
  const nodes = xml.match(/<node\b[^>]*>/g) ?? [];
  for (const node of nodes) {
    const textValue = node.match(/\btext="([^"]*)"/)?.[1];
    if (ignoreCase ? textValue?.toLocaleLowerCase() !== text.toLocaleLowerCase() : textValue !== text) continue;
    return nodeBounds(node);
  }
  return null;
};

const notificationRowBounds = (xml, titles) => {
  const titleIndex = titles
    .map((title) => xml.indexOf(`text="${title}"`))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0];
  if (titleIndex === undefined) return null;
  const rowPattern = /<node\b[^>]*resource-id="com\.android\.systemui:id\/expandableNotificationRow"[^>]*>/g;
  let row = null;
  for (const match of xml.matchAll(rowPattern)) {
    if ((match.index ?? 0) < titleIndex) row = match[0];
  }
  if (!row) return null;
  const bounds = row.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  if (!bounds) return null;
  const rowBounds = {
    left: Number(bounds[1]),
    top: Number(bounds[2]),
    right: Number(bounds[3]),
    bottom: Number(bounds[4]),
  };
  const expandPattern = /<node\b[^>]*resource-id="android:id\/expand_button"[^>]*>/g;
  for (const match of xml.matchAll(expandPattern)) {
    const expandBounds = match[0].match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!expandBounds) continue;
    const x = Math.floor((Number(expandBounds[1]) + Number(expandBounds[3])) / 2);
    const y = Math.floor((Number(expandBounds[2]) + Number(expandBounds[4])) / 2);
    if (
      x >= rowBounds.left && x <= rowBounds.right &&
      y >= rowBounds.top && y <= rowBounds.bottom
    ) {
      return { x, y };
    }
  }
  return {
    x: Math.floor((rowBounds.left + rowBounds.right) / 2),
    y: Math.floor((rowBounds.top + rowBounds.bottom) / 2),
  };
};

const waitForNotificationBounds = async (text, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  runAdb(["shell", "cmd", "statusbar", "expand-notifications"]);
  let expanded = false;
  while (Date.now() < deadline) {
    const xml = await captureUiHierarchy("/sdcard/syncpeer-notifications.xml");
    const bounds = notificationBounds(xml, text);
    if (bounds) return bounds;
    if (!expanded) {
      const notificationRow = notificationRowBounds(xml, [
        "Syncpeer download",
        "Syncpeer transfer",
        "Syncpeer transfers",
      ]);
      if (notificationRow) {
        runAdb(["shell", "input", "tap", String(notificationRow.x), String(notificationRow.y)]);
        expanded = true;
      }
    }
    await wait(250);
  }
  throw new Error(`Android notification was not visible: ${text}`);
};

const tapNotification = async (text) => {
  try {
    const bounds = await waitForNotificationBounds(text);
    runAdb(["shell", "input", "tap", String(bounds.x), String(bounds.y)]);
    await wait(1_000);
    await assertForeground();
  } finally {
    runAdb(["shell", "cmd", "statusbar", "collapse"]);
  }
};

const appNotificationRecords = () => {
  const dump = runAdb(["shell", "dumpsys", "notification", "--noredact"]);
  const records = dump.split(/\n(?=\s{4}NotificationRecord\()/)
    .filter((record) => record.includes(`pkg=${packageName}`));
  return {
    dump,
    records,
    sessionRecords: records.filter((record) =>
      /\bid=22068\b/.test(record) || record.includes("channel=syncpeer-session-v1")),
    transferRecords: records.filter((record) =>
      /\bid=(11001|11002|22067)\b/.test(record) || record.includes("channel=syncpeer-transfers"),
    ),
  };
};

const notificationTextValues = (records) => records.flatMap(record => record.split("\n")
  .filter(line => line.includes("android.text="))
  .map(line => line.slice(line.indexOf("android.text=") + "android.text=".length).trim()));

const normalizeNotificationText = (value) =>
  String(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const waitForSessionNotificationText = async (text, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  const wanted = normalizeNotificationText(text);
  let count = 0;
  let lastRecords = [];
  let transientDumpsysErrors = 0;
  while (Date.now() < deadline) {
    let records;
    try {
      records = appNotificationRecords().sessionRecords;
    } catch (error) {
      // Dumpsys occasionally fails on busy cold-boot emulators despite the
      // authenticated service running. A failed probe is not a missing notice;
      // keep the existing deadline and fail with evidence if it persists.
      transientDumpsysErrors++;
      if (transientDumpsysErrors === 1) {
        console.warn(`Android notification diagnostic temporarily unavailable: ${String(error)}`);
      }
      await wait(1000);
      continue;
    }
    lastRecords = records;
    count = records.length;
    if (notificationTextValues(records).some(value =>
      normalizeNotificationText(value).includes(wanted)) ||
      records.some(record => normalizeNotificationText(record).includes(wanted))) return;
    // A connected session can immediately replace the ready notice after its
    // first favorite pass; the file convergence checks below still gate success.
    if (wanted === normalizeNotificationText("Peer session connected; selected sync is ready.") &&
      notificationTextValues(records).some(value =>
        normalizeNotificationText(value).includes("selected files need attention in syncpeer"))) return;
    await wait(250);
  }
  const knownStates = ["Preparing selected folders", "Waiting for a network connection",
    "Waiting for an unmetered network", "Waiting for normal power mode"];
  const state = knownStates.find(value => lastRecords.some(record => record.includes(value))) ?? "other";
  const detail = notificationTextValues(lastRecords)
    .slice(0, 1)
    .map(value => value
      .replace(/[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}/g, "[device]")
      .replace(/(?:\/[A-Za-z0-9_.-]+)+/g, "[path]")
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[address]")
      .replaceAll(targetFolderPassword, "[folder credential]")
      .slice(0, 180))[0] ?? "unavailable";
  const normalized = notificationTextValues(lastRecords).map(normalizeNotificationText).slice(0, 3);
  throw new Error(`Expected the connected background-session notification; found ${count}, state=${state}, ` +
    `wanted=${JSON.stringify(wanted)}, normalized=${JSON.stringify(normalized)}, detail=${detail}, transientDumpsysErrors=${transientDumpsysErrors}.`);
};

const clearTransferNotifications = async (cdp) => {
  stopTransferService();
  try {
    await tauriInvoke(cdp, "plugin:notification|remove_active", {
      notifications: [{ id: 11001 }, { id: 11002 }, { id: 22067 }],
    });
  } catch {
    // Older builds may not expose the notification plugin command to CDP.
  }
  await wait(500);
};

const waitForActiveTransferNotification = async (timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  let latest = { dump: "", records: [], transferRecords: [] };
  while (Date.now() < deadline) {
    latest = appNotificationRecords();
    if (
      latest.transferRecords.length === 1 &&
      /\b\d{1,3}%/.test(latest.transferRecords[0])
    ) {
      return latest;
    }
    await wait(250);
  }
  const summary = latest.transferRecords
    .map((record) => record.split("\n")[0])
    .join(" | ");
  throw new Error(
    `Expected one active Android transfer notification with a percentage, found ` +
    `${latest.transferRecords.length}: ${summary}`,
  );
};

const waitForTransferNotificationText = async (texts, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  let latest = { transferRecords: [] };
  while (Date.now() < deadline) {
    latest = appNotificationRecords();
    const matching = latest.transferRecords.filter((record) =>
      texts.every((text) => record.includes(text)),
    );
    if (matching.length > 0) {
      // API 29 can briefly expose the foreground-service notification and its
      // replacement as separate dump records while Android drains the queue.
      return matching[matching.length - 1];
    }
    await wait(250);
  }
  throw new Error(
    `Expected a transfer notification containing ${texts.join(", ")}; ` +
    `found ${latest.transferRecords.length}.`,
  );
};

const waitForNoTransferNotification = async (timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (appNotificationRecords().transferRecords.length === 0) return;
    await wait(250);
  }
  throw new Error("Android transfer notification remained visible after cancellation.");
};

const runAndroidDownloadNotificationRegression = async () => {
  let cdp = await launchAndroidApp(true);
  try {
    if (!await openAndroidConnection(cdp)) {
      throw new Error("Download notification test could not connect to the remote test server.");
    }
    await clearTransferNotifications(cdp);
    await startAndroidBlobDownload(cdp, false);
    await waitForTransferOwner(true, 15_000);
    const notificationState = await waitForActiveTransferNotification(
      Math.min(downloadTimeoutMs, 60_000),
    );
    const channelStart = notificationState.dump.indexOf("NotificationChannel{mId='syncpeer-transfers");
    const channelEnd = notificationState.dump.indexOf("}", channelStart);
    const channel = notificationState.dump.slice(channelStart, channelEnd + 1);
    if (!channel.includes("mVibrationEnabled=false")) {
      throw new Error("Android transfer notification channel still enables vibration.");
    }

    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await wait(500);
    const cancelBounds = await waitForNotificationBounds("Cancel");
    runAdb(["shell", "input", "tap", String(cancelBounds.x), String(cancelBounds.y)]);
    await assertForeground();
    await waitForTransferRuntime(false, downloadTimeoutMs);
    await waitForNoTransferNotification();
    const cancelledSummary = await cachedFileSummary(cdp, targetLargeFileName);
    if (cancelledSummary.found) {
      throw new Error(`Notification cancellation left a cached blob: ${JSON.stringify(cancelledSummary)}`);
    }
  } finally {
    cdp.close();
    stopTransferService();
  }

  // Keep notification cancellation and in-app cancellation independent. The
  // notification action can resume an existing WebView whose rejected
  // download promise is still unwinding after the native transfer has stopped.
  cdp = await launchAndroidApp(true);
  try {
    if (!await openAndroidConnection(cdp)) {
      throw new Error("In-app download cancellation test could not connect to the remote test server.");
    }
    await clearTransferNotifications(cdp);
    await startAndroidBlobDownload(cdp, false);
    if (!await clickUiCancelDownload(cdp, targetLargeFileName)) {
      throw new Error("Android UI did not expose a cancel control for the active download.");
    }
    await waitForUiCondition(
      cdp,
      `(() => {
        const text = document.body?.innerText || "";
        return text.includes(${JSON.stringify(`Download cancelled: ${targetLargeFileName}`)});
      })()`,
      "cancelled Android UI download",
      30_000,
    );
    await waitForTransferRuntime(false, downloadTimeoutMs);
    await waitForNoTransferNotification();
    const cancelledSummary = await cachedFileSummary(cdp, targetLargeFileName);
    if (cancelledSummary.found) {
      throw new Error(`In-app cancellation left a cached blob: ${JSON.stringify(cancelledSummary)}`);
    }
    console.log("Android download notification and cancellation regression passed.");
  } finally {
    cdp.close();
    stopTransferService();
  }
};

const runUserInitiatedTransferLifecycle = async (cdp) => {
  await tauriInvoke(cdp, "syncpeer_android_start_transfer_service", {
    request: { label: "Android UIDT E2E transfer" },
  });
  const scheduledState = await waitForTransferOwner(true, 15_000);
  await tauriInvoke(cdp, "syncpeer_android_update_transfer_notification", {
    request: {
      title: "Syncpeer download",
      body: "fixture.bin: 37%",
      progress: 37,
      ongoing: true,
      cancellable: true,
    },
  });
  await waitForTransferNotificationText(["Syncpeer download", "fixture.bin: 37%"]);
  await tauriInvoke(cdp, "syncpeer_android_update_transfer_notification", {
    request: {
      title: "Syncpeer transfers",
      body: "2 active · 1 download · 1 upload",
      progress: 25,
      ongoing: true,
      cancellable: true,
    },
  });
  await waitForTransferNotificationText(["Syncpeer transfers", "2 active"]);
  runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
  await wait(1_000);
  const backgroundState = await waitForTransferOwner(true, 15_000);
  if (usesUserInitiatedTransferJob() && !transferJobServiceRunning()) {
    throw new Error(`UIDT JobService is not running: ${transferJobServiceComponent}`);
  }
  if (!usesUserInitiatedTransferJob() && !transferForegroundServiceRunning()) {
    throw new Error(`Foreground transfer service is not running: ${transferServiceComponent}`);
  }
  const notificationDump = runAdb(["shell", "dumpsys", "notification", "--noredact"]);
  if (!notificationDump.includes("syncpeer-transfers")) {
    throw new Error("UIDT transfer notification channel was not created.");
  }
  console.log(
    `Android transfer owner stayed active in background; ` +
    `service=${usesUserInitiatedTransferJob() ? transferJobServiceComponent : transferServiceComponent}, ` +
    `states=${scheduledState}/${backgroundState}, notification channel present: true`,
  );

  await tapNotification("Syncpeer transfers");
  console.log("Android UIDT notification tap returned to the app.");

  await tauriInvoke(cdp, "syncpeer_android_stop_transfer_service");
  await waitForTransferOwner(false);
  await tauriInvoke(cdp, "syncpeer_android_update_transfer_notification", {
    request: {
      title: "Syncpeer transfers complete",
      body: "2 transfers completed",
      progress: 100,
      ongoing: false,
      cancellable: false,
    },
  });
  await waitForTransferNotificationText(["Syncpeer transfers complete", "2 transfers completed"]);
  await clearTransferNotifications(cdp);
};

const packagePid = () => {
  try {
    return runAdb(["shell", "pidof", packageName]).trim();
  } catch {
    return "";
  }
};

const waitForPackageStopped = async (timeout = 10_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!packagePid()) return;
    await wait(250);
  }
  throw new Error(`Android package did not stop after force-stop: ${packageName}`);
};

const launchAndroidApp = async (forceStop = false) => {
  if (forceStop) {
    runAdb(["shell", "am", "force-stop", packageName]);
    await waitForPackageStopped();
  }
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await wait(1_000);
  await assertForeground();
  return connectCdp();
};
/** After an abrupt emulator kill, a restored task can expose no live WebView.
 * Retry once from a force-stopped process instead of treating that harness
 * state as a failed recovery; the service and durable files are still tested. */
const launchAndroidAppAfterPowerLoss = async () => {
  try {
    return await launchAndroidApp();
  } catch {
    console.log("Android WebView did not reattach after power loss; relaunching the explicit Activity.");
    runAdb(["shell", "am", "force-stop", packageName]);
    await waitForPackageStopped();
    // After an abrupt emulator shutdown the input/monkey framework may still
    // be unavailable even when PackageManager and the app are ready. Launch
    // the known debug Activity directly instead of relying on monkey twice.
    const packagePath = runAdb(["shell", "pm", "path", packageName]).trim();
    if (!packagePath.startsWith("package:")) {
      throw new Error("Android package disappeared across the emulator power cut.");
    }
    runAdb(["shell", "am", "start", "-W", "-n", `${packageName}/.MainActivity`], 60_000);
    await assertForeground();
    return connectCdp();
  }
};

const runLegacyAndroidSmoke = async () => {
  if (androidSdkVersion() >= 26) throw new Error("Legacy smoke requires Android API below 26.");
  runAdb(["shell", "am", "force-stop", packageName]);
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await assertForeground();
  const dumpPath = "/sdcard/syncpeer-legacy-smoke.xml";
  let hierarchy;
  try {
    runAdb(["shell", "uiautomator", "dump", dumpPath], 30_000);
    hierarchy = runAdb(["shell", "cat", dumpPath]);
  } finally {
    runAdb(["shell", "rm", "-f", dumpPath]);
  }
  if (!hierarchy.includes("Android 8 or newer")) {
    const visibleText = [...hierarchy.matchAll(/text="([^"]*)"/g)]
      .map(match => match[1]).filter(text => /Syncpeer|Android/.test(text)).slice(0, 3);
    throw new Error("API 24 did not show its clear unsupported-version message: " +
      JSON.stringify(visibleText));
  }
  console.log("API 24 installed and started with a clear Android 8+ document-service requirement.");
};

const grantNotificationPermission = () => {
  if (androidSdkVersion() < 33) return;
  runAdb(["shell", "pm", "grant", packageName, "android.permission.POST_NOTIFICATIONS"]);
};

const setAirplaneMode = (enabled) => {
  if (androidSdkVersion() >= 29) {
    runAdb(["shell", "cmd", "connectivity", "airplane-mode", enabled ? "enable" : "disable"]);
    return;
  }
  // Android 8/9 emulators have no `cmd connectivity airplane-mode`; disable the
  // active transports and set the legacy airplane-mode flag instead. Wi-Fi may
  // already be off, so only the mobile-data transition is mandatory.
  runAdb(["shell", "svc", "data", enabled ? "disable" : "enable"]);
  for (const args of [
    ["shell", "svc", "wifi", enabled ? "disable" : "enable"],
    ["shell", "settings", "put", "global", "airplane_mode_on", enabled ? "1" : "0"],
  ]) {
    try { runAdb(args); } catch { /* The transport may already be in that state. */ }
  }
};

const verifyOfflineEditorAfterColdStart = () => {
  const existing = "synthetic-offline-existing.txt";
  const created = "synthetic-offline-created.txt";
  const video = "synthetic-provider-video.MP4";
  const renamedVideo = "synthetic-provider-video.webm";
  const unknown = "synthetic-provider-unknown.syncpeerfixture";
  const fixtures = [existing, created, video, renamedVideo, unknown];
  const assertMime = (name, expected) => {
    const actual = editorCommand("mimeTypes", name);
    if (actual !== Array(3).fill(expected).join("|")) {
      throw new Error(`Android document MIME mismatch for ${name}: ${actual}; expected ${expected} in listing, stat, and getType.`);
    }
  };
  let airplaneMode = false;
  try {
    for (const name of fixtures) {
      if (editorCommand("stat", name) === "true") editorCommand("delete", name);
    }
    editorCommand("create", existing);
    editorCommand("write", existing, { content: "available-before-disconnect" });
    editorCommand("create", video, { mimeType: "video/mp4" });
    editorCommand("create", unknown);
    assertMime(existing, "text/plain");
    assertMime(video, "video/mp4");
    assertMime(unknown, "application/octet-stream");
    editorCommand("rename", video, { target: renamedVideo });
    assertMime(renamedVideo, "video/webm");
    setAirplaneMode(true);
    airplaneMode = true;
    runAdb(["shell", "am", "force-stop", packageName]);
    runAdb(["shell", "am", "force-stop", editorPackage]);
    if (!editorCommand("status")) throw new Error("Offline editor lost its SAF grant.");
    assertMime(renamedVideo, "video/webm");
    if (editorCommand("read", existing) !== "available-before-disconnect") {
      throw new Error("Cold-started DocumentsProvider could not read an existing file offline.");
    }
    editorCommand("write", existing, { content: "offline-modified" });
    if (editorCommand("read", existing) !== "offline-modified") {
      throw new Error("Cold-started DocumentsProvider could not modify an offline file.");
    }
    editorCommand("create", created);
    editorCommand("write", created, { content: "offline-created" });
    if (editorCommand("read", created) !== "offline-created") {
      throw new Error("Cold-started DocumentsProvider could not read a new offline file.");
    }
    editorCommand("delete", created);
    if (editorCommand("stat", created) !== "false") throw new Error("Offline editor could not delete its test file.");
  } finally {
    if (airplaneMode) setAirplaneMode(false);
    for (const name of fixtures) {
      try { if (editorCommand("stat", name) === "true") editorCommand("delete", name); }
      catch { /* The test error above remains the primary failure. */ }
    }
  }
  console.log("Cold-started DocumentsProvider passed separate-APK offline CRUD and MIME type queries.");
};

// Exercise real DocumentsUI navigation, not just successful intent dispatch.
const expectNativeDirectory = async (fileName) => {
  const deadline = Date.now() + 30_000;
  let xml = "";
  while (Date.now() < deadline) {
    xml = await captureUiHierarchy("/sdcard/syncpeer-open-local.xml");
    if (recoverEmulatorAnr(xml)) { await wait(500); continue; }
    if (/package="[^"]*documentsui"/i.test(xml) && hierarchyTextBounds(xml, fileName)) {
      runAdb(["shell", "am", "start", "-n", `${packageName}/.MainActivity`]);
      await assertForeground();
      return;
    }
    await wait(500);
  }
  throw new Error("Native directory did not contain " + fileName + ": " +
    JSON.stringify([...xml.matchAll(/text="([^"]+)"/g)].map(match => match[1]).slice(0, 30)));
};
const verifyOpenLocal = async (cdp) => {
  const status = await documentCommand(cdp, { operation: "status" });
  const folder = status.folders.find(value => value.id === targetFolderId && value.downloads);
  if (!folder?.storageId) throw new Error("Open Local requires attached storage.");
  const rootId = encodeDocumentId(folder.id, "");
  const suffix = Date.now().toString(36);
  const rootFile = `root-open-local-${suffix}.txt`, nestedFile = `nested-open-local-${suffix}.txt`;
  const dirName = `open-local-parent-${suffix}`;
  const directory = await documentCommand(cdp, { operation: "create", id: rootId, name: dirName, directory: true });
  await documentCommand(cdp, { operation: "create", id: rootId, name: rootFile, directory: false });
  await documentCommand(cdp, { operation: "create", id: directory.id, name: nestedFile, directory: false });
  console.log("Open Local fixture created.");
  // Rehydrate the real folder UI from the encrypted registration and cache.
  const browser = await launchAndroidApp(true);
  try {
    await waitForUiCondition(browser, '!!document.querySelector("[data-testid=tab-folders]")', "restored main UI", 60_000);
    await clickUiTestId(browser, "tab-folders");
    await waitForUiCondition(browser, `!!document.querySelector(${JSON.stringify(`[data-testid="folder-root-${targetFolderId}"]`)})`, "local shared folder");
    if (await browser.evaluate('!!document.querySelector("[data-testid=folder-root-back]")')) {
      await clickUiTestId(browser, "folder-root-back");
    }
    await waitForUiCondition(browser, '!!document.querySelector("[data-testid=new-folder]") && !document.querySelector(".breadcrumbs")', "clean shared-folder overview");
    await clickUiTestId(browser, `folder-root-${targetFolderId}`);
    await waitForUiCondition(browser, `!!document.querySelector(${JSON.stringify(`[data-testid="folder-entry-${rootFile}"]`)}) && !document.querySelector("[data-testid=new-folder]")`, "shared-folder contents");
    if (await browser.evaluate('!!document.querySelector("[data-testid=folder-name-filter]")')) throw new Error("Filters should be collapsed.");
    await clickUiTestId(browser, "folder-filter-toggle");
    await waitForUiCondition(browser, '!!document.querySelector("[data-testid=folder-name-filter]") && !!document.querySelector("[data-testid=folder-sort-mode]")', "expanded filters");
    await clickUiTestId(browser, "folder-filter-toggle");
    await waitForUiCondition(browser, '!document.querySelector("[data-testid=folder-name-filter]")', "collapsed filters");
    const openLocal = async name => {
      const ready = '[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Open Local" && !b.disabled)';
      await waitForUiCondition(browser, ready, "enabled Open Local");
      await browser.evaluate('[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Open Local").click()');
      await expectNativeDirectory(name);
    };
    await openLocal(rootFile);
    await clickUiTestId(browser, `folder-entry-${dirName}`);
    await waitForUiCondition(browser, `!!document.querySelector(${JSON.stringify(`[data-testid="folder-entry-${dirName}/${nestedFile}"]`)})`, "nested local folder contents");
    await openLocal(nestedFile);
    console.log("Android Open Local buttons opened exact root and nested directory; folder toolbar and filters passed.");
  } finally { browser.close(); }
};

// Local-only acceptance: no remote peer or real documents are needed.
const runProviderHeaderSmoke = async () => {
  if (runAdb(["shell", "getprop", "ro.kernel.qemu"]).trim() !== "1") {
    throw new Error("Provider/header acceptance requires a disposable emulator.");
  }
  runAdb(["logcat", "-c"]);
  const cdp = await launchAndroidApp(true);
  try {
    await waitForUiCondition(cdp,
      'Boolean(document.querySelector("[data-testid=device-name-onboarding], [data-testid=tab-folders]"))',
      "device name or main UI");
    await completeAndroidDeviceNaming(cdp, "Provider MIME test device");
    await ensurePeerDocumentVault(cdp);
    await documentCommand(cdp, { operation: "register", id: targetFolderId,
      label: targetFolderTitle, password: "synthetic-provider-password" });
    await documentCommand(cdp, { operation: "attachDownloads", id: targetFolderId });
    await clickUiTestId(cdp, "tab-folders");
    if (await cdp.evaluate(`Boolean(document.querySelector("[data-testid=tab-pim]"))`)) {
      throw new Error("The PIM tab must remain hidden for 0.7.0.");
    }
    const startupErrors = runAdb(["logcat", "-d"]);
    if (/plugin:notification\|is_permission_granted[^\n]*not allowed by ACL/i.test(startupErrors)) {
      throw new Error("The generic Android notification plugin still triggers an unauthorized startup request.");
    }
    console.log("PIM release visibility and startup notification ACL checks passed.");
    try {
      await cdp.evaluate(`(() => {
        if (!window.__syncpeerSetDownloadProgress) throw new Error("Missing transfer test hook.");
        window.__syncpeerSetDownloadProgress(${JSON.stringify(targetFolderId)}, "video.MP4", "64%", 64);
        return true;
      })()`);
      await waitForUiCondition(cdp,
        'document.querySelector("[data-testid=header-transfer] [role=progressbar]")?.getAttribute("aria-valuenow") === "64"',
        "header transfer progress");
      const geometry = await cdp.evaluate(`(() => {
        const transfer = document.querySelector("[data-testid=header-transfer]");
        const header = transfer?.closest("header");
        const content = document.querySelector("[data-testid=app-content]");
        const nav = document.querySelector(".bottom-tabs");
        if (!header || !content || !nav) throw new Error("Missing layout elements.");
        const top = header.getBoundingClientRect().top;
        const noOverlap = header.getBoundingClientRect().bottom <= content.getBoundingClientRect().top + 1 &&
          content.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top + 1;
        content.scrollTop = content.scrollHeight;
        return { noOverlap, headerFixed: top === header.getBoundingClientRect().top,
          bottomReachable: content.scrollHeight - content.clientHeight - content.scrollTop <= 1 };
      })()`);
      if (!Object.values(geometry).every(Boolean)) throw new Error("Header layout: " + JSON.stringify(geometry));
      console.log("Android persistent transfer header passed layout checks.");
    } finally {
      await cdp.evaluate("window.__syncpeerClearDownloadProgress?.()");
    }
    await verifyOpenLocal(cdp);
  } catch (error) {
    console.error(runAdb(["logcat", "-d", "-t", "1500"]).split("\n")
      .filter(line => /DocumentsUI|DocumentsProvider|SyncpeerRuntime|FATAL EXCEPTION|DocumentRuntime/i.test(line)).slice(-60).join("\n"));
    throw error;
  } finally { cdp.close(); }
  await grantEditorFolder();
  await waitForEditorGrant();
  verifyOfflineEditorAfterColdStart();
};


const setDeviceIdle = (enabled) => {
  runAdb(["shell", "cmd", "deviceidle", enabled ? "force-idle" : "unforce", ...(enabled ? ["deep"] : [])]);
};

const supportsDeviceIdleControl = () => {
  try {
    setDeviceIdle(true);
    setDeviceIdle(false);
    return true;
  } catch {
    try {
      setDeviceIdle(false);
    } catch {
      // Cleanup is best-effort after an unsupported capability probe.
    }
    return false;
  }
};

const cachedFileSummary = async (cdp, relativePath) => {
  const records = await tauriInvoke(cdp, "syncpeer_list_cached_files", undefined, 60_000);
  const record = records.find((candidate) => candidate.path === relativePath);
  if (!record) return { found: false };
  if (!record.localPath) return { found: true, size: record.sizeBytes, sha256: null };
  const values = await tauriInvoke(cdp, "syncpeer_read_binary_file", {
    request: { path: record.localPath },
  }, 60_000);
  const bytes = Buffer.from(values);
  return {
    found: true,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

const fixtureBlobHash = () => {
  const hash = createHash("sha256");
  const chunkSize = 1024 * 1024;
  for (let offset = 0; offset < targetLargeFileSize; offset += chunkSize) {
    const chunk = Buffer.alloc(Math.min(chunkSize, targetLargeFileSize - offset));
    for (let index = 0; index < chunk.length; index += 1) chunk[index] = (offset + index) % 251;
    hash.update(chunk);
  }
  return hash.digest("hex");
};

const setAndroidAutomaticConnectionPaused = async (cdp, paused) => {
  await openAndroidSettingsSection(cdp, "appearance");
  const expertEnabled = await cdp.evaluate(
    'document.querySelector("[data-testid=expert-view]")?.checked === true',
  );
  if (!expertEnabled) await clickUiTestId(cdp, "expert-view");
  await closeAndroidSettings(cdp);
  const detailsExpanded = await cdp.evaluate(
    'document.querySelector("[data-testid=connection-status-toggle]")?.getAttribute("aria-expanded") === "true"',
  );
  if (!detailsExpanded) await clickUiTestId(cdp, "connection-status-toggle");
  const desiredLabel = paused ? "Resume automatic connection" : "Pause automatic connection";
  const actionLabel = paused ? "Pause automatic connection" : "Resume automatic connection";
  await waitForUiCondition(cdp, `(() => {
    const button = document.querySelector("[data-testid=expert-connection-control]");
    const label = button?.textContent?.trim() || "";
    if (label === ${JSON.stringify(desiredLabel)}) return true;
    if (label === ${JSON.stringify(actionLabel)} && button instanceof HTMLButtonElement) button.click();
    return false;
  })()`, `${paused ? "pausing" : "resuming"} automatic connection`, 30_000);
};

const completeAndroidDeviceNaming = async (cdp, name) => {
  const screen = "[data-testid='device-name-onboarding']";
  const visible = await cdp.evaluate(
    `document.querySelector(${JSON.stringify(screen)}) !== null`,
  );
  if (!visible) return false;
  const submitted = await cdp.evaluate(`(() => {
    const input = document.querySelector("[data-testid='local-name-entry']");
    const button = document.querySelector("[data-testid='save-local-device-name']");
    if (!(input instanceof HTMLInputElement) || !(button instanceof HTMLButtonElement)) return false;
    input.value = ${JSON.stringify(name)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    button.click();
    return true;
  })()`);
  if (!submitted) throw new Error("Device name could not be entered in the Android WebView.");
  await waitForUiCondition(cdp,
    `document.querySelector(${JSON.stringify(screen)}) === null &&
      document.querySelector("[data-testid='tab-devices']")?.classList.contains("active") === true`,
    "name submission opens the Devices tab", 10_000);
  return true;
};

const readNativeSessionMilestones = async cdp => {
  const call = request => tauriInvoke(cdp, "syncpeer_android_diagnostic_logs", { request });
  const { runs } = await call({ operation: "list" });
  const selected = [...(runs ?? [])].sort((a, b) => b.lastEventAtMs - a.lastEventAtMs).slice(0, 3);
  const results = [];
  for (const run of selected) {
    const { items } = await call({ operation: "recentNative", runId: run.runId, limit: 250 });
    const events = (items ?? []).filter(item =>
      /^(native\.(session|peer)|core\.(relay|incoming|session|discovery)|client\.session)\./.test(item.event))
      .map(item => {
        let details = {};
        try { details = typeof item.details === "string" ? JSON.parse(item.details) : item.details ?? {}; }
        catch { /* Native journal metadata is best-effort; never expose its raw value. */ }
        const category = details?.category;
        return { event: item.event,
          ...(typeof category === "string" && /^[a-z]{2,22}$/.test(category) ? { category } : {}) };
      }).slice(-100);
    results.push(events);
  }
  return results;
};

const awaitAndroidConnection = async (cdp) => {
  const deadline = Date.now() + connectionTimeoutMs;
  let lastError = "";
  let relayPoll = 0;
  while (Date.now() < deadline) {
    const state = await observeCdp(cdp, `(() => ({
      label: document.querySelector("[data-testid=connection-status]")?.textContent?.trim() || "",
      error: document.querySelector("p.error")?.textContent?.trim() || "",
    }))()`);
    if (state?.label === "Connected") return true;
    if (state?.error) lastError = state.error;
    if (relayPoolUrl && relayPoll++ % 2 === 0) {
      const relayState = await observeCdp(cdp, `(() => ({
        mode: document.querySelector("[data-testid=connection-discovery-mode]")?.value ?? "hidden",
        fallback: document.querySelector("[data-testid=connection-relay-fallback]")?.checked ?? null,
        paused: document.querySelector("[data-testid=expert-connection-control]")?.textContent?.trim() ?? "",
        recentEvents: window.__syncpeerStateProbe?.()?.syncTrace?.slice(-12).map(item => item.event) ?? [],
      }))()`).catch(() => ({ unavailable: true }));
      console.log("Android relay wait (non-sensitive):", JSON.stringify(relayState));
    }
    await wait(10_000);
  }
  const state = await readAndroidFolderState(cdp);
  // Only event names and fixed diagnostic categories leave the encrypted
  // Android journal; never export peer IDs, network endpoints or payloads.
  const native = await readNativeSessionMilestones(cdp).catch(() => []);
  const events = await readAndroidSessionEvents(cdp);
  throw new Error("Timed out waiting for Android UI connection approval: " +
    JSON.stringify({ ...state, lastError, events, native }));
};

const openAndroidConnection = async (cdp) => {
  if (!serverDeviceId) {
    console.log("Android network UI workflow skipped: no server device ID configured.");
    return false;
  }
  await tauriInvoke(cdp, "syncpeer_get_default_device_id");
  console.log("Android E2E client identity ready.");
  await waitForUiCondition(cdp,
    'document.querySelector("[data-testid=device-name-onboarding]") !== null || document.querySelector("[data-testid=tab-devices]") !== null',
    "device naming or Devices tab", 30_000);
  await completeAndroidDeviceNaming(cdp, "Android E2E device");
  await waitForUiCondition(cdp, 'document.querySelector("[data-testid=tab-devices]") !== null', "device tab", 30_000);
  await clickUiTestId(cdp, "tab-devices");
  await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=open-add-device]")', "encrypted peer state restored", 90_000);
  const initiallyConnected = await cdp.evaluate('document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"');
  await openAndroidSettingsSection(cdp, "network");
  // Add Device connects immediately. Configure the pinned server before
  // adding a device, rather than racing an old default-server attempt.
  // Only an existing active session needs an explicit disconnect; pausing a
  // fresh session here used to abort its first legitimate connect attempt.
  const peerSaved = await cdp.evaluate(
    `Array.from(document.querySelectorAll('[data-testid="connection-saved-device"] option'))` +
    `.some(option => option.value === ${JSON.stringify(serverDeviceId)})`,
  );
  if (relayPoolUrl) {
    const configured = await cdp.evaluate(`(() => {
      const setter = window.__syncpeerSetRelayPoolUrl;
      if (typeof setter !== "function") return false;
      setter(${JSON.stringify(relayPoolUrl)});
      return true;
    })()`);
    if (!configured) throw new Error("Android E2E relay-pool override is unavailable.");
  }
  const storedSettings = await cdp.evaluate(`(() => ({
    mode: document.querySelector("[data-testid=connection-discovery-mode]")?.value,
    server: document.querySelector("[data-testid=connection-discovery-server]")?.value,
    host: document.querySelector("[data-testid=connection-host]")?.value,
    port: document.querySelector("[data-testid=connection-port]")?.value,
    listenPort: document.querySelector("[data-testid=connection-listen-port]")?.value,
    remoteId: document.querySelector("[data-testid=connection-remote-id]")?.value,
  }))()`);
  const restoredTarget = peerSaved && !relayPoolUrl &&
    storedSettings.mode === discoveryMode &&
    normalizeDeviceId(storedSettings.remoteId ?? "") === normalizeDeviceId(serverDeviceId) &&
    (!discoveryServer || storedSettings.server === discoveryServer) &&
    Number(storedSettings.listenPort) === Number(androidListenPort) &&
    (discoveryMode !== "direct" ||
      (storedSettings.host === directHost && Number(storedSettings.port) === Number(directPort)));
  if (restoredTarget) {
    // A power-cut restart must resume from persisted settings. Re-applying
    // unchanged controls here would create synthetic disconnect/cancel races.
    await setAndroidAutomaticConnectionPaused(cdp, false);
    return await awaitAndroidConnection(cdp);
  }
  if (initiallyConnected || peerSaved) {
    // A saved peer may already be reconnecting even when the status is not yet
    // "Connected". Pause that automatic attempt before modifying its transport
    // controls, otherwise the old attempt's abort races the new session.
    await setAndroidAutomaticConnectionPaused(cdp, true);
    await openAndroidSettingsSection(cdp, "network");
  }
  // Direct mode also requires an explicitly saved peer; entering the ID alone
  // does not authorize auto-connection under the current peer policy.
  if (peerSaved) await setUiValue(cdp, "connection-saved-device", "");
  await setUiValue(cdp, "connection-discovery-mode", discoveryMode);
  if (discoveryMode !== "direct") {
    const host = await cdp.evaluate(
      'document.querySelector("[data-testid=connection-host]")?.value ?? ""',
    );
    if (host !== "") throw new Error("Automatic discovery E2E must not use a fixed host.");
  }
  await setUiValue(cdp, "connection-timeout", String(connectionTimeoutMs));
  await setUiValue(cdp, "connection-listen-port", androidListenPort);
  if (discoveryMode === "direct") {
    await setUiValue(cdp, "connection-host", directHost);
    await setUiValue(cdp, "connection-port", directPort);
  }
  if (discoveryServer) {
    await setUiValue(cdp, "connection-discovery-server", discoveryServer);
  }
  await setUiValue(cdp, "connection-remote-id", serverDeviceId);
  await waitForUiCondition(
    cdp,
    `document.querySelector("[data-testid=connection-remote-id]")?.value === ${JSON.stringify(serverDeviceId)}`,
    "persisting Android server device ID",
    5_000,
  );
  if (!peerSaved) {
    await openAndroidAddDevice(cdp);
    const added = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll("button")]
        .find(element => element.textContent?.trim() === "Add Device");
      const panel = button?.closest("section");
      const input = panel?.querySelector('input[type="text"]');
      if (!(input instanceof HTMLInputElement) || !(button instanceof HTMLButtonElement)) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, ${JSON.stringify(serverDeviceId)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      button.click();
      return true;
    })()`);
    if (!added) throw new Error("Android UI could not save the managed Syncthing peer.");
    await openAndroidSettingsSection(cdp, "network");
    // Saving a new peer selects automatic discovery. Restore whichever transport
    // this scenario requested, not only direct mode (the relay test uses global).
    await setUiValue(cdp, "connection-discovery-mode", discoveryMode);
    if (discoveryMode === "direct") {
      await setUiValue(cdp, "connection-host", directHost);
      await setUiValue(cdp, "connection-port", directPort);
    }
  }
  if (relayPoolUrl) {
    // The saved-peer selector and Add Device can replace connection settings.
    // Install the opt-in relay pool override only after those operations, and
    // explicitly require relay fallback for this global-discovery fixture.
    const relayState = await cdp.evaluate(`(() => {
      const fallback = document.querySelector("[data-testid=connection-relay-fallback]");
      if (!(fallback instanceof HTMLInputElement)) return { ready: false };
      if (!fallback.checked) fallback.click();
      const setter = window.__syncpeerSetRelayPoolUrl;
      if (typeof setter !== "function") return { ready: false };
      setter(${JSON.stringify(relayPoolUrl)});
      return {
        ready: fallback.checked,
        mode: document.querySelector("[data-testid=connection-discovery-mode]")?.value,
        fallback: fallback.checked,
      };
    })()`);
    if (!relayState?.ready || relayState.mode !== discoveryMode ||
        relayState.fallback !== true) {
      throw new Error("Android synthetic relay settings were not applied.");
    }
    console.log("Android global relay preflight:", JSON.stringify(relayState));
  }
  const appliedSettings = await cdp.evaluate(`(() => ({
    mode: document.querySelector("[data-testid=connection-discovery-mode]")?.value,
    server: document.querySelector("[data-testid=connection-discovery-server]")?.value,
    host: document.querySelector("[data-testid=connection-host]")?.value,
    remoteId: document.querySelector("[data-testid=connection-remote-id]")?.value,
  }))()`);
  if (appliedSettings.mode !== discoveryMode ||
      (discoveryServer && appliedSettings.server !== discoveryServer) ||
      normalizeDeviceId(appliedSettings.remoteId ?? "") !== normalizeDeviceId(serverDeviceId)) {
    throw new Error(`Android connection settings did not survive setup: ${JSON.stringify(appliedSettings)}`);
  }
  await setAndroidAutomaticConnectionPaused(cdp, false);
  // Packaged relay acceptance measures the announcement deadline from actual
  // Android UI configuration, not from process spawn/onboarding time.
  if (relayPoolUrl) process.send?.({ kind: "relay-settings-applied" });
  return await awaitAndroidConnection(cdp);
};

const runAndroidBackgroundSessionLifecycle = async (cdp) => {
  // The visibility handoff must close the WebView-owned session before the
  // service starts its own core session.  The service remains in the same app
  // process, but its foreground notification and component are observable
  // through Android's service manager while the Activity is backgrounded.
  runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
  await waitForSessionService(true);
  const notificationDump = runAdb(["shell", "dumpsys", "notification", "--noredact"]);
  if (!notificationDump.includes("syncpeer-session-v1")) {
    throw new Error("Android background session notification channel was not created.");
  }

  cdp.close();
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await assertForeground();
  await waitForSessionService(false);
  const foregroundCdp = await connectCdp();
  try {
    await waitForUiCondition(
      foregroundCdp,
      'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
      "foreground session after background-service handoff",
      120_000,
    );
    console.log(`Android session ownership handoff passed: ${sessionServiceComponent}`);
    return foregroundCdp;
  } catch (error) {
    foregroundCdp.close();
    throw error;
  }
};

const readAndroidFolderState = async (cdp) => {
  const ui = await cdp.evaluate(`(() => ({
    pageHeading: document.querySelector("h1")?.textContent?.trim() ?? "",
    connection: document.querySelector("[data-testid=connection-status]")?.textContent?.trim() ?? "",
    currentCrumb: document.querySelector(".crumb-current")?.textContent?.trim() ?? "",
    visibleFileRows: document.querySelectorAll(".item-title").length,
    visibleItemTitles: [...document.querySelectorAll(".item-title")]
      .map(element => element.textContent?.trim()).filter(Boolean).slice(0, 20),
    directoryStatus: document.querySelector(".directory-status-banner")?.textContent?.trim() ?? "",
    directoryNotice: document.querySelector(".list .empty")?.textContent?.trim() ?? "",
    passwordInputLength: document.querySelector(${JSON.stringify(`[data-testid="folder-password-${targetFolderId}"]`)})
      ?.value?.length ?? -1,
    forgetPasswordEnabled: [...document.querySelectorAll("button")]
      .some(button => button.getAttribute("aria-label") === "Forget saved folder password" && !button.disabled),
    alerts: [...document.querySelectorAll("p[role=alert], p.error")]
      .map(element => element.textContent?.trim()).filter(Boolean).slice(-3),
  }))()`).catch(() => ({ uiUnavailable: true }));
  const status = await tauriInvoke(cdp, "syncpeer_document_command", {
    request: { operation: "status" },
  }).then(response => {
    const folder = response.result?.folders?.find(item => item.id === targetFolderId);
    return { registered: Boolean(folder), downloads: folder?.downloads ?? false };
  }).catch(() => ({ statusUnavailable: true }));
  return { ui, status };
};

const readAndroidSessionEvents = async (cdp) => {
  try { await openAndroidSettingsSection(cdp, "diagnostics"); }
  catch { return []; }
  const events = await cdp.evaluate(`(() => {
    const summary = [...document.querySelectorAll("summary")]
      .find(element => element.textContent?.includes("View logs"));
    const list = summary?.parentElement?.querySelector("ul.list");
    return [...(list?.querySelectorAll("li") ?? [])]
      .map(row => {
        const event = row.querySelector(".item-meta")?.textContent?.split("|").at(-1)?.trim();
        if (!/^(core|client|document|session|cluster|untrusted)\\./.test(event ?? "")) return null;
        if (!/^(core\\.cluster|core\\.index|core\\.replica\\.index|core\\.untrusted\\.folder|core\\.document\\.command\\.slow|client\\.shared_folders|cluster\\.folder|untrusted\\.folder)/.test(event)) return event;
        let details = {};
        try { details = JSON.parse(row.querySelector(".log-details")?.textContent ?? "{}"); }
        catch { /* Only public flags and counts are included below. */ }
        const safe = Object.fromEntries([
          "fileCount", "encrypted", "hasFolderCrypto", "storedFiles", "processedFiles",
          "decryptedStored", "decryptFailed", "folderPasswordCount", "hasFolderPassword",
          "count", "internalCount", "deviceCount", "localDevicePresentInFolder",
          "remoteDevicePresentInFolder", "localTokenLengthFromPeer",
          "remoteTokenLengthFromPeer", "localTokenLength", "tokenValid",
          "needsPassword", "hasFolderCrypto", "stopReason", "sourceType", "echoedType",
        ].filter(key => Object.hasOwn(details, key)).map(key => [key, details[key]]));
        if (event === "core.document.command.slow") {
          if (typeof details.operation === "string" && /^[a-zA-Z]{1,64}$/.test(details.operation)) {
            safe.operation = details.operation;
          }
          if (Number.isSafeInteger(details.durationMs) && details.durationMs >= 0) {
            safe.durationMs = details.durationMs;
          }
        }
        return Object.keys(safe).length ? { event, ...safe } : event;
      })
      .filter(Boolean)
      .slice(0, 60);
  })()`).catch(() => []);
  await closeAndroidSettings(cdp);
  return events;
};

const ensureAndroidFolderAttached = async (cdp) => {
  const status = await tauriInvoke(cdp, "syncpeer_document_command", {
    request: { operation: "status" },
  });
  if (status.result?.folders?.some(folder => folder.id === targetFolderId && folder.downloads)) return;
  await openFolderSettings(cdp);
  // The local copy can attach asynchronously while folder settings is opening.
  // Do not wait for a reattach button that disappears once downloads is true.
  const controlDeadline = Date.now() + 30_000;
  let reattachVisible = false;
  while (Date.now() < controlDeadline) {
    const current = await tauriInvoke(cdp, "syncpeer_document_command", {
      request: { operation: "status" },
    });
    if (current.result?.folders?.some(folder => folder.id === targetFolderId && folder.downloads)) return;
    reattachVisible = await cdp.evaluate(`([...document.querySelectorAll("li")]
      .some(row => row.querySelector("span")?.textContent?.trim() === ${JSON.stringify(targetFolderTitle)}
        && [...row.querySelectorAll("button")]
          .some(button => button.textContent?.trim() === "Reattach encrypted local storage")))`);
    if (reattachVisible) break;
    await wait(250);
  }
  if (!reattachVisible) throw new Error("Neither local folder attachment nor reattach control became available.");
  const requested = await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll("li")]
      .find(element => element.querySelector("span")?.textContent?.trim() === ${JSON.stringify(targetFolderTitle)});
    const button = [...(row?.querySelectorAll("button") ?? [])]
      .find(element => element.textContent?.trim() === "Reattach encrypted local storage");
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!requested) throw new Error("Android UI could not request encrypted local-folder reattachment.");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const current = await tauriInvoke(cdp, "syncpeer_document_command", {
      request: { operation: "status" },
    });
    if (current.result?.folders?.some(folder => folder.id === targetFolderId && folder.downloads)) {
      await cdp.evaluate(`([...document.querySelectorAll("button")]
        .find(button => button.textContent?.trim() === "Back"))?.click()`);
      await clickUiTestId(cdp, "tab-folders");
      return;
    }
    await wait(250);
  }
  throw new Error("Android encrypted local-folder reattachment did not complete.");
};

const openAndroidFolder = async (cdp, clearCache = false, attachDocuments = true) => {
  if (clearCache) {
    await openAndroidSettingsSection(cdp, "storage");
    await clickUiTestId(cdp, "clear-cache-button");
    await waitForUiCondition(
      cdp,
      'document.querySelector("[data-testid=clear-cache-button]")?.textContent?.includes("Clear Cache") === true',
      "cleared Android cache",
      30_000,
    );
    await closeAndroidSettings(cdp);
  }
  await clickUiTestId(cdp, "tab-folders");
  const returnedToRoot = await cdp.evaluate(`(() => {
    const root = document.querySelector("[data-testid=folder-root-back]");
    if (!(root instanceof HTMLElement)) return false;
    root.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      view: window,
    }));
    return true;
  })()`);
  if (returnedToRoot) {
    await waitForUiCondition(
      cdp,
      `(() => {
        if (!document.querySelector("[data-testid=folder-root-back]")) return true;
        const root = document.querySelector("[data-testid=folder-root-back]");
        root?.dispatchEvent(new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          view: window,
        }));
        return false;
      })()`,
      "folder root view",
      30_000,
    );
  }
  await waitForUiText(cdp, targetFolderTitle, 90_000);
  if (targetFolderPassword && attachDocuments) {
    const passwordInput = `folder-password-${targetFolderId}`;
    const editButton = `folder-settings-${targetFolderId}`;
    const inputVisible = await cdp.evaluate(
      `document.querySelector(${JSON.stringify(`[data-testid="${passwordInput}"]`)}) !== null`,
    );
    const editVisible = await cdp.evaluate(
      `document.querySelector(${JSON.stringify(`[data-testid="${editButton}"]`)}) !== null`,
    );
    if (!inputVisible && editVisible) {
      await clickUiTestId(cdp, editButton);
      if (await cdp.evaluate('!!document.querySelector("[data-testid=folder-password-toggle]")')) {
        await clickUiTestId(cdp, "folder-password-toggle");
      }
      await waitForUiCondition(
        cdp,
        `document.querySelector(${JSON.stringify(`[data-testid="${passwordInput}"]`)}) !== null`,
        "encrypted folder password input",
        5_000,
      );
    }
    if (inputVisible || editVisible) {
      await setUiValue(cdp, passwordInput, targetFolderPassword);
      await clickUiTestId(cdp, `unlock-folder-${targetFolderId}`);
      try {
        // Saving a password now navigates immediately back to Folders. The old
        // test expected a 'Forget password' button on the settings page, which
        // is no longer the intended UX.
        await waitForUiCondition(cdp,
          'document.querySelector("[data-testid=tab-folders]") !== null',
          "folder overview after password submission", 30_000);
        await waitForUiCondition(cdp,
          `[...document.querySelectorAll(${JSON.stringify(`[data-testid="folder-root-${targetFolderId}"] .status-chip`)})]
            .some(chip => chip.textContent?.trim() === "unlocked")`,
          "encrypted folder verified as unlocked", 90_000);
        await ensureAndroidFolderAttached(cdp);
        // Reattempt navigation only while still on this exact settings page.
        await waitForUiCondition(cdp, `(() => {
          if (document.querySelector("[data-testid=tab-folders]")) return true;
          const page = document.querySelector('[data-testid="folder-settings-page"]');
          const back = page?.querySelector("button");
          if (back?.textContent?.trim() === "Back") back.click();
          return false;
        })()`, "folder browser after unlock", 30_000);
      } catch (cause) {
        const state = await readAndroidFolderState(cdp);
        const events = await readAndroidSessionEvents(cdp);
        throw new Error(`Encrypted document folder attachment failed: ` +
          JSON.stringify({ ...state, events, reason: String(cause) }), { cause });
      }
    }
  }
  if (!await clickUiItem(cdp, targetFolderTitle)) {
    throw new Error(`Android UI could not open the ${targetFolderTitle} folder.`);
  }
};

const waitForAndroidFileRow = async (cdp, name, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await cdp.evaluate(`document.body?.innerText?.includes(${JSON.stringify(name)}) === true`)) return;
    const atRoot = await cdp.evaluate(
      '!document.querySelector("[data-testid=folder-root-back]") && !!document.querySelector("[data-testid^=folder-root-]")',
    );
    if (atRoot) await clickUiItem(cdp, targetFolderTitle);
    await wait(250);
  }
  const state = await readAndroidFolderState(cdp);
  const events = await readAndroidSessionEvents(cdp);
  throw new Error(`Timed out waiting for Android folder file: ${name}; ` +
    `state=${JSON.stringify({ ...state, events })}`);
};

const startAndroidFileDownload = async (cdp, name) => {
  await waitForAndroidFileRow(cdp, name);
  await waitForUiDownloadButton(cdp, name);
  const previous = await readUiDownloadState(cdp, name);
  if (!await clickUiDownload(cdp, name)) {
    throw new Error(`Android UI could not start the ${name} download.`);
  }
  const state = name === targetLargeFileName
    ? await waitForLargeDownloadState(cdp, name, previous)
    : await waitForUiDownloadState(cdp, name, 90_000);
  if (name !== targetLargeFileName) {
    await waitForUiDownloadDone(cdp, name);
    return "done";
  }
  return state;
};

const startAndroidBlobDownload = async (cdp, verifyHello = true, clearCache = true, attachDocuments = true) => {
  await openAndroidFolder(cdp, clearCache, attachDocuments);
  if (verifyHello) {
    const helloState = await startAndroidFileDownload(cdp, targetFileName);
    if (helloState !== "done") {
      throw new Error(`Android UI ${targetFileName} download did not finish: ${helloState}`);
    }
  }
  const blobState = await startAndroidFileDownload(cdp, targetLargeFileName);
  console.log(`Android UI started ${targetLargeFileName} download (${blobState}).`);
  return blobState;
};

const assertCompleteBlob = async (cdp, context) => {
  const summary = await cachedFileSummary(cdp, targetLargeFileName);
  if (!summary?.found || summary.size !== targetLargeFileSize) {
    throw new Error(`${context} did not produce the full blob: ${JSON.stringify(summary)}`);
  }
  const expectedHash = targetLargeFileSha256 || fixtureBlobHash();
  if (summary.sha256 && summary.sha256 !== expectedHash) {
    throw new Error(`${context} blob hash mismatch: expected ${expectedHash}, got ${summary.sha256}`);
  }
  return summary;
};

const disconnectAndroidSession = async (cdp) => {
  const connected = await cdp.evaluate(
    'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() === "Connected"',
  );
  if (!connected) return;
  await setAndroidAutomaticConnectionPaused(cdp, true);
  await waitForUiCondition(
    cdp,
    'document.querySelector("[data-testid=connection-status]")?.textContent?.trim() !== "Connected"',
    "graceful Android test disconnect",
    30_000,
  );
};

const readBlobAfterRelaunch = async (cdp, context) => {
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await assertForeground();
  cdp.close();
  const foregroundCdp = await connectCdp();
  try {
    return await assertCompleteBlob(foregroundCdp, context);
  } finally {
    await disconnectAndroidSession(foregroundCdp);
    foregroundCdp.close();
  }
};

const runAndroidBackgroundDownload = async (cdp) => {
  const blobState = await startAndroidBlobDownload(cdp);
  if (blobState !== "active") {
    throw new Error(`Android background download was not active before backgrounding: ${blobState}`);
  }
  const startedAtMs = Date.now();
  runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
  await wait(2_000);
  await waitForTransferRuntime(true, 15_000);
  await waitForTransferRuntime(false, downloadTimeoutMs);
  const summary = await readBlobAfterRelaunch(cdp, "Android background download");
  const elapsedMs = Math.max(1, Date.now() - startedAtMs);
  const mibPerSecond = summary.size / 1024 / 1024 / (elapsedMs / 1000);
  console.log(
    `Android background download passed: ${summary.size} bytes in ${elapsedMs} ms ` +
    `(${mibPerSecond.toFixed(2)} MiB/s)` +
    `${summary.sha256 ? `, sha256=${summary.sha256}` : ""}`,
  );
};

const transferRuntimeRunning = () => transferOwnerRunning();

const waitForTransferRuntime = async (expected, timeout = 5_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (transferRuntimeRunning() === expected) return;
    await wait(250);
  }
  throw new Error(
    `Android transfer runtime did not become ${expected ? "active" : "stopped"}.`,
  );
};

const completeFreshBlobDownload = async (context) => {
  let cdp = await launchAndroidApp(true);
  try {
    if (!await openAndroidConnection(cdp)) {
      throw new Error(`${context} could not connect to the remote test server.`);
    }
    const state = await startAndroidBlobDownload(cdp, false);
    if (state === "active") {
      runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
      await waitForTransferRuntime(false, downloadTimeoutMs);
    }
    const summary = await readBlobAfterRelaunch(cdp, context);
    console.log(
      `${context} passed: ${summary.size} bytes${summary.sha256 ? `, sha256=${summary.sha256}` : ""}`,
    );
  } finally {
    cdp.close();
    stopTransferService();
  }
};

const runAndroidForceStopScenario = async () => {
  let cdp = await launchAndroidApp();
  try {
    if (!await openAndroidConnection(cdp)) return;
    const state = await startAndroidBlobDownload(cdp, false);
    if (state !== "active") {
      throw new Error(`Force-stop test download was not active: ${state}`);
    }
    await waitForTransferOwner(true, 15_000);
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await wait(500);
    runAdb(["shell", "am", "force-stop", packageName]);
    await waitForPackageStopped();
    await waitForTransferOwner(false, 10_000);
  } finally {
    cdp.close();
    stopTransferService();
  }

  cdp = await launchAndroidApp();
  try {
    const summary = await cachedFileSummary(cdp, targetLargeFileName);
    if (summary.found) {
      throw new Error(`Force-stop left a committed partial blob: ${JSON.stringify(summary)}`);
    }
    if (!await openAndroidConnection(cdp)) {
      throw new Error("Force-stop recovery could not reconnect to the remote test server.");
    }
    await openAndroidFolder(cdp, true);
    const retryState = await startAndroidFileDownload(cdp, targetFileName);
    if (retryState !== "done") {
      throw new Error(`Force-stop recovery download did not finish: ${retryState}`);
    }
    console.log("Android force-stop interrupted the transfer without committing it; retry passed.");
  } finally {
    cdp.close();
    stopTransferService();
  }
};

const runAndroidNetworkLossScenario = async () => {
  let cdp = await launchAndroidApp();
  let airplaneMode = false;
  let completed = false;
  try {
    if (!await openAndroidConnection(cdp)) return;
    const state = await startAndroidBlobDownload(cdp, false);
    if (state !== "active") {
      throw new Error(`Network-loss test download was not active: ${state}`);
    }
    await waitForTransferOwner(true, 15_000);
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await wait(500);
    setAirplaneMode(true);
    airplaneMode = true;
    await wait(5_000);
    const interruptedSummary = await cachedFileSummary(cdp, targetLargeFileName);
    if (interruptedSummary.found && interruptedSummary.size === targetLargeFileSize) {
      throw new Error("Network-loss test completed before the network was disabled.");
    }
    setAirplaneMode(false);
    airplaneMode = false;
    await waitForTransferRuntime(false, downloadTimeoutMs);
    const summary = await cachedFileSummary(cdp, targetLargeFileName);
    if (summary.found && summary.size === targetLargeFileSize) {
      const verified = await assertCompleteBlob(cdp, "Android network-loss recovery");
      console.log(
        `Android network-loss recovery passed without retry: ${verified.size} bytes${verified.sha256 ? `, sha256=${verified.sha256}` : ""}`,
      );
      completed = true;
    } else {
      console.log("Android network loss stopped the in-flight transfer cleanly; validating a fresh retry.");
    }
  } finally {
    if (airplaneMode) {
      try {
        setAirplaneMode(false);
      } catch {
        // Cleanup is best-effort after a failed network assertion.
      }
    }
    cdp.close();
    stopTransferService();
  }
  if (!completed) await completeFreshBlobDownload("Android network-loss retry");
};

const runAndroidDozeScenario = async () => {
  let cdp = await launchAndroidApp();
  let deviceIdle = false;
  let completed = false;
  let processAliveDuringDoze;
  try {
    if (!supportsDeviceIdleControl()) {
      console.log("Android doze test skipped: emulator does not expose deviceidle force-idle.");
      return;
    }
    if (!await openAndroidConnection(cdp)) return;
    const state = await startAndroidBlobDownload(cdp, false);
    if (state !== "active") {
      throw new Error(`Doze test download was not active: ${state}`);
    }
    await waitForTransferOwner(true, 15_000);
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await wait(500);
    setDeviceIdle(true);
    deviceIdle = true;
    await wait(5_000);
    processAliveDuringDoze = Boolean(packagePid());
    const idleState = transferOwnerState();
    setDeviceIdle(false);
    deviceIdle = false;
    cdp.close();
    await wait(1_000);
    cdp = await launchAndroidApp();
    const summary = await cachedFileSummary(cdp, targetLargeFileName);
    if (summary.found && summary.size !== targetLargeFileSize) {
      throw new Error(`Android doze produced an invalid committed blob: ${JSON.stringify(summary)}`);
    }
    await tauriInvoke(cdp, "syncpeer_android_stop_transfer_service");
    await waitForTransferRuntime(false, 10_000);
    await disconnectAndroidSession(cdp);
    if (summary.found && summary.size === targetLargeFileSize) {
      const verified = await assertCompleteBlob(cdp, "Android doze transfer");
      console.log(
        `Android doze transfer passed with job state ${idleState}; ` +
        `processAlive=${processAliveDuringDoze}: ${verified.size} bytes` +
        `${verified.sha256 ? `, sha256=${verified.sha256}` : ""}`,
      );
      completed = true;
    } else {
      console.log(
        `Android doze paused/stopped the in-flight transfer (job state ${idleState}, ` +
        `processAlive=${processAliveDuringDoze}); validating a fresh retry.`,
      );
    }
  } finally {
    if (deviceIdle) {
      try {
        setDeviceIdle(false);
      } catch {
        // Cleanup is best-effort after a failed doze assertion.
      }
    }
    cdp.close();
    stopTransferService();
  }
  if (!completed) await completeFreshBlobDownload("Android doze retry");
};

const runOptionalAndroidNetworkWorkflow = async () => {
  if (skipNetworkWorkflow) {
    console.log("Android network UI workflow skipped by the self-contained emulator runner.");
    return;
  }
  if (!serverDeviceId) {
    console.log("Android network UI workflow skipped: set SYNCPEER_DEV_SERVER_DEVICE_ID explicitly.");
    return;
  }
  let cdp = await connectCdp();
  try {
    if (await openAndroidConnection(cdp)) {
      cdp = await runAndroidBackgroundSessionLifecycle(cdp);
      await openAndroidConnection(cdp);
      await runAndroidBackgroundDownload(cdp);
    }
  } finally {
    cdp.close();
    stopTransferService();
  }
  await runAndroidDownloadNotificationRegression();
  await runAndroidForceStopScenario();
  await runAndroidNetworkLossScenario();
  await runAndroidDozeScenario();
};

const runAndroidFilesystemChecks = async (cdp) => {
  if (requireDocumentRuntime) {
    await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=tab-devices]")', "application navigation ready");
    await openAndroidSettingsSection(cdp, "personal-space");
    await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=personal-space-settings]")', "personal space settings");
    const status = await tauriInvoke(cdp, "syncpeer_document_command", { request: { operation: "status" } });
    if (!status.result?.vault?.phase) throw new Error("Native document vault status unavailable.");
    await closeAndroidSettings(cdp);
    console.log("Android Settings reaches the service-owned document vault.");
  }
  const built = await build({
    configFile: false,
    publicDir: false,
    logLevel: "error",
    plugins: [createBrowserBepSchemaPlugin()],
    resolve: { alias: [{
      find: /^@syncpeer\/core\/filesystem$/,
      replacement: fileURLToPath(new URL("../packages/core/src/filesystem.ts", import.meta.url)),
    }] },
    build: {
      write: false,
      target: "chrome69",
      minify: false,
      lib: { entry: "scripts/android-filesystem-conformance.ts", formats: ["es"] },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const output = (Array.isArray(built) ? built[0] : built).output;
  const code = output.find(item => item.type === "chunk" && item.isEntry)?.code;
  if (!code) throw new Error("Android filesystem conformance bundle is missing.");
  const relativeRoot = runAdb(["shell", "run-as", packageName, "mktemp", "-d", "cache/syncpeer-native-e2e-XXXXXX"]).trim();
  if (!/^cache\/syncpeer-native-e2e-[a-zA-Z0-9]+$/.test(relativeRoot)) throw new Error("Unexpected Android test directory.");
  try {
    const appRoot = runAdb(["shell", "run-as", packageName, "pwd"]).trim();
    const url = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
    const result = await cdp.evaluate(`(async () => {
      const profileId = ${JSON.stringify(relativeRoot.split("/").at(-1))};
      const secret = async (operation, value) => {
        try {
          return await globalThis.__TAURI_INTERNALS__.invoke("syncpeer_vault_secret", {
            request: { profileId, operation, secret: value },
          });
        } catch (error) {
          const details = error && typeof error === "object" ? {
            name: error.name,
            message: error.message,
            code: error.code,
          } : String(error);
          throw new Error("Native vault " + operation + " failed: " + JSON.stringify(details));
        }
      };
      try {
        if (await secret("isDeviceUnlocked") !== true) throw new Error("Synthetic credential test requires an unlocked emulator.");
        await secret("save", "synthetic-test-master");
        if (await secret("load") !== "synthetic-test-master") throw new Error("Native remembered-secret round trip failed.");
        await secret("remove");
        if (await secret("load") !== null) throw new Error("Native remembered secret was not removed.");
      } finally { await secret("remove"); }
      const { runFilesystemConformance } = await import(${JSON.stringify(url)});
      return runFilesystemConformance(async request => {
        try { return await globalThis.__TAURI_INTERNALS__.invoke("syncpeer_replica_storage", { request }); }
        catch (error) { throw new Error("Native filesystem " + request.operation + " failed: " + String(error)); }
      },
        ${JSON.stringify(`${appRoot}/${relativeRoot}`)}, {
          load: () => secret("load"), save: value => secret("save", value), remove: () => secret("remove"),
          isDeviceUnlocked: () => secret("isDeviceUnlocked"),
        }).catch(error => {
          const message = error && error.message;
          throw new Error(typeof message === "string" ? message : JSON.stringify({
            name: error && error.name,
            message,
            value: String(error),
          }));
        }).finally(() => secret("remove"));
    })()`, 90_000);
    if (!result?.encrypted || !result?.reopenVerified || !result?.cancellationPreservedOriginal || !result?.replicaLifecycleVerified) throw new Error("Incomplete Android filesystem conformance result.");
    console.log(`Android core/native encrypted filesystem passed: ${result.bytes} bytes, cancellation, reopen, replica receive and recoverable deletion verified.`);
  } finally {
    runAdb(["shell", "run-as", packageName, "rm", "-r", "--", relativeRoot]);
  }
};

const runModernAndroidServiceSmoke = async () => {
  if (!usesUserInitiatedTransferJob()) {
    throw new Error("Modern Android smoke requires Android 14 (API 34) or newer.");
  }
  const cdp = await launchAndroidApp(true);
  try {
    await tauriInvoke(cdp, "syncpeer_android_start_transfer_service", {
      request: { label: "Android modern service smoke" },
    });
    await waitForTransferOwner(true, 15_000);
    if (!transferJobServiceRunning()) {
      throw new Error(`UIDT JobService is not running: ${transferJobServiceComponent}`);
    }
    await tauriInvoke(cdp, "syncpeer_android_stop_transfer_service");
    await waitForTransferOwner(false, 10_000);
    console.log("Modern Android user-initiated transfer service smoke passed.");
  } finally {
    cdp.close();
    stopTransferService();
  }
};

const openFolderSettings = async (cdp, folderId = targetFolderId) => {
  if (await cdp.evaluate(`document.querySelector('[data-testid="folder-settings-page"]')
    ?.getAttribute('data-folder-id') === ${JSON.stringify(folderId)}`)) return;
  await waitForUiCondition(cdp,
    'document.querySelector("[data-testid=tab-folders]") !== null', "folder tab");
  await clickUiTestId(cdp, "tab-folders");
  await cdp.evaluate(`document.querySelector("button.crumb-button")?.click()`);
  // Root rows open the folder (or its settings when locked); settings live in the folder toolbar.
  await waitForUiCondition(cdp,
    `document.querySelector(${JSON.stringify(`[data-testid="folder-root-${folderId}"]`)}) !== null`,
    "selected folder row", 30_000);
  await clickUiTestId(cdp, `folder-root-${folderId}`);
  await waitForUiCondition(cdp, `document.querySelector("[data-testid=folder-settings-page]") !== null ||
    document.querySelector(${JSON.stringify(`[data-testid="folder-settings-${folderId}"]`)}) !== null`,
  "folder settings page or folder toolbar", 30_000);
  if (!await cdp.evaluate('document.querySelector("[data-testid=folder-settings-page]") !== null')) {
    await clickUiTestId(cdp, `folder-settings-${folderId}`);
  }
  await waitForUiCondition(cdp,
    'document.querySelector("[data-testid=folder-settings-page]") !== null', "folder settings page");
};

const openGeneralSettings = async (cdp) => {
  // Pairing owner first opens General Settings to bootstrap the local vault
  // and then upgrades storage through the native command. The page is already
  // open on the second call; no tab navigation exists inside this sub-page.
  if (await cdp.evaluate(
    '!!document.querySelector("[data-testid=general-settings-page]")',
  )) return;
  await waitForUiCondition(cdp,
    'document.querySelector("[data-testid=device-name-onboarding]") !== null || document.querySelector("[data-testid=tab-devices]") !== null',
    "device onboarding or navigation", 60_000);
  await completeAndroidDeviceNaming(cdp, "Syncpeer pairing test device");
  await waitForUiCondition(cdp,
    'document.querySelector("[data-testid=tab-devices]") !== null', "devices tab", 60_000);
  await openAndroidSettingsSection(cdp, "personal-space");
  await waitForUiCondition(cdp, '!!document.querySelector("[data-testid=general-settings-page]")', "general settings page");
};

const pairingSectionControl = (heading, selector) => `(() => {
  const heading = [...document.querySelectorAll("h2")]
    .find(element => element.textContent?.trim() === ${JSON.stringify(heading)});
  return heading?.closest("section")?.querySelector(${JSON.stringify(selector)}) ?? null;
})()`;

const setPairingValue = async (cdp, heading, selector, value) => {
  const updated = await cdp.evaluate(`(() => {
    const element = ${pairingSectionControl(heading, selector)};
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return false;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    setter?.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return element.value === ${JSON.stringify(value)};
  })()`);
  if (!updated) throw new Error(`Android pairing control was unavailable: ${selector}`);
};

const clickPairingButton = async (cdp, heading, label) => {
  const clicked = await cdp.evaluate(`(() => {
    const section = (${pairingSectionControl(heading, "button")})?.closest("section");
    const button = [...(section?.querySelectorAll("button") ?? [])]
      .find(element => element.textContent?.trim() === ${JSON.stringify(label)});
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`Android pairing button was unavailable: ${label}`);
};

const setPairingChecked = async (cdp, heading, selector) => {
  const updated = await cdp.evaluate(`(() => {
    const element = ${pairingSectionControl(heading, selector)};
    if (!(element instanceof HTMLInputElement)) return false;
    if (!element.checked) element.click();
    return element.checked;
  })()`);
  if (!updated) throw new Error(`Android pairing checkbox was unavailable: ${selector}`);
};

const runPairingInvitation = async (outputPath) => {
  const advertisedHost = process.env.SYNCPEER_PAIRING_ADVERTISED_HOST?.trim();
  if (!advertisedHost) throw new Error("SYNCPEER_PAIRING_ADVERTISED_HOST is required.");
  const cdp = await launchAndroidApp(true);
  try {
    // Preserve startup ordering: complete device-protected vault bootstrap
    // before the real name/onboarding flow and native identity provisioning.
    await ensurePeerDocumentVault(cdp);
    await openGeneralSettings(cdp);
    const status = await documentCommand(cdp, { operation: "status" });
    if (!status.vault.personalSpaceEnabled) {
      const kit = await createOwnedRecoveryKit(crypto.subtle,
        size => crypto.getRandomValues(new Uint8Array(size)), "synthetic-offline-kit-password");
      const localDeviceId = await tauriInvoke(cdp, "syncpeer_get_default_device_id", {}, 60_000);
      await documentCommand(cdp, { operation: "upgradeToPersonalSpace",
        password: "synthetic-owner-master-password", remember: true,
        localDeviceId, recoveryKey: kit.publicKey });
      // Native setup bypasses the mounted Svelte settings component's own
      // createProfile() flow, which normally refreshes its cached status.
      // Navigate out and back through the real UI to remount and refresh it.
      await closeAndroidSettings(cdp);
    }
    await openGeneralSettings(cdp);
    await cdp.evaluate("window.confirm = () => true");
    const heading = "Pair another Syncpeer device";
    await waitForUiCondition(cdp,
      `${pairingSectionControl(heading, "input")} instanceof HTMLInputElement`,
      "pair another device controls", 30_000);
    await setPairingValue(cdp, heading, "input", advertisedHost);
    await clickPairingButton(cdp, heading, "Create pairing invitation");
    try {
      await waitForUiCondition(cdp, `(() => {
        const invitation = ${pairingSectionControl(heading, "textarea[readonly]")};
        const error = document.querySelector("[data-testid=general-settings-page] [role=alert]");
        return Boolean(invitation?.value || error?.textContent?.trim());
      })()`, "pairing invitation or reported error", 60_000);
    } catch (error) {
      const state = await cdp.evaluate(`(() => {
        const settings = document.querySelector("[data-testid=general-settings-page]");
        const section = (${pairingSectionControl(heading, "button")})?.closest("section");
        const action = [...(section?.querySelectorAll("button") ?? [])]
          .find(button => button.textContent?.trim() === "Create pairing invitation");
        return {
          settingsVisible: Boolean(settings), pairingSectionVisible: Boolean(section),
          buttonDisabled: action?.disabled ?? null,
          status: [...(section?.querySelectorAll('[role="status"]') ?? [])]
            .map(row => row.textContent?.trim().slice(0, 120)),
          alert: [...(settings?.querySelectorAll('[role="alert"]') ?? [])]
            .map(row => row.textContent?.trim().slice(0, 200)),
          invitationPresent: Boolean(section?.querySelector("textarea[readonly]")),
        };
      })()`).catch(failure => ({ diagnosticsUnavailable: String(failure).slice(0, 120) }));
      console.error("Android pairing invitation UI state:", JSON.stringify(state));
      throw error;
    }
    const invitation = await cdp.evaluate(
      `${pairingSectionControl(heading, "textarea[readonly]")}?.value ?? ""`,
    );
    if (!invitation) {
      // The app has already sanitized this error for its own UI. Report it
      // rather than an opaque 30-second timeout when the native listener fails.
      const alert = await cdp.evaluate(
        'document.querySelector("[data-testid=general-settings-page] [role=alert]")?.textContent?.trim().slice(0, 300) ?? ""',
      );
      throw new Error(`Android pairing invitation rejected: ${alert || "no visible error"}`);
    }
    fs.writeFileSync(outputPath, `${invitation}\n`, { mode: 0o600 });
    await waitForUiText(cdp, "Device paired and approved.", 120_000);
    console.log("Android invitation owner confirmed and persisted the paired device.");
  } finally { cdp.close(); }
};

const runPairingJoin = async (inputPath) => {
  const invitation = fs.readFileSync(inputPath, "utf8").trim();
  if (!invitation) throw new Error("Pairing invitation file is empty.");
  const cdp = await launchAndroidApp(true);
  try {
    const requestedDirection = process.env.SYNCPEER_PAIRING_JOIN_DIRECTION?.trim();
    if (requestedDirection) {
      if (!["incoming", "outgoing"].includes(requestedDirection)) {
        throw new Error("SYNCPEER_PAIRING_JOIN_DIRECTION must be incoming or outgoing.");
      }
      const remoteDeviceId = JSON.parse(invitation).deviceId;
      const canonical = value => String(value).replace(/[^A-Z2-7]/gi, "").toUpperCase();
      const direction = localDeviceId => canonical(localDeviceId).localeCompare(canonical(remoteDeviceId)) < 0
        ? "outgoing" : "incoming";
      let localDeviceId = await tauriInvoke(cdp, "syncpeer_get_default_device_id");
      for (let attempt = 0; direction(localDeviceId) !== requestedDirection && attempt < 32; attempt += 1) {
        localDeviceId = await tauriInvoke(cdp, "syncpeer_regenerate_default_cli_identity");
      }
      if (direction(localDeviceId) !== requestedDirection) {
        throw new Error(`Could not generate an Android identity with preferred ${requestedDirection} direction.`);
      }
      console.log(`Android pairing identity selected preferred ${requestedDirection} direction.`);
    }
    await ensurePeerDocumentVault(cdp);
    await openGeneralSettings(cdp);
    await waitForUiCondition(cdp,
      'document.querySelector("[data-testid=optional-personal-space-setup]") instanceof HTMLDetailsElement',
      "available optional Personal Space setup", 30_000);
    await cdp.evaluate('document.querySelector("[data-testid=optional-personal-space-setup]").open = true');
    await cdp.evaluate("window.confirm = () => true");
    const heading = "Join an existing personal space";
    await waitForUiCondition(cdp,
      `${pairingSectionControl(heading, "textarea")} instanceof HTMLTextAreaElement`,
      "join personal space controls", 30_000);
    await setPairingValue(cdp, heading, "textarea", invitation);
    await setPairingValue(cdp, heading, 'input[type="password"]',
      "synthetic-joining-master-password");
    await setPairingChecked(cdp, heading, 'input[type="checkbox"]');
    await clickPairingButton(cdp, heading, "Join personal space");
    const success = "Personal space joined and device approved.";
    const joinUiState = `(() => {
      const root = document.querySelector("[data-testid=general-settings-page]");
      const section = (${pairingSectionControl(heading, "textarea")})?.closest("section");
      const action = [...(section?.querySelectorAll("button") ?? [])]
        .find(button => button.textContent?.trim() === "Join personal space");
      return {
        success: Boolean(root?.textContent?.includes(${JSON.stringify(success)})),
        alert: [...(root?.querySelectorAll('[role="alert"]') ?? [])]
          .map(row => row.textContent?.trim().slice(0, 180)),
        busy: action?.disabled ?? null,
        sectionVisible: Boolean(section),
      };
    })()`;
    try {
      await waitForUiCondition(cdp, `(() => {
        const state = ${joinUiState};
        return state.success || state.alert.some(Boolean);
      })()`, "joined and approved or explicit pairing failure", 120_000);
    } catch (error) {
      console.error("Android pairing join UI state:",
        JSON.stringify(await cdp.evaluate(joinUiState).catch(() => ({ unavailable: true }))));
      throw error;
    }
    const joinState = await cdp.evaluate(joinUiState);
    if (!joinState.success) {
      throw new Error("Android pairing join refused: " + (joinState.alert.filter(Boolean).join(" | ") || "unknown"));
    }
    console.log("Android joining device confirmed and persisted the personal space.");
  } finally { cdp.close(); }
};

const documentCommand = async (cdp, request) => {
  let active = cdp;
  let temporary = false;
  try {
    await cdp.evaluate("true", 5_000);
  } catch {
    active = await connectCdp();
    temporary = true;
  }
  try {
    const response = await tauriInvoke(active, "syncpeer_document_command", { request }, 60_000);
    return response.result;
  } finally {
    if (temporary) active.close();
  }
};

const freshDocumentCommand = async (request) => {
  const cdp = await connectCdp();
  try { return await documentCommand(cdp, request); }
  finally { cdp.close(); }
};

const expectDocumentCommandFailure = async (cdp, request, label) => {
  try {
    await documentCommand(cdp, request);
  } catch (error) {
    if (/CDP|WebView debug|WebView CDP/i.test(String(error))) throw error;
    return;
  }
  throw new Error(`Android recovery unexpectedly accepted ${label}.`);
};

const waitForAndroidDeviceId = async (cdp) => {
  const deviceId = await tauriInvoke(cdp, "syncpeer_get_default_device_id", {}, 60_000);
  if (typeof deviceId !== "string" || !deviceId.trim()) {
    throw new Error("Android native identity command returned no device ID.");
  }
  return deviceId.trim();
};
const runRecoveryAcceptance = async () => {
  const recoveryPassword = "synthetic-android-backup-password";
  const replacementPassword = "synthetic-android-replacement-password";
  const kitPassword = "synthetic-android-offline-kit-password";
  const kit = await createOwnedRecoveryKit(crypto.subtle,
    size => crypto.getRandomValues(new Uint8Array(size)), kitPassword);

  const command = async (request) => {
    const cdp = await connectCdp();
    try { return await documentCommand(cdp, request); }
    finally { cdp.close(); }
  };
  const migrating = hasArgument("--recovery-migration");
  const existingProfileError = /Local profile already exists; recovery cannot replace it\./;
  const expectFailure = async (request, label, expected) => {
    try {
      await command(request);
    } catch (error) {
      if (/CDP|WebView debug|WebView CDP/i.test(String(error)) ||
          (expected && !expected.test(String(error)))) throw error;
      return;
    }
    throw new Error(`Android recovery unexpectedly accepted ${label}.`);
  };
  const launchAndReadDeviceId = async () => {
    const cdp = await launchAndroidApp(true);
    try { return await waitForAndroidDeviceId(cdp); }
    finally { cdp.close(); }
  };

  const originalSyncthingId = await launchAndReadDeviceId();
  const waitForLocalVault = async () => {
    const cdp = await connectCdp();
    try { await ensurePeerDocumentVault(cdp); } finally { cdp.close(); }
    const status = await command({ operation: "status" });
    if (status.vault.phase !== "unlocked" || status.vault.personalSpaceEnabled) {
      throw new Error("Android recovery acceptance requires a new device-protected local profile.");
    }
  };
  await waitForLocalVault();
  await command({ operation: "upgradeToPersonalSpace",
    password: "synthetic-android-owner-password", remember: true,
    localDeviceId: originalSyncthingId, recoveryKey: kit.publicKey });
  const backup = await command({ operation: "exportRecoveryBackup", password: recoveryPassword });
  const membership = await command({ operation: "ownedDevices" });
  const original = membership.devices.find(device => device.syncthingId === originalSyncthingId);
  if (!original || original.state !== "active") {
    throw new Error("Android recovery owner was not active before backup export.");
  }
  if (JSON.stringify(backup).includes(kit.ciphertext.join(","))) {
    throw new Error("Android recovery backup unexpectedly contains the offline kit ciphertext.");
  }

  runAdb(["shell", "pm", "clear", packageName], 120_000);
  grantNotificationPermission();
  const replacementSyncthingId = await launchAndReadDeviceId();
  if (!replacementSyncthingId || replacementSyncthingId === originalSyncthingId) {
    throw new Error("Android recovery did not create a distinct replacement device identity.");
  }
  await waitForLocalVault();

  await expectFailure({ operation: "restoreRecoveryBackup", backup,
    recoveryPassword: "wrong-backup-password", password: replacementPassword }, "wrong backup password",
    migrating ? undefined : existingProfileError);
  if ((await command({ operation: "status" })).vault.personalSpaceEnabled) {
    throw new Error("Wrong Android recovery password occupied the fresh profile.");
  }
  const tampered = structuredClone(backup);
  tampered.vault.ciphertext[0] ^= 1;
  await expectFailure({ operation: "restoreRecoveryBackup", backup: tampered,
    recoveryPassword, password: replacementPassword }, "corrupt backup",
    migrating ? undefined : existingProfileError);
  if ((await command({ operation: "status" })).vault.personalSpaceEnabled) {
    throw new Error("Corrupt Android recovery backup occupied the fresh profile.");
  }

  // Import into the automatically initialized local vault is explicitly
  // deferred to 0.7.1 (personal-space-backup-restore-local-v071).
  // Until then a valid backup must also be rejected, without replacing data.
  if (!migrating) {
    await expectFailure({ operation: "restoreRecoveryBackup", backup,
      recoveryPassword, password: replacementPassword }, "backup over initialized local vault", existingProfileError);
    await waitForLocalVault();
    console.log("Android packaged backup export and safe refusal passed; migration into local vault deferred to 0.7.1.");
    return;
  }
  await command({ operation: "restoreRecoveryBackup", backup,
    recoveryPassword, password: replacementPassword });
  const restoredMembership = await command({ operation: "ownedDevices" });
  if (restoredMembership.localDeviceId !== null ||
    !restoredMembership.devices.some(device => device.syncthingId === originalSyncthingId &&
      device.state === "active")) {
    throw new Error("Restored Android backup did not preserve the prior trusted-device roster.");
  }

  const wrongKit = await createOwnedRecoveryKit(crypto.subtle,
    size => crypto.getRandomValues(new Uint8Array(size)), "synthetic-wrong-kit-password");
  await expectFailure({ operation: "recoverOwnedDevice",
    localDeviceId: replacementSyncthingId, kit: wrongKit, password: "synthetic-wrong-kit-password" },
  "mismatched offline kit");
  await expectFailure({ operation: "recoverOwnedDevice",
    localDeviceId: replacementSyncthingId, kit, password: "wrong-kit-password" },
  "wrong offline-kit password");
  await command({ operation: "recoverOwnedDevice",
    localDeviceId: replacementSyncthingId, kit, password: kitPassword });

  const recovered = await command({ operation: "ownedDevices" });
  const oldDevice = recovered.devices.find(device => device.syncthingId === originalSyncthingId);
  const replacement = recovered.devices.find(device => device.syncthingId === replacementSyncthingId);
  if (!recovered.localDeviceId || oldDevice?.state !== "revoked" || replacement?.state !== "active") {
    throw new Error("Android recovery did not revoke the lost device and activate its replacement.");
  }

  const coldStart = await launchAndroidApp(true);
  coldStart.close();
  const status = await command({ operation: "status" });
  if (status.vault.phase === "locked") {
    await command({ operation: "unlock", password: replacementPassword });
  }
  const persisted = await command({ operation: "ownedDevices" });
  const persistedOldDevice = persisted.devices.find(device => device.syncthingId === originalSyncthingId);
  const persistedReplacement = persisted.devices.find(device => device.syncthingId === replacementSyncthingId);
  if (!persisted.localDeviceId || persistedOldDevice?.state !== "revoked" ||
    persistedReplacement?.state !== "active") {
    throw new Error("Android recovery membership did not survive a cold app restart.");
  }
  console.log("Android packaged recovery acceptance passed: rejection, kit enforcement, replacement enrollment, revocation, and restart persistence.");
};

const favoriteWholeFolder = async (cdp, id) => {
  const settings = await documentCommand(cdp, { operation: "profileSettings" });
  await documentCommand(cdp, { operation: "saveProfileSettings", settings: {
    ...settings,
    folders: { ...settings.folders, [id]: {
      ...settings.folders[id],
      favorites: [{ key: `folder:${id}:`, folderId: id, path: "", name: id, kind: "folder" }],
      exclusions: settings.folders[id]?.exclusions ?? [],
      ignorePatterns: settings.folders[id]?.ignorePatterns ?? [],
      paused: false,
    } },
  } });
};
const folderTestConfig = () => {
  const id = process.env.SYNCPEER_E2E_FOLDER_ID?.trim() || "syncpeer-direct-folder";
  const password = process.env.SYNCPEER_E2E_FOLDER_PASSWORD?.trim() ||
    "synthetic-direct-folder-password";
  const remoteDeviceId = process.env.SYNCPEER_DEV_SERVER_DEVICE_ID?.trim();
  if (!remoteDeviceId) throw new Error("SYNCPEER_DEV_SERVER_DEVICE_ID is required.");
  return { id, password, remoteDeviceId };
};

const verifyReceivedFolderCredential = async () => {
  const { id } = folderTestConfig();
  const label = process.env.SYNCPEER_E2E_FOLDER_TITLE?.trim() || id;
  const launcher = await launchAndroidApp(true);
  launcher.close();
  const deadline = Date.now() + 120_000;
  let signedCredentialReceived = false;
  let sharedFolderIds = [];
  while (Date.now() < deadline) {
    const shared = await freshDocumentCommand({ operation: "sharedPersonalSpaceSettings" });
    sharedFolderIds = Object.keys(shared?.settings?.folders ?? {});
    const credential = shared?.settings?.folders?.[id]?.credential;
    if (credential?.label === label && typeof credential.password === "string" &&
      credential.password.length > 0) {
      signedCredentialReceived = true;
      break;
    }
    await wait(500);
  }
  if (!signedCredentialReceived) {
    throw new Error("Desktop-originated signed credential did not reach Android personal-space settings: " +
      JSON.stringify({ sharedFolderIds }));
  }
  // A remembered folder can be attached before receiving its credential;
  // wait for the signed setting first, then trigger the normal registration refresh.
  await freshDocumentCommand({ operation: "status" });
  await freshDocumentCommand({ operation: "attachDownloads", id });
  const wrongPasswordCdp = await connectCdp();
  try {
    await expectDocumentCommandFailure(wrongPasswordCdp, { operation: "register", id, label,
      password: "synthetic-wrong-desktop-folder-password" }, "wrong desktop-originated folder password");
  } finally { wrongPasswordCdp.close(); }
  const attachedFolder = (await freshDocumentCommand({ operation: "status" })).folders
    .find(folder => folder.id === id);
  if (!attachedFolder?.downloads) {
    throw new Error("Android could not attach the desktop-originated encrypted folder with its shared credential.");
  }
  console.log("Desktop-originated encrypted folder credential auto-registered on packaged Android and attached successfully.");
};

const prepareWholeFolder = async () => {
  const { id, password, remoteDeviceId } = folderTestConfig();
  const launcher = await launchAndroidApp(true);
  launcher.close();
  await freshDocumentCommand({ operation: "register", id, label: id, password });
  await freshDocumentCommand({ operation: "attachDownloads", id });
  const settings = await freshDocumentCommand({ operation: "profileSettings" });
  await freshDocumentCommand({ operation: "saveProfileSettings", settings: {
    ...settings,
    folders: { ...settings.folders, [id]: {
      ...settings.folders[id],
      favorites: [{ key: `folder:${id}:`, folderId: id, path: "", name: id, kind: "folder" }],
      exclusions: settings.folders[id]?.exclusions ?? [],
      ignorePatterns: settings.folders[id]?.ignorePatterns ?? [],
      paused: false,
    } },
  } });
  await freshDocumentCommand({ operation: "saveConnectionPasswords",
    passwords: { [`${remoteDeviceId}:${id}`]: password } });
  const status = await freshDocumentCommand({ operation: "status" });
  const verifiedSettings = await freshDocumentCommand({ operation: "profileSettings" });
  const credentials = await freshDocumentCommand({ operation: "connectionPasswords" });
  // Check credential publication at its source, before testing replication.
  // Report only folder IDs and booleans; shared settings contain secrets.
  const shared = await freshDocumentCommand({ operation: "sharedPersonalSpaceSettings" });
  const published = shared.settings?.folders?.[id]?.credential;
  const offered = await freshDocumentCommand({ operation: "sessionSharedFolders",
    remoteDeviceId });
  const offeredIds = offered.map(folder => folder.id);
  console.log("Android shared-folder publication:", JSON.stringify({
    signedCredential: published?.label === id && published?.password === password,
    settingsFolderOffered: offeredIds.length > 0,
    syntheticFolderOffered: offeredIds.includes(id),
    folderCount: offeredIds.length,
  }));
  if (!published || published.password !== password || published.label !== id) {
    throw new Error("Android registered a local folder but did not sign its credential into personal-space settings.");
  }
  if (!offeredIds.includes(id)) {
    throw new Error("Android local folder is not offered to the enrolled desktop peer.");
  }
  const registered = status.folders.find(folder => folder.id === id);
  console.log("Android outgoing folder state:", JSON.stringify({
    registered: Boolean(registered), downloads: registered?.downloads === true,
    rootFavorite: verifiedSettings.folders[id]?.favorites?.some(item =>
      item.kind === "folder" && item.path === "") === true,
    peerCredential: Object.hasOwn(credentials, `${remoteDeviceId}:${id}`),
  }));
  console.log(`Android favorite whole-folder replica prepared: ${id}.`);
};

const runDocumentFolderWrite = async () => {
  const { id } = folderTestConfig();
  const name = process.env.SYNCPEER_E2E_FILE_NAME?.trim() || "direct.txt";
  const content = process.env.SYNCPEER_E2E_FILE_CONTENT ?? "created-by-syncpeer";
  const cdp = await launchAndroidApp(true);
  try {
    const status = await documentCommand(cdp, { operation: "status" });
    const folder = status.folders.find(value => value.id === id && value.downloads);
    if (!folder?.storageId) throw new Error(`Android document folder is not attached: ${id}`);
    const rootId = encodeDocumentId(folder.id, "");
    let entry;
    try {
      entry = await documentCommand(cdp, { operation: "stat", id: encodeDocumentId(folder.id, name) });
    } catch {
      entry = await documentCommand(cdp, { operation: "create", id: rootId, name, directory: false });
    }
    const handle = await documentCommand(cdp, { operation: "open", id: entry.id, mode: "rwt" });
    try {
      await documentCommand(cdp, { operation: "write", handle, offset: 0,
        bytes: Array.from(new TextEncoder().encode(content)) });
      await documentCommand(cdp, { operation: "flush", handle });
    } finally {
      await documentCommand(cdp, { operation: "release", handle }).catch(() => undefined);
    }
    console.log(`Packaged Android document runtime wrote whole-folder file: ${name}.`);
  } finally {
    cdp.close();
  }
};

const runWholeFolderEdit = async () => {
  folderTestConfig();
  const operation = process.env.SYNCPEER_E2E_EDIT_OPERATION?.trim() || "write";
  const name = process.env.SYNCPEER_E2E_FILE_NAME?.trim() || "direct.txt";
  if (operation === "write") {
    if (editorCommand("stat", name) !== "true") editorCommand("create", name);
    editorCommand("write", name, {
      content: process.env.SYNCPEER_E2E_FILE_CONTENT ?? "created-by-syncpeer",
    });
  } else if (operation === "rename") {
    const target = process.env.SYNCPEER_E2E_RENAME_TARGET?.trim();
    if (!target) throw new Error("SYNCPEER_E2E_RENAME_TARGET is required.");
    editorCommand("rename", name, { target });
  } else if (operation === "delete") editorCommand("delete", name);
  else throw new Error(`Unknown whole-folder edit operation: ${operation}`);
  console.log(`Separate Android editor APK applied whole-folder ${operation}: ${name}.`);
};

const runWholeFolderVerify = async () => {
  folderTestConfig();
  const name = process.env.SYNCPEER_E2E_FILE_NAME?.trim() || "direct.txt";
  const expected = process.env.SYNCPEER_E2E_FILE_CONTENT;
  const expectMissing = process.env.SYNCPEER_E2E_EXPECT_MISSING === "1";
  const deadline = Date.now() + 120_000;
  let observed;
  let lastProbeError;
  while (Date.now() < deadline) {
    try {
      const exists = editorCommand("stat", name) === "true";
      if (!exists && expectMissing) return;
      if (exists && !expectMissing) {
        observed = editorCommand("read", name);
        if (expected === undefined || observed === expected) return;
      }
    } catch (error) {
      // A newly reconnected Android DocumentsProvider can briefly return an
      // empty Binder Bundle. Keep the exact-byte convergence assertion and
      // bounded deadline; do not turn a temporary empty reply into success.
      const message = error instanceof Error ? error.message : String(error);
      if (!lastProbeError) console.warn(`Android editor read probe transiently failed: ${message}`);
      lastProbeError = message;
    }
    await wait(500);
  }
  throw new Error(expectMissing
    ? `Android editor still sees deleted document: ${name} (${lastProbeError ?? "no probe error"})`
    : `Android editor did not observe convergence: ${name} (${observed ?? "missing"}; ${lastProbeError ?? "no probe error"})`);
};

const runWholeFolderConnection = async () => {
  let cdp = await launchAndroidApp(true);
  try {
    // Background syncing is explicitly opt-in. Restart to refresh the adapter policy cache.
    await enableBackgroundSyncOptIn(cdp);
    cdp.close();
    cdp = await launchAndroidApp(true);
    console.log("Android cross-app phase: opening the direct peer link.");
    if (!await openAndroidConnection(cdp)) throw new Error("Whole-folder peer did not connect.");
    const publicationTrace = await cdp.evaluate(
      'window.__syncpeerStateProbe?.()?.syncTrace?.filter(entry => /index\\.sent|index\\.received|replica\\.index|client\\.session|handshake\\.ready/.test(entry.event)).slice(0, 80) ?? []',
    ).catch(() => []);
    console.log("Android foreground sync trace:", JSON.stringify(publicationTrace));
    console.log("Android cross-app phase: direct peer link connected; handing off to background service.");
    runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
    await waitForSessionService(true, 30_000);
    console.log("Android cross-app phase: background service running; checking connected notification.");
    await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
    console.log("Android direct whole-folder session is running in the background service.");
  } finally { cdp.close(); }
};

const runWholeFolderDangerousRelease = async () => {
  const { id } = folderTestConfig();
  const cdp = await launchAndroidApp(true);
  try {
    await tauriInvoke(cdp, "syncpeer_android_release_local_copy", { request: {
      folderId: id, mode: "dangerous", confirmedText: "RELEASE LOCAL COPY",
    } }, 120_000);
    const status = await documentCommand(cdp, { operation: "status" });
    if (!status.folders.some(folder => folder.id === id && folder.browseOnly) ||
      status.pendingLocalReleases.includes(id)) {
      throw new Error("Android local release did not finish as browse-only.");
    }
    const history = await documentCommand(cdp, { operation: "localReleaseHistory" });
    if (!history.some(record => record.kind === "dangerous" && record.exception.folderId === id)) {
      throw new Error("Android local release has no signed dangerous audit record.");
    }
    console.log("Android local copy released while retaining a browse-only folder registration.");
  } finally { cdp.close(); }
};

// The provider is browse-only after release, but the UI must retain remote
// browsing and repeat refresh; explicit download must explain the missing local copy.
const verifyWholeFolderBrowseOnly = async () => {
  const { id } = folderTestConfig();
  const fileName = process.env.SYNCPEER_E2E_FILE_NAME?.trim() || "retained.txt";
  const cdp = await launchAndroidApp(true);
  try {
    const assertBrowseOnly = async (context) => {
      const status = await documentCommand(cdp, { operation: "status" });
      if (!status.folders.some(folder => folder.id === id && folder.browseOnly) ||
        status.pendingLocalReleases.includes(id)) {
        throw new Error(`Android browse-only state changed during ${context}.`);
      }
    };
    await assertBrowseOnly("post-release startup");
    if (!await openAndroidConnection(cdp)) throw new Error("Browse-only remote peer did not connect.");
    await openAndroidFolder(cdp, false, false);
    await waitForAndroidFileRow(cdp, fileName);
    await clickUiTestId(cdp, "tab-devices");
    await clickUiTestId(cdp, "tab-folders");
    await openAndroidFolder(cdp, false, false);
    await waitForAndroidFileRow(cdp, fileName);
    const remoteState = await cdp.evaluate("window.__syncpeerStateProbe?.() ?? null");
    if (!remoteState?.isConnected || remoteState.currentFolderId !== id) {
      throw new Error("Browse-only remote directory did not remain usable after tab refresh.");
    }
    await waitForUiDownloadButton(cdp, fileName);
    if (!await clickUiDownload(cdp, fileName)) {
      throw new Error("Browse-only UI did not render its download action.");
    }
    await waitForUiCondition(cdp,
      `document.body?.innerText?.includes(${JSON.stringify("Reattach local storage in Folder settings")}) === true`,
      "browse-only reattach guidance instead of impossible service transfer", 30_000);
    const state = await cdp.evaluate("window.__syncpeerStateProbe?.() ?? null");
    if (!state?.logs?.some(item => item.event === "download.browse_only.needs_storage")) {
      throw new Error("Browse-only download did not record the local-storage restriction.");
    }
    await assertBrowseOnly("remote browsing and blocked local storage");
    console.log("Android browse-only remote browsing, tab refresh and actionable download restriction passed.");
  } finally { cdp.close(); }
};

const configureSafeReleasePolicy = async (cdp, id) => {
  const membership = await documentCommand(cdp, { operation: "ownedDevices" });
  const peer = membership.devices.find(device => device.id !== membership.localDeviceId && device.state === "active");
  if (!membership.localDeviceId || !peer) throw new Error("Safe release needs two paired devices.");
  await documentCommand(cdp, { operation: "savePersonalSpaceSetting",
    path: ["folders", id, "retention"], value: { minimumCopies: 1, retentionRevision: 2,
      holders: [{ id: membership.localDeviceId, kind: "syncpeer" }, { id: peer.id, kind: "syncpeer" }] } });
};

const runWholeFolderSafeReleaseUi = async () => {
  const { id } = folderTestConfig();
  const cdp = await launchAndroidApp(false);
  try {
    await configureSafeReleasePolicy(cdp, id);
    if (!await openAndroidConnection(cdp)) throw new Error("Safe release needs a connected peer.");
    await openFolderSettings(cdp, id);
    await cdp.evaluate("window.confirm = () => true");
    await waitForUiCondition(cdp, `(() => {
      const button = [...document.querySelectorAll("button")]
        .find(element => element.textContent?.trim() === "Release after verifying online copies");
      return button instanceof HTMLButtonElement && !button.disabled;
    })()`, "safe local release button", 30_000);
    await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll("button")]
        .find(element => element.textContent?.trim() === "Release after verifying online copies");
      button?.click();
    })()`);
    await waitForUiCondition(cdp, `(() => {
      const failure = document.querySelector("p.error")?.textContent?.trim();
      if (failure) throw new Error(failure);
      return document.body.innerText.includes("Browse-only: no complete local copy is stored or shared.");
    })()`, "safe local release or its reported failure", 120_000);
    const history = await documentCommand(cdp, { operation: "localReleaseHistory" });
    if (!history.some(record => record.kind === "safe" && record.proposal.folderId === id)) {
      throw new Error("Android safe local release has no signed audit record.");
    }
    console.log("Android safe local copy release verified an online peer and kept browse-only access.");
  } finally { cdp.close(); }
};

const runWholeFolderSafeRelease = async () => {
  const { id } = folderTestConfig();
  const cdp = await connectCdp();
  try {
    await configureSafeReleasePolicy(cdp, id);
    await tauriInvoke(cdp, "syncpeer_android_release_local_copy", { request: { folderId: id, mode: "safe" } }, 120_000);
    const status = await documentCommand(cdp, { operation: "status" });
    if (!status.folders.some(folder => folder.id === id && folder.browseOnly) ||
      status.pendingLocalReleases.includes(id)) {
      throw new Error("Android safe release did not finish as browse-only.");
    }
    const history = await documentCommand(cdp, { operation: "localReleaseHistory" });
    if (!history.some(record => record.kind === "safe" && record.proposal.folderId === id)) {
      throw new Error("Android safe local release has no signed audit record.");
    }
    console.log("Android service verified an online peer and released only its local copy.");
  } finally { cdp.close(); }
};

// For a disposable fresh-install emulator: the only required first-run screen
// asks for a device name. Personal Space remains optional under Settings.
const runAndroidOnboardingSmoke = async () => {
  runAdb(["logcat", "-c"]);
  const cdp = await launchAndroidApp(true);
  try {
    const screen = "[data-testid='device-name-onboarding']";
    await waitForUiCondition(cdp,
      `document.querySelector(${JSON.stringify(screen)}) instanceof HTMLElement`,
      "full-screen device naming on a fresh installation", 45_000);
    const geometry = await cdp.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(screen)});
      if (!root) return { missing: true };
      const rect = root.getBoundingClientRect();
      return {
        x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        innerWidth, innerHeight, screenWidth: screen.width, screenHeight: screen.height,
        computedMinHeight: getComputedStyle(root).minHeight,
        computedWidth: getComputedStyle(root).width,
        tabs: Boolean(document.querySelector("[data-testid='tab-devices']")),
        personalSpace: Boolean(document.querySelector("[data-testid='personal-space-onboarding']")),
        parentWidth: root.parentElement?.getBoundingClientRect().width,
        bodyHeight: document.body.getBoundingClientRect().height,
      };
    })()`);
    if (geometry.missing || geometry.tabs || geometry.personalSpace ||
      geometry.width < geometry.innerWidth - 1 || geometry.height < geometry.innerHeight - 1) {
      throw new Error(`Fresh Android onboarding is not a standalone full-screen name step: ${JSON.stringify(geometry)}`);
    }
    await completeAndroidDeviceNaming(cdp, "Android smoke device");
    await waitForUiCondition(cdp,
      `Boolean(document.querySelector("[data-testid='first-peer-invitation']"))`,
      "first peer invitation after device-name confirmation", 60_000);
    await cdp.evaluate(`(() => {
      const button = document.querySelector("[data-testid='first-peer-manual']");
      if (!(button instanceof HTMLButtonElement)) throw new Error("Manual first-peer action is unavailable.");
      button.click();
      return true;
    })()`);
    await waitForUiCondition(cdp,
      `document.activeElement?.getAttribute('data-testid') === 'new-peer-device-id'`,
      "manual peer ID entry focused without automatic authorization", 30_000);
    if (await cdp.evaluate(`document.querySelector("[data-testid='new-peer-device-id']")?.value`) !== "") {
      throw new Error("A new peer was implicitly configured before entering its device ID.");
    }
    const errors = runAdb(["logcat", "-d", "-s", "Tauri/Console:E"]);
    if (errors.includes("effect_update_depth_exceeded")) {
      throw new Error("Svelte effect update loop reappeared in the Android WebView.");
    }
    console.log("Android WebView full-screen name-only onboarding and navigation smoke passed.");
  } finally { cdp.close(); }
};

const runAndroidLocalResetAcceptance = async () => {
  if (process.env.SYNCPEER_ANDROID_RESET_EMULATOR !== "1" ||
    runAdb(["shell", "getprop", "ro.kernel.qemu"]).trim() !== "1") {
    throw new Error("Local reset acceptance requires an explicitly authorized disposable Android emulator.");
  }
  const outside = "/sdcard/Download/syncpeer-reset-acceptance-fixture.txt";
  runAdb(["shell", "touch", outside]);
  let cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    const original = await tauriInvoke(cdp, "syncpeer_get_default_device_id");
    if (typeof original !== "string" || !original) throw new Error("Reset fixture identity was not created.");
    // clearApplicationUserData kills the invoking process, often tearing down
    // the DevTools connection before evaluate() can receive its return value.
    try {
      await cdp.evaluate(`(() => {
        const invoke = globalThis.__TAURI__?.core?.invoke ?? globalThis.__TAURI_INTERNALS__?.invoke;
        if (typeof invoke !== "function") throw new Error("Native reset command is unavailable.");
        void invoke("syncpeer_reset_local_data", { confirmation: "RESET LOCAL DATA" }).catch(() => {});
        return "issued";
      })()`);
    } catch (error) {
      if (!/CDP connection failed|CDP connection closed|WebSocket.*closed|Target closed/i.test(String(error))) throw error;
    }
    await waitForPackageStopped(45_000);
    cdp.close();
    cdp = await launchAndroidApp();
    await waitForUiCondition(cdp,
      `Boolean(document.querySelector("[data-testid='device-name-onboarding']"))`,
      "fresh device-name onboarding after native local reset", 90_000);
    const replacement = await tauriInvoke(cdp, "syncpeer_get_default_device_id");
    if (!replacement || replacement === original) throw new Error("Native local reset retained the previous app-managed identity.");
    if (!runAdb(["shell", "ls", outside]).includes("syncpeer-reset-acceptance-fixture.txt")) {
      throw new Error("Native local reset affected an external storage fixture.");
    }
    console.log("Android native local reset passed: process cleared, fresh onboarding and identity, external data retained.");
  } finally {
    cdp.close();
    runAdb(["shell", "rm", "-f", outside]);
  }
};
/** Confirm native storage-format detection and reset without using a real phone. */
const runAndroidStorageFormatResetAcceptance = async () => {
  if (process.env.SYNCPEER_ANDROID_RESET_EMULATOR !== "1" ||
    runAdb(["shell", "getprop", "ro.kernel.qemu"]).trim() !== "1") {
    throw new Error("Storage-format reset acceptance requires a disposable emulator.");
  }
  const marker = "no_backup/syncpeer/.syncpeer-storage-format.json";
  const outside = "/sdcard/Download/syncpeer-storage-version-acceptance.txt";
  runAdb(["shell", "touch", outside]);
  let cdp = await launchAndroidApp(true);
  try {
    await ensurePeerDocumentVault(cdp);
    const previousId = await tauriInvoke(cdp, "syncpeer_get_default_device_id");
    if (typeof previousId !== "string" || !previousId) throw new Error("Missing fixture identity.");
    cdp.close();
    runAdb(["shell", "am", "force-stop", packageName]);
    await waitForPackageStopped();
    // Change only the test fixture marker, not the protected profile or key.
    runAdb(["shell", "run-as", packageName, "sed", "-i", "s/:2}/:1}/", marker]);
    const originalMarker = runAdb(["shell", "run-as", packageName, "cat", marker]);
    if (!originalMarker.includes('"version":1')) throw new Error("Format v1 fixture was not installed.");
    cdp = await launchAndroidApp();
    try {
      await waitForUiCondition(cdp,
        'Boolean(document.querySelector("[data-testid=reset-unrecognized-private-storage]"))',
        "version mismatch recovery action", 20_000);
    } catch (error) {
      const state = await cdp.evaluate('({ message: document.querySelector(".error-banner-panel")?.textContent ?? "", body: document.body?.innerText?.slice(0, 700) ?? "" })');
      let nativeError = "none";
      try { await tauriInvoke(cdp, "syncpeer_document_command", { request: { operation: "status" } }); }
      catch (failure) { nativeError = String(failure).slice(0, 300); }
      throw new Error(`Mismatch recovery UI absent: ${JSON.stringify(state)}; native: ${nativeError}`, { cause: error });
    }
    const message = await cdp.evaluate('document.querySelector(".error-banner-panel")?.textContent ?? ""');
    if (!/format v1/.test(message) || !/requires v2/.test(message)) {
      throw new Error("Storage mismatch did not include both format versions.");
    }
    if (runAdb(["shell", "run-as", packageName, "cat", marker]) !== originalMarker) {
      throw new Error("Startup silently rewrote incompatible storage.");
    }
    // The native reset closes the process; only test a pre-confirmed action.
    try {
      await cdp.evaluate('(() => { const invoke = globalThis.__TAURI__?.core?.invoke ?? globalThis.__TAURI_INTERNALS__?.invoke; if (!invoke) throw new Error("Native reset unavailable"); void invoke("syncpeer_reset_local_data", { confirmation: "RESET LOCAL DATA" }).catch(() => {}); return true; })()');
    } catch (error) {
      if (!/CDP connection failed|CDP connection closed|WebSocket.*closed|Target closed/i.test(String(error))) throw error;
    }
    await waitForPackageStopped(45_000);
    cdp.close();
    cdp = await launchAndroidApp();
    await waitForUiCondition(cdp,
      'Boolean(document.querySelector("[data-testid=device-name-onboarding]"))',
      "fresh onboarding after incompatible-storage reset", 90_000);
    const replacement = await tauriInvoke(cdp, "syncpeer_get_default_device_id");
    if (!replacement || replacement === previousId) throw new Error("Reset retained old identity.");
    if (!runAdb(["shell", "ls", outside]).includes("syncpeer-storage-version-acceptance.txt")) {
      throw new Error("Reset affected external storage.");
    }
    console.log("Android v1/v2 incompatibility, recovery UI, confirmed reset and fresh identity E2E passed.");
  } finally {
    cdp.close();
    runAdb(["shell", "rm", "-f", outside]);
  }
};


const main = async () => {
  runAdb(["wait-for-device"], 60_000);

  const devices = listDevices();
  if (devices.length !== 1) {
    throw new Error(`Expected exactly one adb device, found ${devices.length}`);
  }

  let installedPath = "";
  const packageDeadline = Date.now() + 30_000;
  while (!installedPath && Date.now() < packageDeadline) {
    try { installedPath = runAdb(["shell", "pm", "path", packageName], 5_000).trim(); }
    catch { /* Android's package manager can lag behind sys.boot_completed after a cold start. */ }
    if (!installedPath) await wait(250);
  }
  if (!installedPath) {
    throw new Error(
      `Android package ${packageName} is not installed; build and install the debug APK first.`,
    );
  }

  const sdkVersion = androidSdkVersion();
  if (expectedSdk && sdkVersion !== expectedSdk) {
    throw new Error(`Expected Android API ${expectedSdk}, found API ${sdkVersion}.`);
  }
  grantNotificationPermission();

  if (hasArgument("--dump-native-session-events")) {
    const cdp = await launchAndroidApp();
    try { console.log("Android native connection milestones (redacted):",
      JSON.stringify(await readNativeSessionMilestones(cdp))); }
    finally { cdp.close(); }
    return;
  }
  if (legacySmoke) {
    await runLegacyAndroidSmoke();
    return;
  }
  if (hasArgument("--onboarding-smoke")) {
    await runAndroidOnboardingSmoke();
    return;
  }
  if (hasArgument("--provider-header-smoke")) {
    await runProviderHeaderSmoke();
    return;
  }
  if (hasArgument("--storage-format-reset")) {
    await runAndroidStorageFormatResetAcceptance();
    return;
  }
  if (hasArgument("--local-reset-acceptance")) {
    await runAndroidLocalResetAcceptance();
    return;
  }
  if (hasArgument("--startup-smoke")) {
    const cdp = await launchAndroidApp(true);
    try {
      const response = await tauriInvoke(cdp, "syncpeer_document_command", {
        request: { operation: "status" },
      });
      if (!response.result?.vault) throw new Error("Android document runtime did not initialize.");
      console.log(`API ${sdkVersion} started the normal Syncpeer UI and document runtime.`);
    } finally { cdp.close(); }
    return;
  }
  if (hasArgument("--status-latency-smoke") || hasArgument("--status-contention-smoke")) {
    const cdp = await launchAndroidApp(true);
    try {
      const coldStarted = performance.now();
      const initial = await documentCommand(cdp, { operation: "status" });
      const coldStartStatusMs = Math.round(performance.now() - coldStarted);
      if (!initial?.vault) throw new Error("Android cold-start status did not return vault state.");
      await ensurePeerDocumentVault(cdp);
      const samples = [];
      for (const operation of ["status", "cacheRegistrations", "status", "cacheRegistrations",
        "status", "cacheRegistrations", "status", "cacheRegistrations"]) {
        const started = performance.now();
        const result = await documentCommand(cdp, { operation });
        if (result?.vault?.phase !== "unlocked") throw new Error(`Android ${operation} returned a locked vault.`);
        samples.push({ operation, durationMs: Math.round(performance.now() - started) });
      }
      const concurrent = hasArgument("--status-contention-smoke")
        ? await Promise.all(Array.from({ length: 24 }, async (_, index) => {
          const operation = ["status", "cacheRegistrations", "ownedDevices", "connectionPasswords"][index % 4];
          const started = performance.now();
          const result = await documentCommand(cdp, { operation });
          if (operation === "status" || operation === "cacheRegistrations") {
            if (result?.vault?.phase !== "unlocked") throw new Error(`Concurrent ${operation} lost vault state.`);
          } else if (operation === "ownedDevices" && !Array.isArray(result?.devices)) {
            throw new Error("Concurrent ownedDevices returned invalid membership.");
          } else if (operation === "connectionPasswords" && (!result || typeof result !== "object")) {
            throw new Error("Concurrent connectionPasswords failed.");
          }
          return { operation, durationMs: Math.round(performance.now() - started) };
        })) : [];
      const maxDurationMs = Math.max(coldStartStatusMs, ...samples.map(sample => sample.durationMs),
        ...concurrent.map(sample => sample.durationMs));
      console.log(`Android document status latency (API ${sdkVersion}): ${JSON.stringify({ coldStartStatusMs, samples, concurrent, maxDurationMs })}`);
      const budgetMs = Number(process.env.SYNCPEER_ANDROID_STATUS_BUDGET_MS ?? 10_000);
      if (!Number.isFinite(budgetMs) || budgetMs <= 0 || maxDurationMs > budgetMs) {
        throw new Error(`Android status latency ${maxDurationMs}ms exceeded budget ${budgetMs}ms.`);
      }
    } finally { cdp.close(); }
    return;
  }


  const deviceIdPath = argumentValue("--write-device-id");
  if (deviceIdPath) {
    const cdp = await launchAndroidApp(true);
    try {
      const deviceId = await tauriInvoke(cdp, "syncpeer_get_default_device_id");
      fs.writeFileSync(deviceIdPath, `${deviceId}\n`, { mode: 0o600 });
    } finally {
      cdp.close();
    }
    return;
  }

  const runtimeProbePath = argumentValue("--probe-document-runtime");
  if (runtimeProbePath) {
    const cdp = await launchAndroidApp(true);
    let supported = false;
    let lastFailure = "";
    try {
      // JavaScriptSandbox and the Android service can take time to initialize
      // immediately after the first fresh install. A single failed status RPC
      // is not evidence that the runtime is unsupported; retry but never skip
      // real-peer acceptance if it remains unavailable.
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        try {
          await tauriInvoke(cdp, "syncpeer_document_command", {
            request: { operation: "status" },
          }, 30_000);
          supported = true;
          break;
        } catch (error) {
          lastFailure = String(error).slice(0, 500);
          await wait(1_000);
        }
      }
    } finally {
      cdp.close();
    }
    if (!supported) console.error(`Android document runtime never became ready: ${lastFailure}`);
    fs.writeFileSync(runtimeProbePath, supported ? "supported\n" : "unsupported\n", { mode: 0o600 });
    return;
  }

  if (hasArgument("--recovery-acceptance")) {
    await runRecoveryAcceptance();
    return;
  }

  const pairingInvitationPath = argumentValue("--pairing-invitation");
  if (hasArgument("--pairing-owner")) {
    if (!pairingInvitationPath) throw new Error("--pairing-invitation is required.");
    await runPairingInvitation(pairingInvitationPath);
    return;
  }
  if (hasArgument("--pairing-join")) {
    if (!pairingInvitationPath) throw new Error("--pairing-invitation is required.");
    await runPairingJoin(pairingInvitationPath);
    return;
  }
  if (hasArgument("--verify-received-folder")) {
    await verifyReceivedFolderCredential();
    return;
  }
  if (hasArgument("--prepare-whole-folder")) {
    await prepareWholeFolder();
    return;
  }
  if (hasArgument("--grant-whole-folder-editor")) {
    await grantEditorFolder();
    await waitForEditorGrant();
    console.log("Separate Android editor APK received the whole-folder SAF grant.");
    return;
  }
  if (hasArgument("--verify-offline-editor")) {
    verifyOfflineEditorAfterColdStart();
    return;
  }
  if (hasArgument("--write-document-folder")) {
    await runDocumentFolderWrite();
    return;
  }
  if (hasArgument("--edit-whole-folder")) {
    await runWholeFolderEdit();
    return;
  }
  if (hasArgument("--verify-whole-folder")) {
    await runWholeFolderVerify();
    return;
  }
  if (hasArgument("--connect-whole-folder")) {
    await runWholeFolderConnection();
    return;
  }
  if (hasArgument("--release-whole-folder-dangerous")) {
    await runWholeFolderDangerousRelease();
    return;
  }
  if (hasArgument("--release-whole-folder-safe")) {
    await runWholeFolderSafeRelease();
    return;
  }
  if (hasArgument("--release-whole-folder-safe-ui")) {
    await runWholeFolderSafeReleaseUi();
    return;
  }
  if (hasArgument("--verify-browse-only-ui")) {
    await verifyWholeFolderBrowseOnly();
    return;
  }

  if (hasArgument("--peer-conversion")) {
    await runPeerConversionSmoke();
    return;
  }
  if (hasArgument("--peer-connect-smoke")) {
    await runPeerConnectSmoke();
    return;
  }
  if (hasArgument("--peer-startup-auto-connect")) {
    await runPeerStartupAutoConnect();
    return;
  }
  if (hasArgument("--peer-connection-latency")) {
    await runPeerConnectionPerformance();
    return;
  }
  if (hasArgument("--peer-password-stability")) {
    await runPeerPasswordStability();
    return;
  }
  if (hasArgument("--peer-switch-approval")) {
    await runPeerSwitchApproval();
    return;
  }
  if (hasArgument("--peer-cross-app")) {
    await runPeerCrossAppWorkflow();
    return;
  }
  if (hasArgument("--peer-keepass-interrupt")) {
    await preparePeerPowerCutSession();
    await runKeepassInterruptedSave({
      runAdb, wait, editorCommand, peerHostFolder,
      restartDocumentRuntime: async () => {
        // Stop the runtime before dropping the writer; the latter would otherwise
        // cause Android to invoke onRelease and commit the partial bytes.
        runAdb(["shell", "am", "force-stop", packageName]);
        await waitForPackageStopped();
        runAdb(["shell", "am", "force-stop", "dev.syncpeer.synthetic.editor"]);
        const cdp = await launchAndroidApp(true);
        try {
          await ensurePeerDocumentVault(cdp);
          if (!await openAndroidConnection(cdp)) throw new Error("Interrupted KDBX: peer did not reconnect.");
          runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
          await waitForSessionService(true, 30_000);
          await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
        } finally { cdp.close(); }
        await waitForEditorGrant();
      },
    });
    return;
  }
  if (hasArgument("--peer-keepass") || hasArgument("--peer-keepass-tree")) {
    await preparePeerPowerCutSession();
    await runKeepassAcceptance({
      runAdb, wait, captureUiHierarchy, recoverEmulatorAnr, nodeBounds,
      tapDocumentUiText, tapDocumentUiContentDescription, editorCommand,
      scanPeerFolder, peerHostFolder, peerGuiUrl, peerApiKey, targetFolderId, targetFolderTitle,
      listCachedFiles: () => freshDocumentCommand({ operation: "folderFiles", folderId: targetFolderId }),
      treeGrantOnly: hasArgument("--peer-keepass-tree"),
      appPackage: packageName,
      editorPackage,
      syncpeerState: process.env.SYNCPEER_KEEPASS_TREE_STATE ?? "foreground",
      rebootAndReconnect: async () => {
        runAdb(["reboot"], 10_000);
        await waitForAndroidBoot();
        runAdb(["shell", "input", "keyevent", "82"]);
        runAdb(["reverse", `tcp:${directPort}`, `tcp:${directPort}`]);
        const cdp = await launchAndroidApp(true);
        try {
          if (!await openAndroidConnection(cdp)) throw new Error("KeePass reboot: peer did not reconnect.");
          runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
          await waitForSessionService(true, 30_000);
          await waitForSessionNotificationText("Peer session connected; selected sync is ready.", 120_000);
        } finally { cdp.close(); }
      },
    });
    return;
  }
  if (hasArgument("--session-policy-transition")) {
    await runSessionPolicyTransition();
    return;
  }
  if (hasArgument("--session-grace")) {
    await runSessionGrace();
    return;
  }
  if (hasArgument("--peer-power-cut-setup")) {
    await preparePeerPowerCutSession();
    return;
  }
  if (hasArgument("--prepare-concurrent-playback")) {
    await prepareConcurrentPlayback();
    return;
  }
  if (hasArgument("--verify-concurrent-playback")) {
    await verifyConcurrentPlayback();
    return;
  }
  if (hasArgument("--verify-sustained-playback")) {
    await verifySustainedPlayback();
    return;
  }
  if (hasArgument("--prepare-transfer-power-cut")) {
    await preparePeerTransferPowerCut();
    return;
  }
  if (hasArgument("--verify-transfer-power-cut")) {
    await verifyPeerTransferPowerCut();
    return;
  }
  if (hasArgument("--verify-transfer-no-power-cut")) {
    await verifyPeerTransferPowerCut(false);
    return;
  }
  if (hasArgument("--prepare-edit-power-cut")) {
    await preparePeerEditPowerCut();
    return;
  }
  if (hasArgument("--verify-edit-power-cut")) {
    await verifyPeerEditPowerCut();
    return;
  }

  if (modernSmoke) {
    await runModernAndroidServiceSmoke();
    return;
  }

  if (process.env.SYNCPEER_ANDROID_NETWORK_ONLY === "1") {
    runAdb(["shell", "am", "force-stop", packageName]);
    runAdb(["shell", "monkey", "-p", packageName, "1"]);
    await wait(1_000);
    await assertForeground();
    await runOptionalAndroidNetworkWorkflow();
    console.log(`Android network E2E passed for ${packageName}.`);
    return;
  }

  execFileSync("bash", [
    "packages/tauri-shell/src-tauri/gen/android/gradlew",
    "-p", "packages/tauri-shell/src-tauri/gen/android",
    ":tauri-plugin-syncpeer-android:connectedDebugAndroidTest",
    "--no-daemon", "--console=plain",
  ], {
    stdio: "inherit",
    timeout: 900_000,
    env: {
      ...process.env,
      ...(requireDocumentRuntime ? { SYNCPEER_REQUIRE_DOCUMENT_RUNTIME: "1" } : {}),
    },
  });
  if (requireDocumentRuntime || rebootForDocumentRuntimeCheck) {
    // Gradle removes its test package after the suite. Install a fresh synthetic
    // fixture for process/reboot acceptance sequences, then remove it below.
    const testApk = "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/build/outputs/apk/androidTest/debug/tauri-plugin-syncpeer-android-debug-androidTest.apk";
    // The debug instrumentation APK carries the ~230 MB unstripped native
    // library. Streaming install on a cold API 29 emulator exceeds 60 seconds.
    runAdb(["install", "--no-streaming", "-r", testApk], 180_000);
    try {
      if (rebootForDocumentRuntimeCheck) {
        runDocumentInstrumentation("rememberedSecretSurvivesRebootPhase", "vaultRebootPhase", "seed");
        console.log("Rebooting Android to verify the device-protected unlock secret survives reboot.");
        runAdb(["reboot"], 10_000);
        await waitForAndroidBoot();
        runDocumentInstrumentation("rememberedSecretSurvivesRebootPhase", "vaultRebootPhase", "load");
        console.log("Android Keystore-backed unlock secret survived a real reboot.");
      }
      if (requireDocumentRuntime) {
        for (const phase of ["seed", "unlocked", "lock", "locked"]) {
          runDocumentInstrumentation(
            phase === "seed" ? "pickerUsesRegisteredEncryptedFilesAndKeystoreWithoutAnActivity" : "vaultReopensAfterProcessRestart",
            "documentsRestartPhase",
            phase,
          );
        }
        console.log("Android document vault process-restart and persistent-lock checks passed.");
      }
    } finally { runAdb(["uninstall", "dev.syncpeer.plugin.android.test"]); }
  }
  await runAndroidDocumentsProviderChecks();

  runAdb(["shell", "am", "force-stop", packageName]);
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await wait(1_000);
  await assertForeground();

  if (process.env.SYNCPEER_ANDROID_FILESYSTEM_ONLY === "1") {
    const cdp = await connectCdp();
    try { await runAndroidFilesystemChecks(cdp); } finally { cdp.close(); }
    return;
  }

  runAdb(["shell", "input", "keyevent", "KEYCODE_HOME"]);
  await wait(300);
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await wait(1_000);
  await assertForeground();

  const lifecycleCdp = await connectCdp();
  try {
    await runAndroidFilesystemChecks(lifecycleCdp);
    await runUserInitiatedTransferLifecycle(lifecycleCdp);
  } finally {
    lifecycleCdp.close();
    stopTransferService();
  }

  if (process.env.SYNCPEER_ANDROID_NOTIFICATION_ONLY === "1") {
    await runAndroidDownloadNotificationRegression();
    console.log(`Android download notification regression passed for ${packageName}.`);
    return;
  }

  runAdb(["shell", "am", "force-stop", packageName]);
  runAdb(["shell", "monkey", "-p", packageName, "1"]);
  await wait(1_000);
  await assertForeground();
  await runOptionalAndroidNetworkWorkflow();

  console.log(`Android E2E smoke and background-transfer lifecycle passed for ${packageName}.`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});

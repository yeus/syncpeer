import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Android real-peer speed harness.
 *
 * The device measurement reuses the existing Android + Syncthing transfer-only
 * E2E: it installs/launches the packaged app, connects to a disposable
 * Syncthing fixture and waits for a 20 MiB encrypted transfer. The Node
 * benchmark owns the synthetic-tree and HTTP-fetch comparison; this harness
 * records the real app/device throughput that the sandbox cannot produce.
 *
 * Not run in the normal headless suite. A missing SDK, APK or connected device
 * is reported as "not-run" with exit code 2 rather than a successful result.
 */
export const parseAndroidSpeedOutput = (output: string) => {
  const interval = /Android ([\d.]+) MiB transfer integrity E2E passed[^;]*; total test interval (\d+)ms/.exec(output);
  const sizeMiB = interval ? Number(interval[1]) : null;
  const intervalMs = interval ? Number(interval[2]) : null;
  return {
    sizeMiB,
    intervalMs,
    intervalMiBPerSecond: sizeMiB !== null && intervalMs !== null && intervalMs > 0
      ? Number((sizeMiB / (intervalMs / 1000)).toFixed(2)) : null,
    includesSetup: true,
  };
};

const main = async (): Promise<void> => {
  if (!process.argv.includes("--speed-benchmark")) {
    console.log("Usage: node --experimental-strip-types scripts/test-android-speed.ts --speed-benchmark");
    process.exitCode = 2;
    return;
  }
  const apk = "packages/tauri-shell/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk";
  const missing: string[] = [];
  if (!process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT) {
    missing.push("ANDROID_HOME or ANDROID_SDK_ROOT");
  }
  if (!existsSync(apk)) missing.push(apk);
  try {
    const devices = execFileSync("adb", ["devices"], { encoding: "utf8", timeout: 10_000 });
    if (!devices.split("\n").some(line => /\tdevice$/.test(line.trim()))) {
      missing.push("connected Android device/emulator");
    }
  } catch {
    missing.push("adb");
  }
  if (missing.length > 0) {
    console.log(JSON.stringify({ status: "not-run", reason: "Android speed benchmark prerequisites are unavailable.",
      missing }, null, 2));
    process.exitCode = 2;
    return;
  }

  const child = spawn(process.execPath, ["--import", "tsx", "scripts/test-android-peer.ts"], {
    env: {
      ...process.env,
      SYNCPEER_ANDROID_PEER_TRANSFER_ONLY: "1",
      SYNCPEER_E2E_LARGE_FILE_SIZE: String(20 * 1024 * 1024),
      SYNCPEER_ANDROID_DOWNLOAD_TIMEOUT_MS: process.env.SYNCPEER_ANDROID_DOWNLOAD_TIMEOUT_MS ?? "240000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); process.stdout.write(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); process.stderr.write(chunk); });
  const code = await new Promise<number | null>(resolve => child.once("exit", resolve));
  const parsed = parseAndroidSpeedOutput(output);
  const report = {
    status: code === 0 ? "passed" : "failed",
    exitCode: code,
    workloadBytes: parsed.sizeMiB === null ? 20 * 1024 * 1024 : Math.round(parsed.sizeMiB * 1024 * 1024),
    intervalMs: parsed.intervalMs,
    intervalMiBPerSecond: parsed.intervalMiBPerSecond,
    includesSetup: parsed.includesSetup,
    note: "Android app + Syncthing real-peer transfer; throughput is the reported test interval, including setup, publication and digest. The Node benchmark owns the synthetic-tree/HTTP comparison; run it with npm run test:sync-benchmark.",
  };
  console.log(`\nandroid speed benchmark ${JSON.stringify(report)}`);
  process.exitCode = code === 0 ? 0 : 1;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reserve 100 Android build numbers per patch:
 * alpha 1–29, beta 30–59, rc 60–89, stable 99.
 * This preserves in-place upgrades across prereleases, stable releases,
 * and the subsequent patch/minor releases. Old alpha.1 used Tauri's
 * semver-only 7000; alpha.2 and later codes are strictly greater.
 */
export const androidVersionCode = (version) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/.exec(version);
  if (!match) throw new Error(`Unsupported Android release version: ${version}`);
  const [, majorRaw, minorRaw, patchRaw, channel, sequenceRaw] = match;
  const [major, minor, patch] = [majorRaw, minorRaw, patchRaw].map(Number);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) ||
      !Number.isSafeInteger(patch) || minor >= 100 || patch >= 1000) {
    throw new Error("Android versionCode exceeds its fixed semver field allocation.");
  }
  const sequence = sequenceRaw === undefined ? 0 : Number(sequenceRaw);
  if (channel && (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 29)) {
    throw new Error("Android prerelease sequence must be between 1 and 29.");
  }
  const slot = !channel ? 99 : ({ alpha: 0, beta: 30, rc: 60 })[channel] + sequence;
  const code = major * 10_000_000 + minor * 100_000 + patch * 100 + slot;
  if (!Number.isSafeInteger(code) || code < 1 || code > 2_100_000_000) {
    throw new Error("Android versionCode exceeds the Google Play Store limit.");
  }
  return code;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(fs.readFileSync(
    fileURLToPath(new URL("../packages/tauri-shell/src-tauri/tauri.conf.json", import.meta.url)), "utf8"));
  const expected = androidVersionCode(config.version);
  const actual = config.bundle?.android?.versionCode;
  if (process.argv.includes("--check")) {
    if (actual !== expected) {
      throw new Error(`Android versionCode for ${config.version} must be ${expected}, got ${actual ?? "unset"}. Run the release preparation script first.`);
    }
    console.log(`Verified Android ${config.version} versionCode ${actual}.`);
  } else {
    console.log(expected);
  }
}

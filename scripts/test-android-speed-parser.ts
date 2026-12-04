import assert from "node:assert/strict";
import test from "node:test";
import { parseAndroidSpeedOutput } from "./test-android-speed.ts";

test("Android speed harness parses the real-peer interval line", () => {
  const parsed = parseAndroidSpeedOutput(
    "Android 20 MiB transfer integrity E2E passed without a power cut; total test interval 12000ms (includes setup, publication and digest).",
  );
  assert.equal(parsed.sizeMiB, 20);
  assert.equal(parsed.intervalMs, 12_000);
  assert.equal(parsed.intervalMiBPerSecond, 1.67);
  assert.equal(parsed.includesSetup, true);
});

test("Android speed harness reports no throughput when the device phase did not run", () => {
  const parsed = parseAndroidSpeedOutput("Error: Android emulator syncpeer-api29 exited before booting.");
  assert.equal(parsed.sizeMiB, null);
  assert.equal(parsed.intervalMs, null);
  assert.equal(parsed.intervalMiBPerSecond, null);
});

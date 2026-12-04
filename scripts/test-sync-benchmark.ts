import assert from "node:assert/strict";
import test from "node:test";
import { runBenchmarkScenario, type BenchmarkReport, type SyntheticFile } from "./lan-test/peer-benchmark.ts";

const link = { bytesPerSecond: 10 * 1024 * 1024, oneWayLatencyMs: 30 };
const concurrency = 6;

const files = (count: number, size: number, prefix: string): SyntheticFile[] =>
  Array.from({ length: count }, (_, index) => ({
    path: `${prefix}-${String(index).padStart(3, "0")}.bin`,
    size,
  }));

const gateLarge = files(20, 5 * 1024 * 1024, "large");
const gateSmall = files(500, 64 * 1024, "small");

const run = async (name: string, scenarioFiles: SyntheticFile[]): Promise<BenchmarkReport> => {
  const report = await runBenchmarkScenario({
    name,
    files: scenarioFiles,
    link,
    concurrency,
    baselineRuns: Number(process.env.SYNCPEER_SYNC_BENCHMARK_BASELINE_RUNS ?? 1),
    timeoutMs: 300_000,
  });
  console.log(`sync benchmark ${name}`, JSON.stringify(report));
  assert.equal(report.verified, true);
  assert.ok(report.ratio >= 0.8,
    `${name}: sync reached ${(report.ratio * 100).toFixed(1)}% of the fetch baseline ` +
    `(${report.syncMiBps} vs ${report.baselineMiBps} MiB/s)`);
  assert.ok(report.firstFileMs <= 3_000,
    `${name}: first file took ${report.firstFileMs}ms`);
  assert.ok(report.maxGapMs <= 1_500,
    `${name}: largest inter-file gap was ${report.maxGapMs}ms`);
  return report;
};

const only = process.env.SYNCPEER_SYNC_BENCHMARK_ONLY?.trim();

test("large-file direct sync stays within 80% of the fetch baseline", { timeout: 600_000 }, async () => {
  if (only === "small") return;
  await run("large", gateLarge);
});

test("small-file direct sync stays within 80% of the fetch baseline", { timeout: 600_000 }, async () => {
  if (only === "large") return;
  await run("small", gateSmall);
});

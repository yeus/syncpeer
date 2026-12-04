import assert from "node:assert/strict";
import test from "node:test";
import { createServiceTransferScheduler } from "../packages/core/dist/sync/serviceTransferScheduler.js";

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("downloads run concurrently up to the bound while uploads stay exclusive", async () => {
  const scheduler = createServiceTransferScheduler(2);
  let activeDownloads = 0;
  let maxDownloads = 0;
  const download = async () => scheduler.runDownload(async () => {
    activeDownloads++;
    maxDownloads = Math.max(maxDownloads, activeDownloads);
    await delay(30);
    activeDownloads--;
  });
  await Promise.all([download(), download(), download(), download()]);
  assert.equal(maxDownloads, 2, "only the configured number of downloads may overlap");

  let activeUploads = 0;
  let maxUploads = 0;
  const upload = async () => scheduler.runManual(async () => {
    activeUploads++;
    maxUploads = Math.max(maxUploads, activeUploads);
    await delay(20);
    activeUploads--;
  });
  await Promise.all([upload(), upload(), upload()]);
  assert.equal(maxUploads, 1, "uploads must remain exclusive");
});

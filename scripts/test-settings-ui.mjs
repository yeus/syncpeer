import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "vite";
import { createServer as createHttpServer } from "node:http";
import { remote } from "webdriverio";

async function unusedPort() {
  const server = createNetServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForDriver(port, driver) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (driver.exitCode !== null) throw new Error("WebKitWebDriver exited before startup.");
    if (await fetch(`http://127.0.0.1:${port}/status`).then(response => response.ok).catch(() => false)) return;
    await delay(100);
  }
  throw new Error("WebKitWebDriver did not start. Run this test with an X display or xvfb-run.");
}

async function runSettingsUiTest(browser) {
  const click = async selector => browser.execute(value => document.querySelector(value)?.click(), selector);
  const clickText = async label => browser.execute(value => {
    const button = [...document.querySelectorAll("button")].find(element => element.textContent.trim() === value);
    if (!button || button.disabled) throw new Error(`Button is unavailable: ${value}`);
    button.click();
  }, label);
  const waitFor = selector => browser.waitUntil(async () => {
    const error = await browser.execute(() => document.body.dataset.testError);
    if (error) throw new Error(`Settings fixture failed: ${error}`);
    return browser.$(selector).isExisting();
  }, { timeout: 15_000, timeoutMsg: `Settings fixture did not render ${selector}.` });
  const text = () => browser.$("body").getText();
  const calls = async () => JSON.parse(await browser.$("[data-testid='calls']").getHTML(false));
  const back = async () => {
    const selector = "[data-testid='settings-back']";
    if (await browser.$(selector).isExisting()) {
      await click(selector);
      if (await browser.$(selector).isExisting()) await click(selector);
    } else await click("[data-testid$='settings-page'] > button, [data-testid='new-folder-page'] > button");
    await waitFor("[data-testid='folder-root-photos']");
  };
  const openSettings = async section => {
    await click("[data-testid='connection-settings-toggle']");
    await waitFor("[data-testid='settings-overview']");
    await click(section === "personal-space" ? "[data-testid='general-settings']" : `[data-testid='open-settings-${section}']`);
  };

  await waitFor("[data-testid='device-name-onboarding']");
  assert.equal(await browser.$("[data-testid='personal-space-onboarding']").isExisting(), false);
  assert.equal(await browser.$("[data-testid='connection-settings-toggle']").isExisting(), false);
  assert.equal(await browser.$("[data-testid='new-folder']").isExisting(), false);
  const fullScreen = await browser.execute(() => {
    const rect = document.querySelector("[data-testid='device-name-onboarding']").getBoundingClientRect();
    return rect.height >= innerHeight && rect.width >= innerWidth;
  });
  assert.equal(fullScreen, true, "First-run naming must occupy the whole screen.");
  await browser.$("[data-testid='local-name-entry']").setValue("Synthetic Laptop");
  await click("[data-testid='save-local-device-name']");
  await browser.$("[data-testid='device-name-onboarding']").waitForExist({ reverse: true });
  assert.match(await text(), /Synthetic Laptop/);
  await click("[data-testid='reset-local-name-fixture']");
  await waitFor("[data-testid='device-name-onboarding']");
  await browser.$("[data-testid='local-name-entry']").setValue("Renamed Laptop");
  await click("[data-testid='save-local-device-name']");
  await browser.$("[data-testid='device-name-onboarding']").waitForExist({ reverse: true });
  assert.equal(await browser.$("[data-testid='new-peer-device-id']").isExisting(), false);
  await click("[data-testid='open-add-device']");
  await waitFor("[data-testid='new-peer-device-id']");
  await click("[data-testid='open-add-device']");
  await openSettings("security");
  console.log("Passed: device naming is a full-screen first-run step with no other app controls.");
  await browser.execute(() => {
    const detail = [...document.querySelectorAll("summary")]
      .find(element => element.textContent.trim() === "This Device Details");
    detail?.click();
  });
  await clickText("Restore From Backup Secret");
  const backupSecret = browser.$("[data-testid='device-identity-backup-secret']");
  await backupSecret.waitForExist();
  await backupSecret.setValue("synthetic-identity-secret");
  assert.equal(await backupSecret.getAttribute("type"), "password");
  await click("[data-testid='device-identity-backup-secret-visibility']");
  assert.equal(await backupSecret.getAttribute("type"), "text");
  assert.equal(await backupSecret.getValue(), "synthetic-identity-secret");
  await click("[data-testid='device-identity-backup-secret-visibility']");
  assert.equal(await backupSecret.getAttribute("type"), "password");
  await clickText("Hide Restore");
  await back();
  console.log("Passed: device identity backup secrets are hidden by default and revealable.");
  await click("[data-testid='busy-header-fixture']");
  await waitFor("[data-testid='header-transfer'] button.transfer-open");
  assert.match(await browser.execute(() =>
    document.querySelector("[data-testid='header-transfer'] button.transfer-open")?.textContent ?? ""),
  /Syncing 1 folder · 3 files left/);
  assert.equal(await browser.$("[data-testid='header-transfer'] [role='progressbar']").isExisting(), false,
    "A count-based sync summary has no byte percentage");
  await click("[data-testid='idle-header-fixture']");
  await browser.$("[data-testid='header-transfer']").waitForExist({ reverse: true });
  console.log("Passed: the header shows a busy sync summary only while sync is active.");
  assert.equal(await browser.$("[data-testid='folder-password-photos']").isExisting(), false);
  assert.equal(await browser.$("[aria-label='Forget saved folder password']").isExisting(), false);
  await click("[data-testid='case-warning-fixture']");
  await click("[data-testid=folder-root-photos]");
  await waitFor("[data-testid=folder-settings-page]");
  assert.match(await browser.$("[data-testid=folder-settings-page] h1").getText(), /Folder settings: Photos/);
  assert.match(await text(), /Case sensitivity could not be verified/);
  assert.match(await text(), /Case-insensitive path collision/);
  await waitFor("textarea");
  assert.equal(await browser.$("textarea").getValue(), "photos-only");
  assert.doesNotMatch(await text(), /documents-only|Personal-space backup|Change master password|Synchronization defaults|synthetic-never-rendered-credential/);
  await browser.$("textarea").setValue("photos-updated");
  await clickText("Save ignore patterns");
  await browser.waitUntil(async () => (await calls()).some(call => call.operation === "saveProfileSettings"));
  const folderSave = (await calls()).findLast(call => call.operation === "saveProfileSettings");
  assert.deepEqual(folderSave.settings.folders.photos.ignorePatterns, ["photos-updated"]);
  await click("[data-testid='folder-sync-mode'] label:first-of-type input");
  await browser.waitUntil(async () => (await calls()).findLast(call => call.operation === "saveProfileSettings")
    ?.settings.folders.photos.sync === "whole-folder", { timeoutMsg: "Whole-folder sync was not saved." });
  assert.deepEqual(folderSave.settings.folders.documents.ignorePatterns, ["documents-only"]);
  await browser.execute(() => {
    const input = [...document.querySelectorAll("label")]
      .find(label => label.textContent.includes("Minimum complete copies"))?.querySelector("input");
    input.value = "4";
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await browser.waitUntil(async () => (await calls()).some(call => call.operation === "savePersonalSpaceSetting"));
  assert.deepEqual((await calls()).findLast(call => call.operation === "savePersonalSpaceSetting").path,
    ["folders", "photos", "retention"]);
  const folderSecret = browser.$("[data-testid='folder-password-photos']");
  assert.equal(await folderSecret.getAttribute("type"), "password");
  await click("[data-testid='folder-password-photos-visibility']");
  assert.equal(await folderSecret.getAttribute("type"), "text");
  assert.equal(await folderSecret.getValue(), "synthetic-folder-password");
  await click("[data-testid='folder-password-photos-visibility']");
  assert.equal(await folderSecret.getAttribute("type"), "password");
  await click("[data-testid='unlock-folder-photos']");
  assert.equal((await calls()).findLast(call => call.operation === "saveFolderPassword").folderId, "photos");
  await back();
  await click("[data-testid='folder-root-photos']");
  await waitFor("[data-testid='folder-password-toggle']");
  assert.equal(await browser.$("[data-testid='folder-password-photos']").isExisting(), false);
  await click("[data-testid='folder-password-toggle']");
  await waitFor("[data-testid='folder-password-photos']");
  const sameRow = await browser.execute(() => {
    const unlock = document.querySelector("[data-testid='unlock-folder-photos']").getBoundingClientRect();
    const forget = document.querySelector("[aria-label='Forget saved folder password']").getBoundingClientRect();
    return unlock.top === forget.top;
  });
  assert.equal(sameRow, true);
  await click("[data-testid='folder-password-toggle']");
  assert.equal(await browser.$("[data-testid='folder-password-photos']").isExisting(), false);

  await clickText("Use an existing local folder");
  await waitFor("[data-testid='folder-conversion-preview']");
  assert.match(await text(), /1 file\(s\) already identical in Syncpeer's stored copy/);
  assert.match(await text(), /1 conflict\(s\)/);
  assert.match(await text(), /1 remote file\(s\) to copy into this folder/);
  const previewCall = (await calls()).findLast(call => call.operation === "folderConversionPreview");
  assert.equal(previewCall.nativeRootId, "synthetic-native-root");
  // The connected peer's file list is passed along so the preview can recognize the folder.
  assert.equal(previewCall.peerListing.sourceDeviceId, "synthetic-owned-peer");
  const peerSummary = await browser.$("[data-testid='folder-conversion-peer']").getText();
  assert.match(peerSummary, /3 file\(s\) identical to the peer/);
  assert.match(peerSummary, /1 file\(s\) with different content/);
  assert.match(peerSummary, /2 file\(s\) only in this directory/);
  assert.equal(await browser.$("[data-testid='folder-conversion-cancel']").isEnabled(), true);
  await click("[data-testid='folder-conversion-cancel']");
  await browser.waitUntil(async () => await browser.execute(() => document.body.dataset.forgotRoot) ===
    "synthetic-native-root");

  await clickText("Use an existing local folder");
  await waitFor("[data-testid='folder-conversion-preview']");
  await click("[data-testid='folder-conversion-confirm']");
  await browser.waitUntil(async () => (await calls()).some(call => call.operation === "startFolderConversion"));
  const startCall = (await calls()).findLast(call => call.operation === "startFolderConversion");
  assert.equal(startCall.planHash, "synthetic-conversion-plan");
  assert.equal(startCall.confirm, true);

  await click("[data-testid='conversion-refusal-fixture']");
  await clickText("Use an existing local folder");
  await waitFor("[data-testid='folder-conversion-preview']");
  assert.match(await text(), /Synthetic conversion refusal/);
  await click("[data-testid='folder-conversion-cancel']");
  // Without a connection the preview sends no list and says that none is available.
  await click("[data-testid='peer-offline-fixture']");
  await clickText("Use an existing local folder");
  await waitFor("[data-testid='folder-conversion-preview']");
  assert.equal("peerListing" in (await calls()).findLast(call => call.operation === "folderConversionPreview"), false);
  assert.match(await text(), /No file list from the peer is available yet/);
  assert.equal(await browser.$("[data-testid='folder-conversion-confirm']").isEnabled(), false);
  await click("[data-testid='folder-conversion-cancel']");

  // A directory the system picker refuses (Downloads itself) is reachable through
  // an explicit all-files direct path; the preview still runs read-only.
  await clickText("Use an existing local folder");
  await waitFor("[data-testid='folder-conversion-preview']");
  await click("[data-testid='conversion-direct-mode']");
  await waitFor("[data-testid='conversion-direct-grant']");
  assert.equal(await browser.$("[data-testid='conversion-direct-path']").isExisting(), false,
    "a direct path is only offered after all-files access");
  await click("[data-testid='conversion-direct-grant']");
  await waitFor("[data-testid='conversion-direct-path']");
  await click("[data-testid='conversion-direct-browse']");
  await waitFor("[data-testid='direct-path-picker']");
  const rootFolders = await browser.execute(() =>
    [...document.querySelectorAll("[data-testid='direct-path-folder']")]
      .map(button => button.textContent?.trim()));
  assert.deepEqual([...rootFolders].sort(), ["DCIM", "Documents", "Download"]);
  await browser.execute(() => {
    const button = [...document.querySelectorAll("[data-testid='direct-path-folder']")]
      .find(element => element.textContent?.trim() === "Download");
    if (!button) throw new Error("Download folder is unavailable.");
    button.click();
  });
  await browser.waitUntil(async () =>
    (await browser.$("[data-testid='direct-path-current']").getText()) === "/storage/emulated/0/Download",
  { timeout: 15_000, timeoutMsg: "The direct-path picker did not open Download." });
  assert.match(await browser.$("[data-testid='direct-path-picker']").getText(), /Syncpeer/);
  await clickText("Up");
  await browser.waitUntil(async () =>
    (await browser.$("[data-testid='direct-path-current']").getText()) === "/storage/emulated/0",
  { timeout: 15_000, timeoutMsg: "The direct-path picker did not navigate up." });
  await browser.execute(() => {
    const button = [...document.querySelectorAll("[data-testid='direct-path-folder']")]
      .find(element => element.textContent?.trim() === "Download");
    if (!button) throw new Error("Download folder is unavailable after navigating up.");
    button.click();
  });
  await browser.waitUntil(async () =>
    (await browser.$("[data-testid='direct-path-current']").getText()) === "/storage/emulated/0/Download",
  { timeout: 15_000, timeoutMsg: "The direct-path picker did not reopen Download." });
  await click("[data-testid='direct-path-use']");
  await browser.waitUntil(async () =>
    (await browser.$("[data-testid='conversion-direct-path']").getValue()) === "/storage/emulated/0/Download",
  { timeout: 15_000, timeoutMsg: "The selected directory was not written to the path field." });
  assert.equal(await browser.$("[data-testid='direct-path-picker']").isExisting(), false);
  await browser.execute(() => { delete document.body.dataset.forgotRoot; });
  await click("[data-testid='conversion-direct-preview']");
  await waitFor("[data-testid='folder-conversion-preview']");
  await browser.waitUntil(async () => await browser.execute(() => document.body.dataset.forgotRoot) ===
    "synthetic-native-root", { timeout: 15_000,
      timeoutMsg: "A superseded SAF preview must not leave its root mapped." });
  const directCalls = await calls();
  assert.equal(directCalls.some(call => call.operation === "requestAllFilesAccess"), true);
  assert.equal(directCalls.findLast(call => call.operation === "registerDirectFolder").path,
    "/storage/emulated/0/Download");
  assert.equal(directCalls.findLast(call => call.operation === "folderConversionPreview").nativeRootId,
    "synthetic-direct-root");
  await click("[data-testid='folder-conversion-cancel']");
  await browser.waitUntil(async () => await browser.execute(() => document.body.dataset.forgotRoot) ===
    "synthetic-direct-root", { timeout: 15_000, timeoutMsg: "Cancelling must forget the direct root mapping." });

  await back();
  console.log("Passed: folder conversion preview, explicit confirmation, cancellation and refusal blocking are wired.");
  console.log("Passed: folder menu scopes passwords, policies and exclusions to the selected folder.");

  await openSettings("storage");
  await waitFor("[data-testid='device-settings'] select");
  assert.doesNotMatch(await text(), /Set up Personal Space|Personal-space backup|Ignored patterns/);
  await browser.execute(() => {
    const select = document.querySelector("[data-testid='device-settings'] select");
    select.value = "simple";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await browser.waitUntil(async () => (await calls()).findLast(call => call.operation === "saveProfileSettings")
    ?.settings.profile.versioning === "simple");
  await back();
  await openSettings("synchronization");
  await waitFor("[data-testid='background-sync-enabled']");
  await click("[data-testid='background-sync-enabled']");
  for (const [policy, charging, metered] of [["saving", true, false], ["always", false, true], ["balanced", false, false]]) {
    await browser.$("[data-testid='background-sync-policy']").waitForEnabled();
    await browser.execute(value => {
      const select = document.querySelector("[data-testid='background-sync-policy']");
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, policy);
    await browser.waitUntil(async () => {
      const profile = (await calls()).findLast(call => call.operation === "saveProfileSettings")?.settings.profile;
      return profile?.keepSyncingInBackground && profile.requireCharging === charging && profile.allowMetered === metered;
    });
  }
  await back();
  await openSettings("personal-space");
  await waitFor("[data-testid='optional-personal-space-setup']");
  assert.doesNotMatch(await text(), /Personal-space backup|Version history and cache/);
  await back();
  await click("[data-testid='personal-space-enabled-fixture']");
  await openSettings("personal-space");
  await browser.$("button=Open settings for Documents").waitForExist();
  await clickText("Open settings for Documents");
  await waitFor("textarea");
  assert.equal(await browser.$("textarea").getValue(), "documents-only");
  assert.match(await text(), /documents-only-conflict/);
  assert.doesNotMatch(await text(), /photos-updated/);
  await back();
  console.log("Passed: global settings categories, background policies and scoped folder settings.");

  await click("[data-testid='lock-fixture']");
  await click("[data-testid='folder-root-photos']");
  await browser.$("button=Open general settings").waitForExist();
  assert.doesNotMatch(await text(), /Ignored patterns|Whole-folder retention/);
  await clickText("Open general settings");
  await browser.$("input[autocomplete='current-password']").waitForExist();
  await browser.$("input[autocomplete='current-password']").setValue("synthetic-local-master-password");
  await clickText("Unlock");
  await browser.$("input[autocomplete='current-password']").waitForExist({ reverse: true });
  assert.ok((await calls()).some(call => call.operation === "unlock"));
  await back();
  await click("[data-testid='new-folder']");
  await browser.$("input").waitForExist();
  await browser.$("input").setValue("Synthetic new folder");
  await clickText("Create folder");
  await waitFor("[data-testid='folder-root-photos']");
  assert.equal((await calls()).findLast(call => call.operation === "createFolder").label, "Synthetic new folder");
  console.log("Passed: locked folder settings lead to space unlock; creation returns to the folder browser.");

  await click("[data-testid='uninitialized-fixture']");
  await click("[data-testid='new-folder']");
  await browser.$("button=Open general settings").waitForExist();
  await clickText("Open general settings");
  assert.match(await text(), /Syncpeer creates it automatically/);
  assert.equal(await browser.$("[data-testid='optional-personal-space-setup']").isExisting(), false);
  assert.equal(await browser.$("button=Create Personal Space").isExisting(), false);
  assert.equal(await browser.$("button=Create folder").isExisting(), false);
  console.log("Passed: uninitialized device storage cannot bypass automatic local-vault setup.");
  await back();
  await click("[data-testid='browser-fixture']");
  await click("[data-testid=lock-folder-fixture]");
  const priorCalls = (await calls()).length;
  await click("[data-testid='folder-root-photos']");
  await waitFor("[data-testid='folder-password-photos']");
  assert.equal((await calls()).length, priorCalls);
  assert.doesNotMatch(await text(), /Whole-folder retention|Move to plaintext|Open general settings/);
  await click("[data-testid='unlock-folder-photos']");
  assert.equal((await calls()).at(-1).operation, "saveFolderPassword");
  console.log("Passed: browser-only folder passwords work without accessing native storage.");

  // A folder stored in a real local directory is marked in the folder list.
  const localFolderChips = () => browser.execute(() => [...document.querySelectorAll(".status-chip")]
    .filter(chip => chip.textContent.trim() === "Local folder").length);
  assert.equal(await localFolderChips(), 0);
  await click("[data-testid='local-directory-fixture']");
  assert.equal(await localFolderChips(), 1);
  assert.equal(await browser.$("[data-testid='folder-settings-photos']").isExisting(), false,
    "Root folder rows have no settings action; it lives in the folder toolbar");
  const localSync = await browser.$("[data-testid='folder-sync-photos']");
  assert.equal(await localSync.getAttribute("aria-pressed"), "true");
  assert.equal(await localSync.isEnabled(), false, "A real local directory always mirrors the whole folder");
  console.log("Passed: folders in a real local directory are marked in the folder list.");

  // Folder settings must stay reachable while browsing a subfolder, right-aligned in
  // the same toolbar row as upload/open local/filter rather than only on the root list.
  await click("[data-testid='directory-fixture']");
  await waitFor("[data-testid='folder-settings-photos']");
  const toolbarPlacement = await browser.execute(() => {
    const row = document.querySelector(".actions");
    const settings = document.querySelector("[data-testid='folder-settings-photos']");
    const filter = document.querySelector("[data-testid='folder-filter-toggle']");
    if (!row || !settings || !filter) return null;
    const rowBox = row.getBoundingClientRect();
    const box = settings.getBoundingClientRect();
    const filterBox = filter.getBoundingClientRect();
    return {
      inRow: row.contains(settings) && row.contains(filter),
      sameLine: Math.abs(box.top - filterBox.top) < 4,
      rightAligned: Math.abs(box.right - rowBox.right) < 4,
    };
  });
  assert.deepEqual(toolbarPlacement, { inRow: true, sameLine: true, rightAligned: true },
    "Folder settings belongs to the directory toolbar row, right-aligned");
  await click("[data-testid='folder-settings-photos']");
  await waitFor("[data-testid=folder-settings-page]");
  assert.match(await browser.$("[data-testid=folder-settings-page] h1").getText(), /Folder settings: Photos/);
  const toolbarSettingsCall = (await calls()).findLast(call => call.operation === "openFolderSettings");
  assert.equal(toolbarSettingsCall.folderId, "photos");
  assert.equal(toolbarSettingsCall.path, "trip/2024");
  await back();
  await click("[data-testid='directory-root-fixture']");
  await waitFor("[data-testid='folder-settings-photos']");
  assert.equal(await browser.execute(() => Boolean(document.querySelector(".actions [data-testid='folder-settings-photos']"))),
    true, "The folder settings action stays available at the folder root as well");
  console.log("Passed: folder settings stay reachable from the directory toolbar at any depth.");

  await click("[data-testid='folder-list-fixture']");
  await waitFor("[data-testid='folder-sync-music']");
  assert.equal(await browser.$("[data-testid='folder-settings-music']").isExisting(), false);
  assert.equal(await browser.$("[data-testid='view-mode-grid']").isExisting(), false,
    "The root folder list offers list and compact views only");
  const syncToggle = await browser.$("[data-testid='folder-sync-music']");
  assert.equal(await syncToggle.getAttribute("aria-pressed"), "false");
  await click("[data-testid='folder-sync-music']");
  assert.equal(await syncToggle.getAttribute("aria-pressed"), "true");
  assert.deepEqual((await calls()).findLast(call => call.operation === "toggleFolderSync"),
    { operation: "toggleFolderSync", folderId: "music" });
  const rowHeight = () => browser.execute(() =>
    document.querySelector("[data-testid='folder-root-music']").closest(".list-item").getBoundingClientRect().height);
  const listHeight = await rowHeight();
  await click("[data-testid='view-mode-compact']");
  assert.equal(await browser.$("[data-testid='view-mode-compact']").getAttribute("aria-pressed"), "true");
  assert.ok(await rowHeight() < listHeight, "Compact rows are shorter than the default list rows");
  await click("[data-testid='view-mode-list']");
  assert.match(await browser.$("[data-testid='folder-sync-status-photos']").getText(), /3 to sync/);
  assert.match(await browser.$("[data-testid='folder-sync-status-music']").getText(), /Not checked yet/);
  console.log("Passed: root folders toggle whole-folder sync, show their own sync summary and switch to a compact list.");

  await browser.setWindowSize(390, 680);
  await click("[data-testid='onboarding-fixture']");
  await waitFor("[data-testid='personal-space-onboarding']");
  await waitFor("[data-testid='onboarding-input-diagnostics']");
  await browser.waitUntil(async () =>
    (await browser.$("[data-testid='onboarding-trace-heartbeat']").getText()) !== "JS: 0s",
    { timeout: 4000, timeoutMsg: "Onboarding JavaScript heartbeat stopped." });
  const backdropStyle = await browser.execute(() => {
    const style = getComputedStyle(document.querySelector(".onboarding-backdrop"));
    return { blur: style.backdropFilter || style.webkitBackdropFilter, background: style.backgroundColor };
  });
  assert.match(backdropStyle.blur, /blur\(/, "The onboarding background should be blurred.");
  assert.match(backdropStyle.background, /15, 23, 42/, "The backdrop should dim rather than wash out the app.");
  assert.equal(await browser.$("[data-testid='onboarding-device-name']").isExisting(), true);
  await browser.waitUntil(async () =>
    Number(await browser.execute(() => document.querySelector("[data-testid='synthetic-biometric-status-checks']")?.textContent)) === 1,
    { timeout: 5000, timeoutMsg: "Biometric initialization was not invoked exactly once." });
  // Simulate an Android-style interrupted click propagation path: critical
  // controls must remain usable with direct element listeners.
  await browser.execute(() => {
    document.querySelector("[data-testid='personal-space-onboarding']")
      ?.addEventListener("click", event => event.stopPropagation());
  });
  await click("[data-testid='onboarding-skip']");
  await browser.$("[data-testid='personal-space-onboarding']")
    .waitForExist({ reverse: true });
  await waitFor("[data-testid='folder-root-photos']");
  await click("[data-testid='onboarding-fixture']");
  await waitFor("[data-testid='personal-space-onboarding']");
  await browser.waitUntil(async () =>
    Number(await browser.execute(() => document.querySelector("[data-testid='synthetic-biometric-status-checks']")?.textContent)) === 2,
    { timeout: 5000, timeoutMsg: "Biometric initialization must run once per onboarding instance." });
  await browser.execute(() => {
    window.__stopOnboardingClicks = event => event.stopPropagation();
    document.querySelector("[data-testid='personal-space-onboarding']")
      ?.addEventListener("click", window.__stopOnboardingClicks);
  });
  await click("[data-testid='onboarding-copy-diagnostics']");
  await waitFor("[data-testid='synthetic-diagnostics-copied']");
  // Simulate an unavailable browser helper; this is not a confirmed Android root cause.
  // Master-password generation must still succeed without btoa.
  await browser.execute(() => {
    window.__savedBtoa = window.btoa;
    window.btoa = undefined;
  });
  await browser.$("[data-testid='onboarding-generate-password']").click();
  const masterPasswordInput = browser.$("[data-testid='onboarding-master-password']");
  await browser.waitUntil(async () => (await masterPasswordInput.getValue()).length === 43);
  assert.equal(await browser.$("[data-testid='generated-master-password']").isExisting(), false);
  assert.equal(await browser.$("[data-testid='onboarding-copy-password']").isExisting(), true);
  assert.match(await browser.$("[data-testid='onboarding-trace-events']").getText(), /Click: [1-9]/);
  assert.match(await browser.$("[data-testid='onboarding-trace-target']").getText(), /click on generate/);
  assert.equal(await browser.$("[data-testid='onboarding-trace-action']").getText(), "Last action: generate handler entered");
  // Touch pointer-up activates even if a WebView never emits a click.
  // A subsequent compatibility click must not generate a second password.
  await browser.execute(() => {
    const button = document.querySelector("[data-testid='onboarding-generate-password']");
    const options = { bubbles: true, pointerType: "touch", pointerId: 8, isPrimary: true, clientX: 10, clientY: 10 };
    button.dispatchEvent(new PointerEvent("pointerdown", options));
    button.dispatchEvent(new PointerEvent("pointerup", options));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await browser.waitUntil(async () => (await calls()).filter(call => call.operation === "generationEvent").length === 4);
  const generatedText = await masterPasswordInput.getValue();
  assert.deepEqual((await calls()).filter(call => call.operation === "generationEvent")
    .map(call => call.stage), ["requested", "generated", "requested", "generated"]);
  assert.match(generatedText, /^[A-Za-z0-9_-]{43}$/);
  const mobileLayout = await browser.execute(() => {
    const dialog = document.querySelector("[data-testid='personal-space-onboarding']");
    const password = document.querySelector("[data-testid='onboarding-master-password']");
    const rect = password?.getBoundingClientRect();
    return {
      width: dialog?.scrollWidth ?? 0,
      dialogWidth: dialog?.clientWidth ?? 0,
      viewport: window.innerWidth,
      passwordVisible: Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight),
      hasDialog: Boolean(dialog),
    };
  });
  assert.equal(mobileLayout.hasDialog, true);
  assert.ok(mobileLayout.width <= mobileLayout.dialogWidth + 2, `Onboarding dialog overflows narrow screens: ${JSON.stringify(mobileLayout)}`);
  assert.equal(mobileLayout.passwordVisible, true, "Master-password input must stay visible after generation.");
  await browser.execute(() => {
    const dialog = document.querySelector("[data-testid='personal-space-onboarding']");
    dialog.removeEventListener("click", window.__stopOnboardingClicks);
    delete window.__stopOnboardingClicks;
  });
  assert.equal(await masterPasswordInput.getValue(), generatedText);
  assert.equal(await masterPasswordInput.getAttribute("type"), "password");
  await browser.$("[data-testid='onboarding-master-password-visibility']").click();
  assert.equal(await masterPasswordInput.getAttribute("type"), "text");
  await browser.$("[data-testid='onboarding-master-password-visibility']").click();
  assert.equal(await masterPasswordInput.getAttribute("type"), "password");
  await browser.execute(() => {
    window.btoa = window.__savedBtoa;
    delete window.__savedBtoa;
  });
  assert.equal(await browser.$("[data-testid='onboarding-generated-saved']").isExisting(), false);
  await browser.execute(() => {
    window.__savedRequestSubmit = HTMLFormElement.prototype.requestSubmit;
    HTMLFormElement.prototype.requestSubmit = undefined;
  });
  await click("[data-testid='onboarding-continue']");
  await waitFor("[data-testid='onboarding-confirm-password']");
  await click("[data-testid='onboarding-confirm-password']");
  await waitFor("[data-testid='onboarding-create']");
  const recoveryPosition = await browser.execute(() => {
    const dialog = document.querySelector("[data-testid='personal-space-onboarding']");
    const heading = dialog.querySelector(".dialog-heading").getBoundingClientRect();
    return { scrollTop: dialog.scrollTop, headingTop: heading.top, headingBottom: heading.bottom };
  });
  assert.equal(recoveryPosition.scrollTop, 0, "A new onboarding step starts at its heading.");
  assert.ok(recoveryPosition.headingTop >= 0 && recoveryPosition.headingBottom <= 680,
    `Recovery heading must remain visible: ${JSON.stringify(recoveryPosition)}`);
  await browser.execute(() => {
    HTMLFormElement.prototype.requestSubmit = window.__savedRequestSubmit;
    delete window.__savedRequestSubmit;
  });
  assert.equal(await browser.$("[data-testid='onboarding-create']").isEnabled(), true);
  await click("[data-testid='onboarding-create']");
  assert.match(await browser.$("[role='alert']").getText(), /generate.*recovery/i);
  await click("[data-testid='onboarding-generate-kit']");
  await browser.$("a[download='syncpeer-offline-signing-kit.json']")
    .waitForExist({ timeout: 60000 });
  assert.equal(await browser.execute(() =>
    document.querySelectorAll("[data-testid='onboarding-recovery-phrase'] span").length), 12);
  await click("[data-testid='onboarding-create']");
  assert.match(await browser.$("[role='alert']").getText(), /confirm.*saved/i);
  await click("[data-testid='onboarding-kit-confirm']");
  await click("[data-testid='onboarding-create']");
  await waitFor("[data-testid='synthetic-first-peer-folder']");
  assert.equal((await calls()).filter(call => call.operation === "createVault").length, 1);
  assert.equal((await calls()).findLast(call => call.operation === "saveDeviceName")?.name, "synthetic-device");
  console.log("Passed: synthetic first-run flow reaches the first advertised peer folder; packaged tests cover real transport.");
  await click("[data-testid='break-generation-logger-fixture']");
  await click("[data-testid='onboarding-fixture']");
  await waitFor("[data-testid='personal-space-onboarding']");
  await browser.$("[data-testid='onboarding-generate-password']").click();
  const loggerFailedPassword = browser.$("[data-testid='onboarding-master-password']");
  await browser.waitUntil(async () => (await loggerFailedPassword.getValue()).length === 43);
  assert.match(await loggerFailedPassword.getValue(), /^[A-Za-z0-9_-]{43}$/);
  await click("[data-testid='onboarding-skip']");
  await browser.$("[data-testid='personal-space-onboarding']").waitForExist({ reverse: true });
  console.log("Passed: failed diagnostic logging cannot block password generation or skip.");
  await click("[data-testid='unregistered-folder-fixture']");
  await waitFor("[data-testid='folder-settings-page']");
  await waitFor("textarea");
  const unregisteredSettings = await text();
  assert.match(unregisteredSettings, /Sync on this device/);
  assert.match(unregisteredSettings, /Ignored patterns/);
  assert.match(unregisteredSettings, /not registered in the device's document store/);
  assert.equal(await browser.$("[data-testid='folder-settings-loading']").isExisting(), false);
  console.log("Passed: folder settings render their sync controls when document status lacks the folder registration.");
  await click("[data-testid='registered-folder-fixture']");
}

async function main() {
  const fixturePath = path.resolve("packages/app/tests/settings-fixture.svelte");
  const built = await build({ root: path.resolve("packages/app"),
    configFile: path.resolve("packages/app/vite.config.ts"), logLevel: "error",
    build: { write: false, minify: false, rollupOptions: { input: "settings-ui-entry" } },
    plugins: [{ name: "settings-ui-fixture",
      resolveId(id) { if (id === "settings-ui-entry") return "\0settings-ui-entry"; },
      load(id) {
        if (id === "\0settings-ui-entry") return `import { mount } from 'svelte';
          import Fixture from ${JSON.stringify(fixturePath)};
          mount(Fixture, { target: document.body });`;
      },
    }],
  });
  const files = new Map(built.output.map(file => [file.fileName, file.type === "chunk" ? file.code : file.source]));
  const entry = built.output.find(file => file.type === "chunk" && file.isEntry).fileName;
  const styles = built.output.filter(file => file.type === "asset" && file.fileName.endsWith(".css"));
  const html = `<html><head>${styles.map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join("")}</head><body><script>
    window.addEventListener('error', event => { document.body.dataset.testError = event.message; });
    window.addEventListener('unhandledrejection', event => { document.body.dataset.testError = String(event.reason); });
    </script><script type="module" src="/${entry}"></script></body></html>`;
  const server = createHttpServer((request, response) => {
    const file = request.url === "/" ? html : files.get(request.url.slice(1));
    response.statusCode = file === undefined ? 404 : 200;
    response.setHeader("Content-Type", request.url === "/" ? "text/html" : request.url.endsWith(".css") ? "text/css" : "application/javascript");
    response.end(file ?? "Not found");
  });
  const port = await unusedPort();
  const driver = spawn("WebKitWebDriver", [`--port=${port}`], { stdio: "inherit" });
  driver.on("error", error => console.error("WebKitWebDriver failed to start:", error));
  let browser;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    await waitForDriver(port, driver);
    browser = await remote({ hostname: "127.0.0.1", port, logLevel: "error",
      connectionRetryTimeout: 15_000, connectionRetryCount: 0,
      capabilities: { browserName: "MiniBrowser", "wdio:enforceWebDriverClassic": true } });
    await browser.url(`http://127.0.0.1:${server.address().port}/`);
    await runSettingsUiTest(browser);
  } finally {
    try { await browser?.deleteSession(); }
    finally {
      driver.kill();
      await new Promise(resolve => server.close(resolve));
    }
  }
}

await main();

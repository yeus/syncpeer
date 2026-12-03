import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultFolderSettings, defaultProfileSettings, normalizeProfileSettings,
  folderPolicyPauseReason, folderTransferAllowed, resolveFolderPolicy, sessionPolicyFor,
} from "@syncpeer/core";

const settingsWith = (overrides: Partial<ReturnType<typeof defaultProfileSettings>["profile"]>,
  folder?: Partial<ReturnType<typeof defaultFolderSettings>>) => normalizeProfileSettings({
  ...defaultProfileSettings(),
  profile: { ...defaultProfileSettings().profile, ...overrides },
  folders: folder ? { photos: { ...defaultFolderSettings(), ...folder } } : {},
});

const online = { available: true, metered: false, charging: true };

test("folders inherit the profile network and power policy by default", () => {
  const settings = settingsWith({ allowMetered: false, requireCharging: true });
  const policy = resolveFolderPolicy(settings, "photos");
  assert.equal(policy.allowMetered, false);
  assert.equal(policy.requireCharging, true);
  assert.deepEqual(policy.inherited, { allowMetered: true, requireCharging: true });
  assert.equal(folderTransferAllowed(policy, { ...online, metered: true }), false);
  assert.equal(folderPolicyPauseReason(policy, { ...online, metered: true }), "Waiting for an unmetered network.");
  assert.equal(folderPolicyPauseReason(policy, { ...online, charging: false }), "Waiting for external power.");
  assert.equal(folderTransferAllowed(policy, online), true);
});

test("per-folder overrides relax or restrict only that folder", () => {
  const settings = settingsWith({ allowMetered: false, requireCharging: true },
    { allowMetered: true, requireCharging: false });
  const policy = resolveFolderPolicy(settings, "photos");
  assert.deepEqual(policy.inherited, { allowMetered: false, requireCharging: false });
  assert.equal(folderTransferAllowed(policy, { available: true, metered: true, charging: false }), true,
    "The override applies to the folder that declares it");
  const inherited = resolveFolderPolicy(settings, "documents");
  assert.equal(folderTransferAllowed(inherited, { available: true, metered: true, charging: false }), false,
    "Other folders keep the profile policy");
});

test("folder overrides survive a settings round trip and reject invalid values", () => {
  const settings = settingsWith({}, { allowMetered: true, requireCharging: true });
  const restored = normalizeProfileSettings(JSON.parse(JSON.stringify(settings)));
  assert.equal(resolveFolderPolicy(restored, "photos").allowMetered, true);
  assert.equal(resolveFolderPolicy(restored, "photos").requireCharging, true);
  assert.throws(() => normalizeProfileSettings({ ...defaultProfileSettings(),
    folders: { photos: { ...defaultFolderSettings(), allowMetered: "yes" } } }), /Invalid folder settings/);
  assert.throws(() => normalizeProfileSettings({ ...defaultProfileSettings(),
    folders: { photos: { ...defaultFolderSettings(), requireCharging: 1 } } }), /Invalid folder settings/);
});

test("pauses stay authoritative over folder overrides", () => {
  const settings = settingsWith({}, { allowMetered: true, paused: true });
  const paused = resolveFolderPolicy(settings, "photos");
  assert.equal(folderTransferAllowed(paused, { available: true, metered: false, charging: true }), false);
  assert.equal(folderPolicyPauseReason(paused, online), "Folder synchronization is paused.");
  const transferable = resolveFolderPolicy(settingsWith({}, { allowMetered: true }), "photos");
  assert.equal(folderPolicyPauseReason(transferable, online, true), "Synchronization is paused.",
    "An explicit global pause wins over every folder override");
  assert.equal(folderTransferAllowed(transferable, online, true), false);
});

test("the shared session uses the permissive union of active folders", () => {
  const settings = normalizeProfileSettings({ ...defaultProfileSettings(),
    profile: { ...defaultProfileSettings().profile, allowMetered: false, requireCharging: true },
    folders: {
      photos: { ...defaultFolderSettings(), allowMetered: true, requireCharging: false },
      documents: { ...defaultFolderSettings(), paused: true, allowMetered: false },
    } });
  assert.deepEqual(sessionPolicyFor(settings, ["photos", "documents"]),
    { allowMetered: true, requireCharging: false },
    "A paused folder must not decide the session policy");
  assert.deepEqual(sessionPolicyFor(settings, ["documents"]),
    { allowMetered: false, requireCharging: true },
    "With only a paused folder the session falls back to its declared policy");
  assert.deepEqual(sessionPolicyFor(settingsWith({ allowMetered: false }), []),
    { allowMetered: false, requireCharging: false },
    "Without folders the profile policy applies");
});

test("folder sync mode is validated and migrates legacy root favorites", () => {
  const root = { key: "folder:photos:", folderId: "photos", path: "", name: "Photos", kind: "folder" as const };
  const migrated = normalizeProfileSettings({ ...defaultProfileSettings(),
    folders: { photos: { ...defaultFolderSettings(), favorites: [root] } } });
  assert.equal(migrated.folders.photos.sync, "whole-folder");
  assert.deepEqual(migrated.folders.photos.favorites, []);
  assert.throws(() => normalizeProfileSettings({ ...defaultProfileSettings(),
    folders: { photos: { ...defaultFolderSettings(), sync: "everything" } } }), /Invalid folder settings/);
});

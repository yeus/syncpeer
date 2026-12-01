import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceActions } from "../packages/app/src/app/deviceActions.ts";
import { createDirectoryActions } from "../packages/app/src/app/directoryActions.ts";
import { createInitialSessionState } from "../packages/core/src/ui/sessionPolicies.ts";
import { formatSyncthingDeviceId } from "../packages/app/src/app/devicePolicies.ts";
import {
  advertisedFolders,
  activeDownloadForFile,
  activeDownloadProgressPercent,
  activeDownloadSummary,
  applySessionState,
  applySensitiveAppState,
  createInitialState,
  downloadButtonLabel,
  readLegacySensitiveState,
  rootFolderEntries,
  withdrawnLocalFolderEntries,
  consentedRemoteFolders,
  connectionDetails,
  persistState,
  sensitiveAppState,
  pushSessionLog,
  shouldHintRemoteApprovalPending,
} from "../packages/app/src/app/state.ts";
import { isConfiguredDeviceName } from "../packages/app/src/app/suggestedNames.ts";
import { generateMasterPassword } from "../packages/app/src/app/passwords.ts";
import { observePeer } from "../packages/core/src/peerRegistry.ts";
import { readInitialVaultStatus } from "../packages/app/src/app/initialVault.ts";
import { restoreOfflineSnapshot, saveOfflineDirectorySnapshot, saveOfflineSnapshot } from "../packages/app/src/app/syncPolicies.ts";
import { clearDirectoryView } from "../packages/app/src/app/actionSupport.ts";
const PEER_ID = "RXB676UZHQX3SONXROHZ7M3DY2VEMB6LCGQCAG5QJ2VIEDX4RIUQ";
import { createPageActions } from "../packages/app/src/app/pageActions.ts";

test("session log cache retains the latest 4,000 events", () => {
  const state = createInitialState(null);
  for (let i = 0; i < 4010; i++) pushSessionLog(state, "info", "fixture", `event-${i}`);
  assert.equal(state.logs.items.length, 4000);
  assert.equal(state.logs.items[0]?.message, "event-4009");
  assert.equal(state.logs.items.at(-1)?.message, "event-10");
});

test("stability warning appears on first run and stays dismissed", () => {
  assert.equal(createInitialState(null).ui.showStabilityNotice, true);
  assert.equal(createInitialState({ stabilityNoticeAcknowledged: true }).ui.showStabilityNotice, false);
});
test("first peer invitation is initially visible and dismissal persists without sensitive data", t => {
  assert.equal(createInitialState(null).ui.firstPeerInvitationDismissed, false);
  assert.equal(createInitialState({ firstPeerInvitationDismissed: true }).ui.firstPeerInvitationDismissed, true);
  let saved = "";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: { setItem: (_key: string, value: string) => { saved = value; } },
  } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  state.ui.firstPeerInvitationDismissed = true;
  state.devices.newSavedDeviceId = "synthetic-sensitive-draft";
  persistState(state);
  assert.equal(JSON.parse(saved).firstPeerInvitationDismissed, true);
  assert.ok(!saved.includes("synthetic-sensitive-draft"));
});

test("only saved peers, not LAN advertisements, enter the incoming TLS allowlist", () => {
  const state = createInitialState(null);
  state.devices.lanDiscoveredDeviceIds.add(PEER_ID);
  assert.deepEqual(connectionDetails(state).configuredPeerIds, []);
  state.devices.savedDevices = [{ id: PEER_ID, name: "Explicit peer", createdAtMs: 1, isIntroducer: false }];
  assert.deepEqual(connectionDetails(state).configuredPeerIds, [PEER_ID]);
});

test("introducer folder offers remain unregistered and unbrowsable until individually approved", () => {
  const state = createInitialState(null);
  state.session.isConnected = true;
  state.session.remoteDevice = { id: PEER_ID, deviceName: "Synthetic introducer", clientName: "Syncpeer", clientVersion: "test" };
  state.devices.savedDevices = [{ id: PEER_ID, name: "Introducer", isIntroducer: true, createdAtMs: 1 }];
  state.session.folders = [{ id: "one", label: "One", readOnly: false },
    { id: "two", label: "Two", readOnly: false }] as typeof state.session.folders;
  state.connection.remoteId = PEER_ID;
  assert.deepEqual(connectionDetails(state).consentedFolderIds, []);
  assert.deepEqual(consentedRemoteFolders(state, state.session.folders), []);
  assert.deepEqual(rootFolderEntries(state).map(folder => folder.id), []);
  state.approvals.syncApprovedFolderKeys.add(`${PEER_ID}:one`);
  assert.deepEqual(connectionDetails(state).consentedFolderIds, ["one"]);
  assert.deepEqual(consentedRemoteFolders(state, state.session.folders).map(folder => folder.id), ["one"]);
  assert.deepEqual(rootFolderEntries(state).map(folder => folder.id), ["one"]);
  state.approvals.syncApprovedFolderKeys.clear();
  assert.deepEqual(rootFolderEntries(state), []);
});

test("introduced folder approval and revocation persist across encrypted restarts and block browsing", async () => {
  const offered = [{ id: "one", label: "One", readOnly: false },
    { id: "two", label: "Two", readOnly: false }] as ReturnType<typeof createInitialState>["session"]["folders"];
  const attachSession = (state: ReturnType<typeof createInitialState>) => {
    state.connection.remoteId = PEER_ID;
    state.session.isConnected = true;
    state.session.remoteFs = {} as never;
    state.session.remoteDevice = { id: PEER_ID, deviceName: "Synthetic introducer",
      clientName: "Syncpeer", clientVersion: "test" };
    state.session.folders = offered;
  };
  const deviceActions = (state: ReturnType<typeof createInitialState>) => createDeviceActions({
    state, client: {} as never, sessionStore: {} as never,
    refreshOverview: async () => {}, refreshActiveView: async () => {},
    refreshCurrentDeviceId: async () => {}, connectToDevice: async () => {},
    discoverLocalDevices: async () => {},
  });
  const restore = (state: ReturnType<typeof createInitialState>) => {
    const result = createInitialState(null);
    assert.equal(applySensitiveAppState(result, JSON.parse(JSON.stringify(sensitiveAppState(state)))), true);
    attachSession(result);
    return result;
  };
  const initial = createInitialState(null);
  initial.devices.savedDevices = [{ id: PEER_ID, name: "Introducer", isIntroducer: true, createdAtMs: 1 }];
  attachSession(initial);
  const one = advertisedFolders(initial).find(folder => folder.folderId === "one");
  assert.ok(one, "The source must offer folder one for explicit approval.");
  assert.deepEqual(rootFolderEntries(initial), []);
  deviceActions(initial).approveFolderSync(one);
  const approved = restore(initial);
  assert.deepEqual(connectionDetails(approved).consentedFolderIds, ["one"]);
  assert.deepEqual(rootFolderEntries(approved).map(folder => folder.id), ["one"]);
  const restoredOffer = advertisedFolders(approved).find(folder => folder.folderId === "one");
  assert.ok(restoredOffer);
  deviceActions(approved).revokeFolderSync(restoredOffer);
  const revoked = restore(approved);
  assert.deepEqual(connectionDetails(revoked).consentedFolderIds, [],
    "Revocation must survive restart and remove native session consent.");
  assert.deepEqual(rootFolderEntries(revoked), [],
    "Revoked folder must not reappear after encrypted state hydration.");
  const browser = createDirectoryActions({ state: revoked, client: {} as never,
    sessionStore: {} as never, refreshActiveView: async () => {}, syncStarredFiles: async () => {} });
  assert.equal(await browser.openLocation("one", "", "test.revoked", {}), false);
  assert.match(revoked.ui.recentError ?? "", /Approve this folder/);
  assert.deepEqual(advertisedFolders(revoked).filter(folder => folder.approved).map(folder => folder.folderId), []);
});

test("a fresh installation requires explicit name confirmation, restored name skips first-run", () => {
  const fresh = createInitialState(null);
  assert.equal(fresh.connection.deviceName, "syncpeer-ui");
  assert.equal(fresh.ui.deviceNameConfirmed, false);
  const restored = createInitialState({ deviceName: "My Tablet", activeTab: "folders" });
  assert.equal(restored.connection.deviceName, "My Tablet");
  assert.equal(restored.ui.deviceNameConfirmed, true);
  assert.equal(restored.activeTab, "folders");
});

test("initial Android vault status retries transient service startup failures", async () => {
  let attempts = 0;
  const delays: number[] = [];
  const result = await readInitialVaultStatus(async () => {
    if (++attempts < 3) throw new Error("Document runtime starting.");
    return { vault: { phase: "uninitialized" } };
  }, async ms => { delays.push(ms); });
  assert.equal(result.vault.phase, "uninitialized");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [250, 500]);
});

test("incompatible Android storage version fails immediately without retries", async () => {
  let attempts = 0;
  let pauses = 0;
  await assert.rejects(readInitialVaultStatus(async () => {
    attempts += 1;
    throw new Error("SYNCPEER_PRIVATE_STORAGE_UNRECOGNIZED: stored storage format v1 is incompatible with required v2");
  }, async () => { pauses += 1; }), /stored storage format v1/);
  assert.equal(attempts, 1);
  assert.equal(pauses, 0);
});

test("unavailable Android vault status fails startup rather than silently skipping provisioning", async () => {
  let attempts = 0;
  await assert.rejects(readInitialVaultStatus(async () => {
    attempts += 1;
    throw new Error("Document runtime unavailable.");
  }, async () => {}), /Document runtime unavailable/);
  assert.equal(attempts, 4);
});

test("stability warning dismissal is persisted without storing private state", t => {
  let written = "";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true,
    value: { localStorage: { setItem: (_key: string, value: string) => { written = value; } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  state.ui.showStabilityNotice = false;
  persistState(state);
  assert.equal(JSON.parse(written).stabilityNoticeAcknowledged, true);
});

test("secure credentials are excluded from browser persistence", t => {
  let written = "";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { setItem: (_key: string, value: string) => { written = value; } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  state.passwords.saved = { photos: "synthetic-secret" };
  state.passwords.secureStorage = true;
  persistState(state);
  assert.equal(JSON.parse(written).folderPasswords, undefined);
  assert.ok(!written.includes("synthetic-secret"));
});

test("browser persistence never stores a private key or folder password without secure storage", t => {
  let written = "";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    setItem: (_key: string, value: string) => { written = value; },
  } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  state.connection.key = "synthetic-private-key";
  state.passwords.saved = { photos: "synthetic-folder-password" };
  state.passwords.secureStorage = false;
  persistState(state);
  assert.ok(!written.includes("synthetic-private-key"));
  assert.ok(!written.includes("synthetic-folder-password"));
  const restored = createInitialState({ connection: { ...state.connection, key: "legacy-private-key" } });
  assert.equal(restored.connection.key, "");
  assert.deepEqual(restored.passwords.saved, {});
});

test("sensitive UI state is excluded from browser persistence", t => {
  let written = "";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true,
    value: { localStorage: { setItem: (_key: string, value: string) => { written = value; } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  state.approvals.syncApprovedFolderKeys = new Set(["device:folder"]);
  state.offline.snapshots.device = { deviceId: "device", remoteDevice: null, folders: [{ id: "folder", label: "Private folder", readOnly: false }],
    folderSyncStates: [], connectedVia: "fixture", transportKind: "", lastSeenAtMs: 1,
    directories: { directory: { folderId: "folder", path: "", versionKey: "v1", loadedAtMs: 1,
      entries: [{ name: "private-name.txt", path: "private-name.txt", type: "file", size: 1, modifiedMs: 1 }] } } };
  state.pim.syncFolderPath = "private/pim";
  persistState(state);
  const persisted = JSON.parse(written);
  assert.equal(written.includes("private-name.txt"), false);
  assert.equal(written.includes("Private folder"), false);
  assert.equal(persisted.offlineFolderSnapshots, undefined);
  assert.equal(persisted.syncApprovedIntroducedFolderKeys, undefined);
  assert.equal(persisted.pim, undefined);
});

test("sensitive UI state round-trips through the encrypted payload", () => {
  const state = createInitialState(null);
  state.approvals.syncApprovedFolderKeys = new Set(["device:folder"]);
  state.offline.snapshots.device = { deviceId: "device", remoteDevice: null, folders: [],
    folderSyncStates: [], connectedVia: "fixture", transportKind: "", lastSeenAtMs: 1 };
  state.pim.enabled = true;
  state.pim.syncFolderPath = "private/pim";
  const payload = sensitiveAppState(state);
  assert.deepEqual(payload.approvals, ["device:folder"]);
  assert.equal(payload.offlineFolderSnapshots.device.lastSeenAtMs, 1);
  assert.equal(payload.pim.syncFolderPath, "private/pim");

  const restored = createInitialState(null);
  assert.equal(applySensitiveAppState(restored, JSON.parse(JSON.stringify(payload))), true);
  assert.deepEqual([...restored.approvals.syncApprovedFolderKeys], ["device:folder"]);
  assert.equal(restored.offline.snapshots.device.lastSeenAtMs, 1);
  assert.equal(restored.pim.enabled, true);
  assert.equal(restored.pim.syncFolderPath, "private/pim");
  assert.equal(applySensitiveAppState(restored, "invalid"), false);
});


test("offline listings survive an encrypted state restart without losing the active directory", () => {
  const source = createInitialState(null);
  const key = JSON.stringify(["docs", "nested"]);
  source.offline.snapshots[PEER_ID] = {
    deviceId: PEER_ID, remoteDevice: null, folders: [], folderSyncStates: [],
    connectedVia: "fixture", transportKind: "", lastSeenAtMs: 20,
    activeDirectoryKey: key,
    directories: { [key]: { folderId: "docs", path: "nested", versionKey: "v1",
      loadedAtMs: 19, entries: [{ name: "example.txt", path: "nested/example.txt",
        type: "file", size: 12, modifiedMs: 5 }] } },
  } as never;
  const encrypted = JSON.parse(JSON.stringify(sensitiveAppState(source)));
  const restored = createInitialState(null);
  assert.equal(applySensitiveAppState(restored, encrypted), true);
  assert.deepEqual(restored.offline.snapshots[PEER_ID].directories?.[key]?.entries.map(entry => entry.name), ["example.txt"]);
  assert.equal(restored.offline.snapshots[PEER_ID].activeDirectoryKey, key);
});
test("an offline re-open does not fake a new last-seen connection time", () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER_ID;
  state.offline.snapshots[PEER_ID] = { deviceId: PEER_ID, remoteDevice: null,
    folders: [], folderSyncStates: [], connectedVia: "", transportKind: "", lastSeenAtMs: 1234 };
  state.session.isOfflineSnapshot = true;
  state.session.directory = { ...state.session.directory, folderId: "photos", path: "album",
    entries: [{ name: "cached.txt", path: "album/cached.txt", type: "file", size: 1, modifiedMs: 2 }],
    status: "ready", loadedAtMs: 1234 };
  saveOfflineDirectorySnapshot(state, PEER_ID);
  assert.equal(state.offline.snapshots[PEER_ID].lastSeenAtMs, 1234);
});

test("switching to a new peer never displays a different peer's offline folders", () => {
  const state = createInitialState(null);
  state.offline.snapshots[PEER_ID] = { deviceId: PEER_ID, remoteDevice: null,
    folders: [{ id: "private-folder", label: "Other peer's folder" } as never],
    folderSyncStates: [], connectedVia: "", transportKind: "", lastSeenAtMs: 1234 };
  state.session.folders = state.offline.snapshots[PEER_ID].folders;
  assert.equal(restoreOfflineSnapshot(state, clearDirectoryView, "B".repeat(52)), false);
  assert.deepEqual(state.session.folders, []);
  assert.equal(state.session.remoteDevice, null);
});

test("peer provenance and authenticated peer confirmation persist only in encrypted state", () => {
  const state = createInitialState(null);
  state.devices.savedDevices = [{ id: PEER_ID, name: "Desktop", isIntroducer: false,
    createdAtMs: Date.now(), customName: true }];
  state.devices.peerDiscovery = observePeer({}, PEER_ID, {
    kind: "introduced", sourceDeviceId: PEER_ID, lastSeenAtMs: Date.now(),
    folderIds: ["shared"],
  });
  state.devices.confirmedPeerIds = new Set([PEER_ID]);
  const stored = sensitiveAppState(state);
  assert.deepEqual(stored.confirmedPeerIds, [PEER_ID]);
  const recovered = createInitialState(null);
  assert.equal(applySensitiveAppState(recovered, JSON.parse(JSON.stringify(stored))), true);
  assert.equal(recovered.devices.confirmedPeerIds.has(PEER_ID), true);
  assert.deepEqual(recovered.devices.peerDiscovery[PEER_ID].sources.map(s => s.kind),
    ["introduced", "manual"]);
});

test("legacy auto-approval settings are disabled on encrypted restore", () => {
  const state = createInitialState(null);
  const saved = sensitiveAppState(state);
  const restored = createInitialState(null);
  assert.equal(applySensitiveAppState(restored, {
    ...saved, connection: { ...saved.connection, autoAcceptNewDevices: true,
      autoAcceptIntroducedFolders: true },
  }), true);
  assert.equal(restored.connection.autoAcceptNewDevices, false);
  assert.equal(restored.connection.autoAcceptIntroducedFolders, false);
});
test("legacy plaintext UI state is discoverable for one-time migration", (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: () => JSON.stringify({
    syncApprovedIntroducedFolderKeys: ["device:folder"],
    offlineFolderSnapshots: { device: { deviceId: "device", folders: [], folderSyncStates: [],
      connectedVia: "", transportKind: "", lastSeenAtMs: 3, remoteDevice: null } },
    pim: { enabled: true, syncFolderPath: "private/pim" },
    theme: "dark",
  }) } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const legacy = readLegacySensitiveState();
  assert.deepEqual(legacy?.approvals, ["device:folder"]);
  assert.equal(legacy?.offlineFolderSnapshots.device.lastSeenAtMs, 3);
  assert.equal(legacy?.pim.enabled, true);
});

test("peer updates preserve the directory currently browsed from local storage", () => {
  const state = createInitialState(null);
  state.localFolders = [{ id: "photos", label: "Photos", readOnly: false }];
  state.session.isLocalDirectory = true;
  state.session.currentFolderId = "photos";
  state.session.directory = { ...state.session.directory, folderId: "photos", path: "", status: "ready" };
  applySessionState(state, { ...createInitialSessionState(), phase: "connected", folders: [{ id: "music", label: "Music", readOnly: false }] });
  assert.equal(state.session.currentFolderId, "photos");
});

test("confirmed withdrawn roots are hidden unless they retain local bytes; offline is different", () => {
  const app = createInitialState(null);
  app.localFolders = [{ id: "photos", label: "Photos", readOnly: false }];
  app.localFolders.push({ id: "mine", label: "Mine", readOnly: false, createdLocally: true });
  app.localFolders.push({ id: "ghost", label: "Ghost", readOnly: false });
  app.offline.snapshots[PEER_ID] = { deviceId: PEER_ID, remoteDevice: null,
    folders: [{ id: "photos", label: "Photos", readOnly: false }], folderSyncStates: [],
    connectedVia: "", transportKind: "", connectionScope: "", directories: {}, lastSeenAtMs: 1 };
  applySessionState(app, { ...createInitialSessionState(), phase: "connected",
    folders: [{ id: "music", label: "Music", readOnly: false }] });
  assert.deepEqual(rootFolderEntries(app).map(folder => folder.name), ["Mine", "Music"]);
  assert.deepEqual(withdrawnLocalFolderEntries(app), [],
    "An empty registration must not clutter the connected peer's folders.");
  app.favorites.localCopyFolderIds.add("photos");
  assert.deepEqual(withdrawnLocalFolderEntries(app).map(folder => folder.name), ["Photos"]);
  assert.deepEqual(rootFolderEntries(app).map(folder => folder.name), ["Mine", "Music"]);
  applySessionState(app, createInitialSessionState());
  assert.deepEqual(rootFolderEntries(app).map(folder => folder.name), ["Mine", "Photos"],
    "Offline keeps only folders last offered by a peer, created locally or retaining local bytes");
  assert.deepEqual(withdrawnLocalFolderEntries(app), [], "Offline is not withdrawal.");
  applySessionState(app, { ...createInitialSessionState(), phase: "connected",
    folders: [{ id: "photos", label: "Photos", readOnly: false }] });
  assert.deepEqual(rootFolderEntries(app).map(folder => folder.name), ["Mine", "Photos"]);
  assert.deepEqual(withdrawnLocalFolderEntries(app), [], "Re-sharing restores the normal folder row.");
});

test("an authoritative empty folder list clears the offline snapshot only while connected", () => {
  const state = createInitialState(null);
  const folder = { id: "old", label: "Old", readOnly: false };
  const snapshot = { folders: [folder], remoteDevice: null, folderSyncStates: [],
    connectedVia: "direct-tcp" as const, transportKind: "direct-tcp" as const };
  state.session.isConnected = true;
  saveOfflineSnapshot(state, PEER_ID, snapshot);
  assert.ok(state.offline.snapshots[PEER_ID]);
  saveOfflineSnapshot(state, PEER_ID, { ...snapshot, folders: [] });
  assert.equal(state.offline.snapshots[PEER_ID], undefined,
    "A confirmed full withdrawal must not leave a stale offline folder snapshot");
  state.session.isConnected = false;
  saveOfflineSnapshot(state, PEER_ID, snapshot);
  saveOfflineSnapshot(state, PEER_ID, { ...snapshot, folders: [] });
  assert.ok(state.offline.snapshots[PEER_ID],
    "An empty offline list is not proof that the peer withdrew the share");
});

test("an authorization peer error opens the remote approval prompt", () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER_ID;
  state.devices.selectedSavedDeviceId = PEER_ID;
  applySessionState(state, {
    ...createInitialSessionState(),
    phase: "connecting",
    peerStatus: {
      phase: "waiting",
      revision: 1,
      error: "waiting for approval of this client",
      foreground: true,
    },
  });
  assert.equal(state.approvals.pendingApprovalPromptDeviceId, PEER_ID);
  state.approvals.pendingApprovalPromptDeviceId = "";
  applySessionState(state, {
    ...createInitialSessionState(),
    phase: "connecting",
    peerStatus: {
      phase: "waiting",
      revision: 2,
      error: "The other device has not approved this device yet.",
      foreground: true,
    },
  });
  assert.equal(state.approvals.pendingApprovalPromptDeviceId, PEER_ID);
  state.approvals.pendingApprovalPromptDeviceId = "";
  applySessionState(state, {
    ...createInitialSessionState(),
    phase: "connecting",
    peerStatus: {
      phase: "reconnecting",
      revision: 3,
      error: "network unreachable",
      foreground: true,
    },
  });
  assert.equal(state.approvals.pendingApprovalPromptDeviceId, "");
});

test("known authenticated peers do not get a new approval banner after standby", () => {
  const app = createInitialState(null);
  app.connection.remoteId = PEER_ID;
  app.devices.confirmedPeerIds.add(PEER_ID);
  applySessionState(app, { ...createInitialSessionState(), phase: "waiting",
    peerStatus: { phase: "waiting", revision: 1, foreground: false,
      error: "Remote peer not approved" } });
  assert.equal(app.approvals.pendingApprovalPromptDeviceId, "");
  app.approvals.pendingApprovalPromptDeviceId = PEER_ID;
  applySessionState(app, { ...createInitialSessionState(), phase: "connected",
    remoteFs: {} as never });
  assert.equal(app.approvals.pendingApprovalPromptDeviceId, "", "Successful recovery clears stale approval prompts");
});

test("multiple closed network candidates do not imply remote approval is required", () => {
  assert.equal(shouldHintRemoteApprovalPending(
    "Could not connect using discovered candidates: connection closed, connection closed, connection closed"), false);
  assert.equal(shouldHintRemoteApprovalPending("waiting for approval of this client"), true);
});

test("keeps restored folders visible while reconnecting before live state arrives", () => {
  const app = createInitialState(null);
  app.session.isOfflineSnapshot = true;
  app.session.offlineLastSeenAtMs = 1_800_000_000_000;
  app.session.remoteDevice = {
    id: "synthetic-device",
    deviceName: "Synthetic peer",
  };
  app.session.folders = [{
    id: "documents",
    label: "Documents",
    readOnly: false,
    encrypted: false,
    needsPassword: false,
    passwordError: null,
  }];
  app.session.directory = {
    folderId: "documents",
    path: "",
    entries: [{
      name: "cached.txt",
      path: "cached.txt",
      type: "file",
      size: 12,
      modifiedMs: 1_800_000_000_000,
      invalid: false,
    }],
    status: "ready",
    versionKey: "offline-version",
    loadedAtMs: 1_800_000_000_000,
    error: null,
    requestSeq: 1,
  };
  app.session.currentFolderId = "documents";
  app.session.currentPath = "";
  app.session.entries = [...app.session.directory.entries];
  app.session.currentFolderVersionKey = "offline-version";

  applySessionState(app, {
    ...createInitialSessionState(),
    phase: "connecting",
    pending: {
      connecting: true,
      loadingDirectory: false,
      refreshingOverview: false,
    },
  });

  assert.equal(app.session.isConnected, false);
  assert.equal(app.session.isOfflineSnapshot, true);
  assert.deepEqual(app.session.folders.map((folder) => folder.id), ["documents"]);
  assert.deepEqual(app.session.entries.map((entry) => entry.name), ["cached.txt"]);
});

test("offline cached rows survive stopping, idle and error events during Android pause", () => {
  const state = createInitialState(null);
  state.ui.autoConnectPaused = true;
  state.session.isOfflineSnapshot = true;
  state.session.folders = [{ id: "photos", label: "Photos" } as never];
  state.session.directory = { ...state.session.directory, folderId: "photos", path: "album",
    status: "ready", entries: [{ name: "known.jpg", path: "album/known.jpg", type: "file", size: 1, modifiedMs: 1 }] };
  state.session.currentFolderId = "photos";
  state.session.currentPath = "album";
  state.session.entries = [...state.session.directory.entries];
  for (const phase of ["stopping", "idle", "error"] as const) {
    applySessionState(state, { ...createInitialSessionState(), phase,
      lastError: phase === "error" ? "signal is aborted without reason" : null });
    assert.deepEqual(state.session.folders.map(folder => folder.id), ["photos"], phase);
    assert.deepEqual(state.session.entries.map(entry => entry.name), ["known.jpg"], phase);
    assert.equal(state.ui.recentError, null, phase);
    assert.equal(state.session.isOfflineSnapshot, true, phase);
  }
});

test("replaces restored folders once live connected state arrives", () => {
  const app = createInitialState(null);
  app.session.isOfflineSnapshot = true;
  app.session.folders = [{
    id: "old-folder",
    label: "Old folder",
    readOnly: false,
    encrypted: false,
    needsPassword: false,
    passwordError: null,
  }];

  applySessionState(app, {
    ...createInitialSessionState(),
    phase: "connected",
    remoteFs: {} as never,
    folders: [{
      id: "live-folder",
      label: "Live folder",
      readOnly: false,
      encrypted: false,
      needsPassword: false,
      passwordError: null,
    }],
    pending: {
      connecting: false,
      loadingDirectory: false,
      refreshingOverview: false,
    },
  });

  assert.equal(app.session.isConnected, true);
  assert.equal(app.session.isOfflineSnapshot, false);
  assert.deepEqual(app.session.folders.map((folder) => folder.id), ["live-folder"]);
});

test("tracks active manual downloads independently", () => {
  const app = createInitialState(null);
  app.favorites.activeDownloads = {
    "documents:alpha.bin": {
      name: "alpha.bin",
      text: "25% | 1 MB/s | ETA 12s | direct | LAN",
      progressPercent: 25,
    },
    "documents:beta.bin": {
      name: "beta.bin",
      text: "75% | 2 MB/s | ETA 4s | direct | LAN",
      progressPercent: 75,
    },
  };

  assert.equal(
    activeDownloadForFile(app, "documents", "alpha.bin")?.progressPercent,
    25,
  );
  assert.equal(downloadButtonLabel(app, "documents", "beta.bin"), "75% | 2 MB/s | ETA 4s | direct | LAN");
  assert.equal(downloadButtonLabel(app, "documents", "gamma.bin"), "Download");
  assert.equal(
    activeDownloadProgressPercent(Object.values(app.favorites.activeDownloads)),
    50,
  );
  assert.equal(
    activeDownloadSummary(Object.values(app.favorites.activeDownloads)),
    "2 downloads: 50%",
  );
});

test("startup persistence retains legacy sensitive state until verified migration", t => {
  let raw = JSON.stringify({ pim: { enabled: true, syncFolderPath: "synthetic/private" },
    folderPasswords: { folder: "synthetic-password" }, syncApprovedIntroducedFolderKeys: ["device:folder"] });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: () => raw, setItem: (_key: string, value: string) => { raw = value; },
  } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  persistState(state);
  assert.equal(readLegacySensitiveState()?.pim.syncFolderPath, "synthetic/private");
  assert.equal(JSON.parse(raw).folderPasswords.folder, "synthetic-password");
  persistState(state, true);
  assert.equal(JSON.parse(raw).pim, undefined);
  assert.equal(JSON.parse(raw).folderPasswords, undefined);
});


test("the placeholder device name is not considered configured", () => {
  assert.equal(isConfiguredDeviceName(""), false);
  assert.equal(isConfiguredDeviceName("  "), false);
  assert.equal(isConfiguredDeviceName("syncpeer-ui"), false);
  assert.equal(isConfiguredDeviceName("syncpeer-android"), true);
});

test("a first-run device name persists before the encrypted profile exists", t => {
  let written = "";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true,
    value: { localStorage: { setItem: (_key: string, value: string) => { written = value; } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window"); });
  const state = createInitialState(null);
  state.connection.deviceName = "Alice phone";
  state.ui.deviceNameConfirmed = true;
  persistState(state);
  const persisted = JSON.parse(written);
  assert.equal(persisted.deviceName, "Alice phone");
  const restored = createInitialState(persisted);
  assert.equal(restored.connection.deviceName, "Alice phone");
  assert.equal(restored.ui.deviceNameConfirmed, true);
});

test("a confirmed first-run name survives an older encrypted placeholder", () => {
  const state = createInitialState({ deviceName: "Alice phone" });
  const payload = sensitiveAppState(state);
  payload.connection = { ...payload.connection!, deviceName: "syncpeer-ui" };
  applySensitiveAppState(state, payload);
  assert.equal(state.connection.deviceName, "Alice phone");
  assert.equal(state.ui.deviceNameConfirmed, true);
});

test("a configured encrypted device name completes first-run naming", () => {
  const state = createInitialState(null);
  assert.equal(state.ui.deviceNameConfirmed, false);
  const payload = sensitiveAppState(state);
  payload.connection = { ...payload.connection!, deviceName: "Existing device" };
  applySensitiveAppState(state, payload);
  assert.equal(state.connection.deviceName, "Existing device");
  assert.equal(state.ui.deviceNameConfirmed, true);
});

test("generated master passwords are base64url and unpredictable", () => {
  assert.equal(generateMasterPassword(() => new Uint8Array(32)), "A".repeat(43));
  assert.equal(generateMasterPassword(() => Uint8Array.from({ length: 32 }, (_, index) => index)),
    "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
  const first = generateMasterPassword();
  const second = generateMasterPassword();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.match(second, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
});

test("master password generation does not depend on btoa or replaceAll", () => {
  const originalBtoa = globalThis.btoa;
  const originalReplaceAll = Object.getOwnPropertyDescriptor(String.prototype, "replaceAll");
  try {
    Object.defineProperty(globalThis, "btoa", { configurable: true, writable: true, value: undefined });
    Object.defineProperty(String.prototype, "replaceAll", { configurable: true, writable: true, value: undefined });
    assert.equal(generateMasterPassword(() => new Uint8Array(32)), "A".repeat(43));
  } finally {
    Object.defineProperty(globalThis, "btoa", { configurable: true, writable: true, value: originalBtoa });
    if (originalReplaceAll) Object.defineProperty(String.prototype, "replaceAll", originalReplaceAll);
    else Reflect.deleteProperty(String.prototype, "replaceAll");
  }
});

test("device IDs render in Syncthing's grouped form", () => {
  const canonical = "DPNAVCUNBE5A5HUY4AN5YALD4RILEIXAJCYRGJBAGNLHYXFBWDKA";
  const grouped = "DPNAVCU-NBE5A5I-HUY4AN5-YALD4RU-ILEIXAJ-CYRGJBW-AGNLHYX-FBWDKAT";
  assert.equal(formatSyncthingDeviceId(canonical), grouped);
  assert.equal(formatSyncthingDeviceId(grouped), grouped);
  assert.equal(formatSyncthingDeviceId("LAN-UNKNOWN-1"), "LAN-UNKNOWN-1");
});

test("a restored saved peer is dialed after the app returns to the foreground", async () => {
  const state = createInitialState(null);
  const peerId = "DPNAVCUNBE5A5HUY4AN5YALD4RILEIXAJCYRGJBAGNLHYXFBWDKA";
  const stored = createInitialState(null);
  stored.connection.deviceName = "Restored desktop";
  stored.devices.savedDevices = [{
    id: peerId, name: "Saved peer", createdAtMs: 1, isIntroducer: false, customName: true,
  }];
  stored.devices.selectedSavedDeviceId = peerId;
  assert.equal(applySensitiveAppState(state, JSON.parse(JSON.stringify(sensitiveAppState(stored)))), true);
  const calls: string[] = [];
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => undefined } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); },
    connect: async () => { calls.push("connect"); },
  });
  await actions.onAppForeground();
  assert.deepEqual(calls, ["connect"],
    "Unlocking restores saved peers first, then the foreground pass must dial the selected one.");
});

test("a saved peer connects immediately without a redundant LAN scan", async () => {
  const state = createInitialState({ deviceName: "Known peer device" });
  state.devices.savedDevices = [{ id: PEER_ID, name: "Known peer", createdAtMs: 1, isIntroducer: false }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  const calls: string[] = [];
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => undefined } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); },
    connect: async () => { calls.push("connect"); },
  });
  await actions.onAppForeground();
  assert.deepEqual(calls, ["connect"],
    "Known-peer session discovery should not wait for UI multicast discovery.");
});

test("first-run foreground pass does not discover or connect before naming", async () => {
  const state = createInitialState(null);
  const calls: string[] = [];
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => undefined } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); },
    connect: async () => { calls.push("connect"); },
  });
  await actions.onAppForeground();
  assert.deepEqual(calls, []);
});

test("after confirming the device name, foreground discovery runs without dialing unknown peers", async () => {
  const state = createInitialState({ deviceName: "Named device" });
  const calls: string[] = [];
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => undefined } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); },
    connect: async () => { calls.push("connect"); },
  });
  await actions.onAppForeground();
  assert.deepEqual(calls, ["discover"]);
});

test("foreground discovery cannot start a connection for a peer added while discovery was pending", async () => {
  const state = createInitialState({ deviceName: "Named device" });
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => undefined } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); await gate; },
    connect: async () => { calls.push("connect"); },
  });
  const pending = actions.onAppForeground();
  state.devices.savedDevices = [{
    id: PEER_ID, name: "new peer", createdAtMs: 1, isIntroducer: false,
  }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  release();
  await pending;
  assert.deepEqual(calls, ["discover"]);
});

test("foreground recovery waits for Android visibility handoff and coalesces repeat wakeups", async () => {
  const state = createInitialState({ deviceName: "Named test client" });
  state.devices.savedDevices = [{ id: PEER_ID, name: "Synthetic peer", isIntroducer: false, createdAtMs: 1 }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  const events: string[] = [];
  let release!: () => void;
  const nativeReady = new Promise<void>(resolve => { release = resolve; });
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => { events.push("foreground"); await nativeReady; } } } as never,
    discoverLocalDevices: async () => { events.push("discover"); },
    connect: async () => { events.push("connect"); },
  });
  actions.setAppVisibility(true);
  const first = actions.onAppForeground();
  const second = actions.onAppForeground();
  await Promise.resolve();
  assert.deepEqual(events, ["foreground"], "A service still suspended must not be dialed.");
  release();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["foreground", "connect"]);
});
test("foreground handoff sees a trusted peer restored while the native service initializes", async () => {
  const state = createInitialState({ deviceName: "Named device" });
  const calls: string[] = [];
  let release!: () => void;
  const nativeReady = new Promise<void>(resolve => { release = resolve; });
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => { calls.push("foreground"); await nativeReady; } } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); },
    connect: async () => { calls.push("connect"); },
  });
  actions.setAppVisibility(true);
  const foreground = actions.onAppForeground();
  state.devices.savedDevices = [{ id: PEER_ID, name: "Restored", isIntroducer: false, createdAtMs: 1 }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  release();
  await foreground;
  assert.deepEqual(calls, ["foreground", "connect"],
    "Verified saved peers restored during native startup should connect without a new foreground event.");
});
test("post-unlock foreground request connects while an earlier empty-roster scan is still pending", async () => {
  const state = createInitialState({ deviceName: "Named device" });
  const calls: string[] = [];
  let scanning!: () => void;
  const scan = new Promise<void>(resolve => { scanning = resolve; });
  const actions = createPageActions({
    state,
    sessionStore: { actions: { setForeground: async () => undefined } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); await scan; },
    connect: async () => { calls.push("connect"); },
  });
  const first = actions.onAppForeground();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, ["discover"]);
  state.devices.savedDevices = [{ id: PEER_ID, name: "Restored", isIntroducer: false, createdAtMs: 1 }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  const restored = actions.onAppForeground();
  scanning();
  await Promise.all([first, restored]);
  assert.deepEqual(calls, ["discover", "connect"],
    "Protected state restoration must not lose its connection request to an earlier UI scan.");
});



test("network-online callbacks do not dial peers from a hidden Android WebView", async () => {
  const state = createInitialState({ deviceName: "Named device" });
  state.ui.isAppVisible = false;
  state.devices.savedDevices = [{ id: PEER_ID, name: "Peer", isIntroducer: false, createdAtMs: 1 }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  const calls: string[] = [];
  const actions = createPageActions({
    state,
    sessionStore: { actions: {
      setOnline: async () => { calls.push("native-online"); },
      setForeground: async () => { calls.push("native-foreground"); },
    } } as never,
    discoverLocalDevices: async () => { calls.push("webview-discovery"); },
    connect: async () => { calls.push("webview-connect"); },
  });
  await actions.onNetworkOnline();
  assert.deepEqual(calls, ["native-online"]);
  actions.setAppVisibility(true);
  await actions.onAppForeground();
  assert.deepEqual(calls, ["native-online", "native-foreground", "webview-connect"]);
});

test("an online callback finishing after the app hides cannot start a peer dial", async () => {
  const state = createInitialState({ deviceName: "Named device" });
  state.devices.savedDevices = [{ id: PEER_ID, name: "Peer", isIntroducer: false, createdAtMs: 1 }];
  state.devices.selectedSavedDeviceId = PEER_ID;
  state.connection.remoteId = PEER_ID;
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const actions = createPageActions({
    state,
    sessionStore: { actions: {
      setOnline: async () => { calls.push("online"); await gate; },
      setForeground: async () => {},
    } } as never,
    discoverLocalDevices: async () => { calls.push("discover"); },
    connect: async () => { calls.push("connect"); },
  });
  const pending = actions.onNetworkOnline();
  state.ui.isAppVisible = false;
  release();
  await pending;
  assert.deepEqual(calls, ["online"], "A hidden UI must not start discovery or dialing.");
});

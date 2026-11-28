import assert from "node:assert/strict";
import test from "node:test";
import { createInitialSessionState } from "../packages/core/src/ui/sessionPolicies.ts";
import { createDeviceActions } from "../packages/app/src/app/deviceActions.ts";
import { createInitialState, folderIsLocked, folderLockLabel, folderUnlockError,
  reconcileFolderUnlockStatuses } from "../packages/app/src/app/state.ts";

const PEER = "RXB676UZHQX3SONXROHZ7M3DY2VEMB6LCGQCAG5QJ2VIEDX4RIUQ";

const encryptedFolder = (needsPassword: boolean, passwordError?: string) => ({
  id: "photos", label: "Photos", readOnly: true, encrypted: true,
  needsPassword, ...(passwordError ? { passwordError } : {}),
});

test("every encrypted folder retains an authoritative locked/unlocked label across navigation and offline", () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.folders = [encryptedFolder(true) as never];
  assert.equal(folderLockLabel(state, "photos"), "locked");
  assert.equal(folderIsLocked(state, "photos"), true);
  state.session.folders = [encryptedFolder(false) as never];
  state.activeTab = "devices";
  state.session.isConnected = false;
  assert.equal(folderLockLabel(state, "photos"), "unlocked");
  assert.equal(folderIsLocked(state, "photos"), false);
  state.session.folders = [encryptedFolder(true, "Password does not match") as never];
  assert.equal(folderLockLabel(state, "photos"), "unlock error");
  assert.match(folderUnlockError(state, "photos"), /Password does not match/);
});

test("unlocking, failure, and later successful verification have distinct persistent statuses", () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.folders = [encryptedFolder(true) as never];
  state.passwords.unlockStatusByFolder[`${PEER}:photos`] = { phase: "unlocking", message: "" };
  assert.equal(folderLockLabel(state, "photos"), "unlocking…");
  state.passwords.unlockStatusByFolder[`${PEER}:photos`] = {
    phase: "error", message: "Credential verification failed",
  };
  assert.equal(folderLockLabel(state, "photos"), "unlock error");
  assert.match(folderUnlockError(state, "photos"), /verification failed/);
  state.session.folders = [encryptedFolder(false) as never];
  reconcileFolderUnlockStatuses(state);
  assert.equal(folderLockLabel(state, "photos"), "unlocked");
  assert.equal(folderUnlockError(state, "photos"), "");
});

test("Save and unlock exposes progress synchronously, and storage errors remain folder-specific", async () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.isConnected = true;
  state.session.folders = [encryptedFolder(true) as never];
  let rejectSave!: (error: Error) => void;
  const pendingSave = new Promise<void>((_resolve, reject) => { rejectSave = reject; });
  const actions = createDeviceActions({
    state, client: { verifyFolderPassword: async () => encryptedFolder(false) } as never,
    sessionStore: { actions: {
      setFolderPasswords: async () => undefined,
      refreshOverview: async () => undefined,
    }, getState: () => ({ ...createInitialSessionState(), phase: "connected",
      remoteFs: {} as never, folders: [encryptedFolder(false) as never] }) } as never,
    refreshOverview: async () => undefined,
    refreshActiveView: async () => undefined,
    refreshCurrentDeviceId: async () => undefined,
    connectToDevice: async () => undefined,
    savePasswords: () => pendingSave,
  });
  actions.updateFolderPasswordDraft("photos", "wrong");
  const operation = actions.saveFolderPassword("photos");
  assert.equal(folderLockLabel(state, "photos"), "unlocking…");
  rejectSave(new Error("Secure credential write rejected"));
  await assert.rejects(operation, /Secure credential write rejected/);
  assert.equal(folderLockLabel(state, "photos"), "unlock error");
  assert.match(folderUnlockError(state, "photos"), /Secure credential write rejected/);
  assert.equal(folderIsLocked(state, "photos"), true);
});

test("new password while offline remains a draft and cannot replace verified credentials", async () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.folders = [encryptedFolder(true) as never];
  const actions = createDeviceActions({
    state, client: {} as never,
    sessionStore: { actions: { setFolderPasswords: async () => undefined } } as never,
    refreshOverview: async () => undefined,
    refreshActiveView: async () => undefined,
    refreshCurrentDeviceId: async () => undefined,
    connectToDevice: async () => undefined,
    savePasswords: async () => { throw new Error("Unverified password was persisted"); },
  });
  actions.updateFolderPasswordDraft("photos", "synthetic");
  await actions.saveFolderPassword("photos");
  assert.deepEqual(state.passwords.saved, {});
  assert.equal(state.passwords.drafts.photos, "synthetic");
  assert.equal(folderLockLabel(state, "photos"), "awaiting verification");
  assert.equal(folderIsLocked(state, "photos"), true);
});

test("unverified live unlock does not falsely accuse an otherwise correct password", async () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.isConnected = true;
  state.session.folders = [encryptedFolder(true) as never];
  let passwordSent = "";
  const live = { ...createInitialSessionState(), phase: "connected" as const,
    remoteFs: {} as never, folders: [encryptedFolder(true) as never] };
  const actions = createDeviceActions({
    state, client: { verifyFolderPassword: async (_id: string, passwords: Record<string, string>) => {
      passwordSent = passwords.photos;
      throw new Error("Folder unlock could not be verified. The previous password was preserved.");
    } } as never,
    sessionStore: { actions: {
      setFolderPasswords: async (passwords: Record<string, string>) => {
        passwordSent = passwords.photos;
      },
      refreshOverview: async () => undefined,
    }, getState: () => live } as never,
    refreshOverview: async () => undefined, refreshActiveView: async () => undefined,
    refreshCurrentDeviceId: async () => undefined, connectToDevice: async () => undefined,
    savePasswords: async () => undefined,
  });
  actions.updateFolderPasswordDraft("photos", "synthetic-known-correct-password");
  await assert.rejects(actions.saveFolderPassword("photos"), /could not be verified/i);
  assert.equal(passwordSent, "synthetic-known-correct-password");
  assert.doesNotMatch(folderUnlockError(state, "photos"), /check its password|does not match/i);
});

test("an explicit BEP password-token mismatch is reported distinctly", async () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.isConnected = true;
  const live = { ...createInitialSessionState(), phase: "connected" as const,
    remoteFs: {} as never,
    folders: [encryptedFolder(true, "Encryption password does not match this folder.") as never] };
  const actions = createDeviceActions({
    state, client: { verifyFolderPassword: async () => {
      throw new Error("Encryption password does not match this folder.");
    } } as never,
    sessionStore: { actions: {
      setFolderPasswords: async () => undefined,
      refreshOverview: async () => undefined,
    }, getState: () => live } as never,
    refreshOverview: async () => undefined, refreshActiveView: async () => undefined,
    refreshCurrentDeviceId: async () => undefined, connectToDevice: async () => undefined,
    savePasswords: async () => undefined,
  });
  actions.updateFolderPasswordDraft("photos", "synthetic-wrong-password");
  await assert.rejects(actions.saveFolderPassword("photos"), /does not match this folder/i);
  assert.match(folderUnlockError(state, "photos"), /does not match this folder/i);
});
test("rapid incorrect folder passwords never replace saved credentials or disconnect the peer", async () => {
  const state = createInitialState(null);
  state.connection.remoteId = PEER;
  state.session.isConnected = true;
  state.session.remoteFs = {} as never;
  state.session.folders = [encryptedFolder(true) as never];
  state.passwords.saved = { photos: "verified-old" };
  const observed: string[] = [];
  const saved: Record<string, string>[] = [];
  let activeTrials = 0, maxConcurrent = 0, disconnected = 0;
  const live = { ...createInitialSessionState(), phase: "connected" as const,
    remoteFs: {} as never, folders: [encryptedFolder(false) as never] };
  const actions = createDeviceActions({
    state,
    client: { verifyFolderPassword: async (_id: string, passwords: Record<string, string>) => {
      activeTrials++;
      maxConcurrent = Math.max(maxConcurrent, activeTrials);
      observed.push(passwords.photos);
      await new Promise(resolve => setTimeout(resolve, 5));
      activeTrials--;
      if (passwords.photos !== "correct-new") throw new Error("Encryption password does not match this folder.");
      return encryptedFolder(false);
    }, disconnect: async () => { disconnected++; } } as never,
    sessionStore: { actions: { setFolderPasswords: async () => undefined,
      refreshOverview: async () => undefined }, getState: () => live } as never,
    refreshOverview: async () => undefined,
    refreshActiveView: async () => undefined, refreshCurrentDeviceId: async () => undefined,
    connectToDevice: async () => undefined,
    savePasswords: async values => { saved.push({ ...values }); },
  });
  actions.updateFolderPasswordDraft("photos", "incorrect-1");
  const first = actions.saveFolderPassword("photos");
  actions.updateFolderPasswordDraft("photos", "incorrect-2");
  const second = actions.saveFolderPassword("photos");
  actions.updateFolderPasswordDraft("photos", "correct-new");
  const third = actions.saveFolderPassword("photos");
  const outcomes = await Promise.allSettled([first, second, third]);
  assert.deepEqual(outcomes.map(value => value.status), ["rejected", "rejected", "fulfilled"]);
  assert.deepEqual(observed, ["incorrect-1", "incorrect-2", "correct-new"]);
  assert.equal(maxConcurrent, 1);
  assert.equal(saved.length, 1, "Only a verified credential may reach protected persistence.");
  assert.equal(Object.values(state.passwords.saved)[0], "correct-new");
  assert.equal(disconnected, 0);
  assert.equal(state.session.isConnected, true);
});

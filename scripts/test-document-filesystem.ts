import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { createDocumentFilesystem, queueWaitDiagnostic } from "../packages/core/dist/sync/documentFilesystem.js";
import { encodeDocumentId, decodeDocumentId } from "../packages/core/dist/sync/documentId.js";
import { changesSessionConfiguration, dispatchDocumentCommandWithSessionConfiguration,
  deriveUntrustedFolderCrypto, loadEncryptedDiskMetadata } from "../packages/core/dist/filesystem.js";
import { scryptPasswordKdf, type PasswordKdf } from "../packages/core/dist/kdf.js";
import { memoryDocumentStorage } from "./lan-test/replica-storage.ts";
import { createOwnedDeviceIdentity, createOwnedRecoveryKit } from "../packages/core/dist/sync/personalSpaceSharing.js";
import { createCredentialVault } from "../packages/core/dist/sync/credentialVault.js";
import { createCredentialVaultStorage, createPersonalSpaceBootstrapStorage } from
  "../packages/core/dist/sync/credentialVaultStorage.js";
import { defaultFolderSettings, defaultProfileSettings } from "../packages/core/dist/sync/profileSettings.js";
import { purgePrivateReplicaContents } from "../packages/core/dist/sync/replicaPurge.js";
test("document IDs use stable Syncthing folder IDs and readable relative paths, never JSON storage IDs", () => {
  for (const folderId of ["keepass", "space / with%unicode", "ümlaut:folder"]) {
    for (const path of ["", "keepassdb.kdbx", "vaults/private/master.kdbx", "space 100%.txt"]) {
      const id = encodeDocumentId(folderId, path);
      assert.deepEqual(decodeDocumentId(id), { folderId, path });
      assert.equal(id, `${encodeURIComponent(folderId)}/${path}`);
      assert.ok(!id.startsWith("["));
    }
  }
  assert.throws(() => decodeDocumentId('["oldStorageId","keepassdb.kdbx"]'), /Invalid document ID/);
  assert.throws(() => decodeDocumentId("folder%2fid/file"), /Invalid document ID/);
  assert.throws(() => decodeDocumentId("folder%XX/file"), /Invalid document ID/);
});

test("listener snapshots are invalidated by sharing changes, not ordinary document edits", () => {
  for (const operation of ["lock", "unlock", "savePersonalSpaceSetting",
    "revokeOwnedDevice", "register", "attachDownloads"]) {
    assert.equal(changesSessionConfiguration(operation), true, operation);
  }
  for (const operation of ["status", "sessionSharedFolders", "read", "write", "flush", "remove", "rename",
    "saveConnectionPasswords", "mergeConnectionPasswords", "saveProfileSettings"]) {
    assert.equal(changesSessionConfiguration(operation), false, operation);
  }
  assert.equal(changesSessionConfiguration("savePersonalSpaceSetting", ["folders", "photos", "retention"]), false);
  assert.equal(changesSessionConfiguration("resolvePersonalSpaceConflict", ["folders", "photos", "retention"]), false);
  for (const path of [["folders", "photos", "credential"], ["folders", "photos", "shareTargets"],
    ["folders", "photos", "devices", "owner"]]) {
    assert.equal(changesSessionConfiguration("savePersonalSpaceSetting", path), true);
  }
});

test("session configuration invalidates only after the document mutation succeeds", async () => {
  let finishAttach!: () => void;
  const attachFinished = new Promise<void>(resolve => { finishAttach = resolve; });
  let attached = false;
  const events: string[] = [];
  const documents = {
    attachDownloads: async (id: string) => {
      assert.equal(id, "photos");
      events.push("attach:start");
      await attachFinished;
      attached = true;
      events.push("attach:done");
    },
  } as unknown as Parameters<typeof dispatchDocumentCommandWithSessionConfiguration>[0];

  const pending = dispatchDocumentCommandWithSessionConfiguration(
    documents, { operation: "attachDownloads", id: "photos" }, () => {
      assert.equal(attached, true);
      events.push("invalidate");
    },
  );
  await Promise.resolve();
  assert.deepEqual(events, ["attach:start"]);
  finishAttach();
  await pending;
  assert.deepEqual(events, ["attach:start", "attach:done", "invalidate"]);
});

test("a device-protected local vault saves profile settings without Personal Space", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "device-only-settings-fixture", deviceCounterId: "58", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: {
      isDeviceUnlocked: async () => true,
      save: async (secret: string) => { remembered = secret; },
      load: async () => remembered,
      remove: async () => { remembered = null; },
    },
  });
  await documents.initialize();
  await documents.createLocalVault();
  assert.deepEqual(await documents.ownedDevices(), { localDeviceId: null, devices: [] },
    "Local-only profiles have no Personal Space trust roster.");
  const initial = await documents.profileSettings();
  assert.equal(initial.profile.keepSyncingInBackground, false);
  await documents.saveProfileSettings({
    ...initial, profile: { ...initial.profile, keepSyncingInBackground: true },
  });
  assert.equal((await documents.profileSettings()).profile.keepSyncingInBackground, true);
  assert.equal((await documents.status()).vault.phase, "unlocked");
  await documents.close();
});

test("document status reads the encrypted vault once without caching plaintext secrets", async () => {
  const { openStorage } = memoryDocumentStorage();
  const bytes = await openStorage("profile");
  let vaultReads = 0;
  const profile = { ...bytes, readRange: async (path: string, offset: number, size: number) => {
    if (path === ".syncpeer-vault-record") vaultReads++;
    return bytes.readRange(path, offset, size);
  } };
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({ profileId: "status-read-fixture", deviceCounterId: "42",
    openStorage, profile, randomBytes, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; },
    } });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "folder", label: "Folder", password: "synthetic-password" });
    vaultReads = 0;
    const state = await documents.status();
    assert.deepEqual(state.folders.map(folder => folder.id), ["folder"]);
    assert.deepEqual(state.pendingLocalReleases, []);
    assert.equal(vaultReads, 1, "Status must not decrypt identical vault contents twice");
    for (let iteration = 0; iteration < 8; iteration++) {
      const cached = await dispatchDocumentCommandWithSessionConfiguration(
        documents, { operation: "cacheRegistrations" }, () => {
          throw new Error("A read-only registration lookup must not invalidate a session.");
        });
      assert.deepEqual((cached as Pick<typeof state, "folders">).folders, state.folders);
      assert.deepEqual((cached as Pick<typeof state, "vault">).vault, state.vault);
    }
    assert.equal(vaultReads, 1, "Repeated registration snapshots must not decrypt the encrypted vault");
  } finally { await documents.close(); }
});

test("initializing an unlocked profile defers registered folder storage until first use", async () => {
  const { openStorage } = memoryDocumentStorage();
  const opened: string[] = [];
  const trackingOpenStorage = async (id: string) => {
    if (id !== "profile") opened.push(id);
    return openStorage(id);
  };
  let remembered: string | null = null;
  const options = { profileId: "lazy-folder-open-fixture", deviceCounterId: "60",
    openStorage: trackingOpenStorage, profile: await openStorage("profile"), randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; },
    } };
  let documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createLocalVault();
  await documents.register({ id: "photos", label: "Photos", password: "synthetic-photos-password" });
  await documents.register({ id: "music", label: "Music", password: "synthetic-music-password" });
  const before = await documents.status();
  const photos = before.folders.find(folder => folder.id === "photos")!;
  const music = before.folders.find(folder => folder.id === "music")!;
  await documents.close();
  opened.length = 0;
  documents = createDocumentFilesystem(options);
  const initialized = await documents.initialize();
  assert.equal(initialized.vault.phase, "unlocked");
  assert.deepEqual(opened, [], "Initialization must not open every registered folder store");
  assert.deepEqual(initialized.folders.map(folder => folder.id).sort(), ["music", "photos"]);
  assert.deepEqual((await documents.list(encodeDocumentId("photos", ""))).map(entry => entry.name), []);
  assert.deepEqual(opened, [photos.storageId], "Browsing one folder opens only that folder");
  assert.deepEqual((await documents.list(encodeDocumentId("music", ""))).map(entry => entry.name), []);
  assert.deepEqual([...opened].sort(), [music.storageId, photos.storageId].sort());
  await documents.close();
});

test("merging existing peer passwords skips redundant encrypted vault rewrites", async () => {
  const { openStorage } = memoryDocumentStorage();
  const bytes = await openStorage("profile");
  let writes = 0;
  const profile = { ...bytes, createSink: async (path: string, size: number) => {
    if (path === ".syncpeer-vault-record") writes++;
    return bytes.createSink(path, size);
  } };
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({ profileId: "merge-idempotent-fixture", deviceCounterId: "42",
    openStorage, profile, randomBytes, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; },
    } });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.mergeConnectionPasswords({ peer: "first-secret" });
    const firstWriteCount = writes;
    await documents.mergeConnectionPasswords({ peer: "first-secret" });
    await documents.mergeConnectionPasswords({ peer: "ignored-duplicate" });
    assert.equal(writes, firstWriteCount, "Existing peer credentials must not trigger another fsync");
    await documents.mergeConnectionPasswords({ secondPeer: "second-secret" });
    assert.equal(writes, firstWriteCount + 1, "New peer credentials still require durable persistence");
    assert.deepEqual(await documents.connectionPasswords(), { peer: "first-secret", secondPeer: "second-secret" });
  } finally { await documents.close(); }
});

test("an ordinary Syncthing peer can receive an explicitly selected folder without a personal space", async () => {
  const { openStorage } = memoryDocumentStorage();
  const preparationStages: string[] = [];
  const documents = createDocumentFilesystem({ profileId: "ordinary-peer-fixture", deviceCounterId: "45",
    openStorage, profile: await openStorage("profile"), randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024,
    onDiagnostic: event => preparationStages.push(event) });
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false);
  await documents.register({ id: "photos", label: "Photos", password: "synthetic-folder-password" });
  await documents.attachDownloads("photos");
  const settings = await documents.profileSettings();
  settings.folders.photos = { ...defaultFolderSettings(), favorites: [{ key: "folder:photos:",
    folderId: "photos", path: "", name: "Photos", kind: "folder" }] };
  await documents.saveProfileSettings(settings);
  const folders = await documents.sessionSharedFolders("SYNTHETIC-ORDINARY-PEER");
  assert.deepEqual(folders.map(folder => folder.id), ["photos"]);
  assert.equal(folders[0]?.encryption?.mode, "encrypted");
  assert.deepEqual(preparationStages.filter(event => event.startsWith("document.session_folders.")), [
    "document.session_folders.queued", "document.session_folders.queued_done",
    "document.session_folders.membership_done",
    "document.session_folders.context_done", "document.session_folders.credentials_done",
    "document.session_folders.settings_done", "document.session_folders.done",
  ]);
  await documents.close();
});

test("status refreshes shared credentials only when the settings replica changes", async () => {
  const { openStorage } = memoryDocumentStorage();
  const events: string[] = [];
  let sessionInvalidations = 0;
  const documents = createDocumentFilesystem({ profileId: "settings-refresh-fixture", deviceCounterId: "46",
    openStorage, profile: await openStorage("profile"), randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024,
    onDiagnostic: event => events.push(event),
    onSessionConfigurationChange: () => { sessionInvalidations += 1; } });
  await documents.initialize();
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await documents.createVault("synthetic-master-password", false, "DEVICE", kit.publicKey);
  const peer = await createOwnedDeviceIdentity(crypto.subtle, randomBytes, "PEER");
  await documents.exportPairingTransfer("DEVICE", { id: peer.id, syncthingId: peer.syncthingId,
    state: peer.state, signingKey: peer.signingKey });
  const deviceId = (await documents.ownedDevices()).localDeviceId!;
  await documents.status();
  await documents.status();
  assert.equal(events.filter(event => event === "document.settings_refresh.started").length, 1);
  assert.equal(sessionInvalidations, 0, "A no-op settings refresh must not invalidate the peer view.");
  await documents.appendPersonalSpaceChange({ id: "new-credential", deviceId,
    path: ["folders", "photos", "credential"], parents: [],
    value: { label: "Photos", password: "synthetic-shared-folder-password" } });
  assert.deepEqual((await documents.status()).folders.map(folder => folder.id), ["photos"]);
  assert.equal(events.filter(event => event === "document.settings_refresh.started").length, 2);
  assert.equal(sessionInvalidations, 1,
    "A received shared credential must invalidate the prepared/live peer view exactly once.");
  await documents.status();
  assert.equal(sessionInvalidations, 1, "An unchanged settings revision must not invalidate again.");
  await documents.attachDownloads("photos");
  assert.equal((await documents.status()).folders.find(folder => folder.id === "photos")?.downloads, true,
    "The refreshed signed credential must unlock the registered folder.");
  await documents.close();
});
test("local-only purge keeps the replica marker and never emits BEP tombstones", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  const storage = await openStorage("synthetic-root");
  await storage.makeDirectory(".stfolder");
  await storage.makeDirectory("encrypted-directory");
  const file = await storage.createSink("encrypted-directory/block", 3);
  await file.write(0, Uint8Array.of(1, 2, 3)); await file.commit();
  const index = await storage.createSink(".syncpeer-replica-index", 1);
  await index.write(0, Uint8Array.of(4)); await index.commit();
  await purgePrivateReplicaContents(storage);
  assert.deepEqual([...roots.get("synthetic-root")!.files.keys()], [".stfolder"]);
  await storage.close();
  const empty = await openStorage("unmarked-root");
  await assert.rejects(purgePrivateReplicaContents(empty), /marker/i);
  await empty.close();
});

test("acknowledged local release persists browse-only state, purges only its private copy, and survives restart", async () => {
  const { roots, openStorage } = memoryDocumentStorage();
  const options = { profileId: "release-fixture", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024 };
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  let documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false, "OWNER", kit.publicKey);
  await documents.register({ id: "photos", label: "Photos", password: "synthetic-folder-password" });
  await documents.attachDownloads("photos");
  const handle = await documents.beginDownload("photos", "keep.txt", 3, 100);
  await documents.write(handle, 0, Uint8Array.of(1, 2, 3));
  await documents.finishDownload(handle);
  const before = (await documents.status()).folders.find(folder => folder.id === "photos")!;
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "dangerous", confirmedText: "release" }),
    /RELEASE LOCAL COPY/i);
  assert.equal((await documents.status()).folders.find(folder => folder.id === "photos")?.downloads, true);
  await documents.releaseLocalCopy("photos", { mode: "dangerous", confirmedText: "RELEASE LOCAL COPY" });
  assert.equal((await documents.status()).folders.find(folder => folder.id === "photos")?.browseOnly, true);
  assert.deepEqual([...roots.get(before.storageId)!.files.keys()], [".stfolder"]);
  assert.equal((await documents.localReleaseHistory())[0]?.kind, "dangerous");
  const { dispatchDocumentCommand } = await import("../packages/core/dist/sync/documentCommands.js");
  assert.equal((await dispatchDocumentCommand(documents, { operation: "localReleaseHistory" }) as
    Array<{ kind: string }>)[0]?.kind, "dangerous");
  await documents.close();
  documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.unlock("synthetic-master-password");
  assert.equal((await documents.status()).folders.find(folder => folder.id === "photos")?.browseOnly, true);
  assert.deepEqual(await documents.cachedFiles(), []);
  await documents.close();
});

test("safe release requires a live authenticated peer whose full blocks match the local manifest", async () => {
  const { roots, openStorage } = memoryDocumentStorage();
  const documents = createDocumentFilesystem({ profileId: "safe-release-fixture", deviceCounterId: "42",
    openStorage, profile: await openStorage("profile"), randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024 });
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false, "OWNER", kit.publicKey);
  await documents.register({ id: "photos", label: "Photos", password: "synthetic-folder-password" });
  await documents.attachDownloads("photos");
  const content = Uint8Array.of(1, 2, 3, 4);
  const handle = await documents.beginDownload("photos", "keep.txt", content.length, 100);
  await documents.write(handle, 0, content); await documents.finishDownload(handle);
  const localId = (await documents.ownedDevices()).localDeviceId!;
  await documents.savePersonalSpaceSetting(["folders", "photos", "retention"], {
    minimumCopies: 2, retentionRevision: 2,
    holders: [{ id: localId, kind: "syncpeer" }, { id: "PEER", kind: "syncthing" },
      { id: "PEER2", kind: "syncthing" }],
  });
  await documents.savePersonalSpaceSetting(["folders", "photos", "shareTargets"],
    [{ kind: "device", syncthingId: "PEER" }]);
  const settings = await documents.profileSettings();
  settings.folders.photos = { ...defaultFolderSettings(), favorites: [{ key: "folder:photos:",
    folderId: "photos", path: "", name: "Photos", kind: "folder" }] };
  await documents.saveProfileSettings(settings);
  const [shared] = await documents.sessionSharedFolders("PEER");
  const files = await shared.replica!.scan();
  let closed = false;
  const session = { remoteDeviceId: "PEER", isClosed: () => closed,
    remoteFs: { completeFolderIndex: async () => files,
      readFileRange: async (_folderId: string, _path: string, offset: number, size: number) => content.slice(offset, offset + size) } };
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "safe", sessions: [] }), /online|copy/i);
  closed = true;
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "safe", sessions: [session] }), /online|closed/i);
  closed = false;
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "safe", sessions: [session] }), /online|copy/i);
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "safe", sessions: [session,
    { ...session, remoteDeviceId: "PEER", claimedHolderId: "PEER2" }] }), /online|copy/i);
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "safe", sessions: [session,
    { ...session, remoteDeviceId: "PEER2", remoteFs: { ...session.remoteFs,
      readFileRange: async () => Uint8Array.of(0, 0, 0, 0) } }] }), /online|copy/i);
  await documents.releaseLocalCopy("photos", { mode: "safe", sessions: [session,
    { ...session, remoteDeviceId: "PEER2" }] });
  const folder = (await documents.status()).folders.find(value => value.id === "photos")!;
  assert.equal(folder.browseOnly, true);
  assert.deepEqual([...roots.get(folder.storageId)!.files.keys()], [".stfolder"]);
  assert.equal((await documents.localReleaseHistory())[0]?.kind, "safe");
  await documents.close();
});

test("an interrupted private purge resumes from the signed pending release on unlock", async () => {
  const { roots, openStorage: backingStorage } = memoryDocumentStorage();
  let failPurge = false;
  const openStorage = async (id: string) => {
    const storage = await backingStorage(id);
    return { ...storage, remove: async (path: string, directory: boolean) => {
      if (id !== "profile" && failPurge && path !== ".stfolder") {
        failPurge = false;
        throw new Error("synthetic interrupted purge");
      }
      await storage.remove(path, directory);
    } };
  };
  const options = { profileId: "release-recovery-fixture", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024 };
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  let documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false, "OWNER", kit.publicKey);
  await documents.register({ id: "photos", label: "Photos", password: "synthetic-folder-password" });
  await documents.attachDownloads("photos");
  const handle = await documents.beginDownload("photos", "keep.txt", 1, 100);
  await documents.write(handle, 0, Uint8Array.of(9)); await documents.finishDownload(handle);
  const folder = (await documents.status()).folders.find(value => value.id === "photos")!;
  failPurge = true;
  await assert.rejects(documents.releaseLocalCopy("photos", { mode: "dangerous",
    confirmedText: "RELEASE LOCAL COPY" }), /interrupted purge/i);
  assert.equal((await documents.status()).folders.find(value => value.id === "photos")?.browseOnly, true);
  assert.equal((await documents.status()).pendingLocalReleases?.length, 1);
  await assert.rejects(documents.attachDownloads("photos"), /pending local release/i);
  await assert.rejects(documents.register({ id: "photos", label: "Photos" }), /pending local release/i);
  assert.ok(roots.get(folder.storageId)!.files.size > 1);
  await documents.close();
  documents = createDocumentFilesystem(options);
  await documents.initialize(); await documents.unlock("synthetic-master-password");
  assert.deepEqual([...roots.get(folder.storageId)!.files.keys()], [".stfolder"]);
  assert.deepEqual((await documents.status()).pendingLocalReleases, []);
  assert.equal((await documents.localReleaseHistory()).length, 1);
  await documents.close();
});

test("document bridge identifies an invalid transfer field without echoing its value", async () => {
  const { dispatchDocumentCommand } = await import("../packages/core/dist/sync/documentCommands.js");
  const oversized = "synthetic-marker".repeat(300);
  await assert.rejects(dispatchDocumentCommand({} as never, { operation: "beginDownload",
    folderId: "fixture-folder", path: "fixture.bin", size: 1, modifiedMs: 1,
    encrypted: false, contentId: oversized }), error => {
    assert.match(String(error), /contentId.*4096/);
    assert.doesNotMatch(String(error), /synthetic-marker/);
    return true;
  });
});

test("first-run folder storage requires a recoverable master password and retains files across restarts", async () => {
  const { openStorage } = memoryDocumentStorage();
  let secret: string | null = null;
  const restrictedOpenStorage = async (id: string) => {
    assert.match(id, /^(profile|[a-f0-9]{32})$/, "Encrypted profile storage IDs must match the native boundary.");
    return openStorage(id);
  };
  const options = { profileId: "fixture", deviceCounterId: "42", openStorage: restrictedOpenStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => secret,
      save: async (value: string) => { secret = value; }, remove: async () => { secret = null; },
    } };
  let documents = createDocumentFilesystem(options);
  assert.equal((await documents.initialize()).vault.phase, "uninitialized");
  await assert.rejects(documents.createVault("synthetic-master-password", true, "FIRST-DEVICE"), /recovery signing kit/i);
  await assert.rejects(documents.createVault("synthetic-master-password", true, "FIRST-DEVICE", "invalid"), /recovery signing key/i);
  assert.equal((await documents.status()).vault.phase, "uninitialized");
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await documents.createVault("synthetic-master-password", true, "FIRST-DEVICE", kit.publicKey);
  const initialMembership = await documents.ownedDevices();
  assert.equal(initialMembership.devices.length, 1);
  assert.equal(initialMembership.devices[0].syncthingId, "FIRST-DEVICE");
  assert.equal(initialMembership.localDeviceId, initialMembership.devices[0].id);
  assert.deepEqual(await documents.list("syncpeer-root"), []);
  await documents.rememberFolder({ id: "photos", label: "Photos" });
  const [photos] = await documents.list("syncpeer-root");
  assert.equal(photos.id, "photos/", "Root identity is the Syncthing folder ID, not random local storage");
  assert.deepEqual(await documents.list(photos.id), []);
  await documents.register({ id: "photos", label: "Photos", password: "synthetic-remote-password" });
  const handle = await documents.beginDownload("photos", "sample.txt", 3, 1000);
  await documents.write(handle, 0, Uint8Array.of(1, 2, 3));
  await documents.finishDownload(handle);
  await documents.rememberFolder({ id: "music", label: "Music" });
  await documents.close();
  documents = createDocumentFilesystem(options);
  assert.equal((await documents.initialize()).vault.phase, "unlocked");
  const folders = await documents.list("syncpeer-root");
  assert.deepEqual(folders.map(folder => folder.name), ["Photos", "Music"]);
  assert.equal(folders[0].id, photos.id);
  assert.deepEqual(await documents.list(folders[1].id), []);
  assert.deepEqual((await documents.list(photos.id)).map(file => file.name), ["sample.txt"]);
  await documents.close();
});

test("automatic setup does not create an unrecoverable vault when secure storage is unavailable", async () => {
  const { openStorage } = memoryDocumentStorage();
  const documents = createDocumentFilesystem({ profileId: "fixture", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => null, save: async () => {}, remove: async () => {},
    } });
  assert.equal((await documents.initialize()).vault.phase, "uninitialized");
  assert.equal((await documents.status()).vault.phase, "uninitialized");
  await documents.close();
});

test("an injected password KDF port serves vault creation and unlock", async () => {
  const { openStorage } = memoryDocumentStorage();
  let secret: string | null = null;
  const calls: Array<{ password: string; saltLength: number }> = [];
  const kdf: PasswordKdf = async (passwordBytes, salt) => {
    calls.push({ password: new TextDecoder().decode(passwordBytes), saltLength: salt.length });
    return scryptPasswordKdf(passwordBytes, salt);
  };
  const options = { profileId: "kdf-fixture", deviceCounterId: "42", openStorage, kdf,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => secret,
      save: async (value: string) => { secret = value; }, remove: async () => { secret = null; },
    } };
  const documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false);
  await documents.close();
  assert.deepEqual(calls.map(call => ({ passwordLength: call.password.length, saltLength: call.saltLength })), [
    { passwordLength: "synthetic-master-password".length, saltLength: 16 },
    { passwordLength: 64, saltLength: 41 },
  ]);
  const reopened = createDocumentFilesystem(options);
  assert.equal((await reopened.initialize()).vault.phase, "locked");
  await reopened.unlock("synthetic-master-password");
  await reopened.close();
  assert.deepEqual(calls.map(call => ({ passwordLength: call.password.length, saltLength: call.saltLength })), [
    { passwordLength: "synthetic-master-password".length, saltLength: 16 },
    { passwordLength: 64, saltLength: 41 },
    { passwordLength: "synthetic-master-password".length, saltLength: 16 },
    { passwordLength: 64, saltLength: 41 },
  ]);
});

test("fresh encrypted profiles never store document names or content in plaintext", async () => {
  const { roots, openStorage } = memoryDocumentStorage();
  let secret: string | null = null;
  const options = { profileId: "fresh-fixture", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024, rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => secret,
      save: async (value: string) => { secret = value; }, remove: async () => { secret = null; },
    } };
  const documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false);
  await documents.register({ id: "fresh-folder", label: "Private folder label", password: "synthetic-folder-password" });
  await documents.attachDownloads("fresh-folder");
  const name = "private-fresh-install-marker.txt";
  const content = new TextEncoder().encode("fresh install plaintext marker");
  const handle = await documents.beginDownload("fresh-folder", name, content.length, 1);
  await documents.write(handle, 0, content);
  await documents.finishDownload(handle);
  await documents.close();
  for (const [storageId, fixture] of roots) {
    for (const [path, file] of fixture.files) {
      assert.equal(path.includes("private-fresh-install-marker"), false, `Plaintext name leaked in ${storageId}:${path}`);
      const text = new TextDecoder().decode(file.bytes);
      assert.equal(text.includes("fresh install plaintext marker"), false, `Plaintext content leaked in ${storageId}:${path}`);
      assert.equal(text.includes("Private folder label"), false, `Plaintext label leaked in ${storageId}:${path}`);
    }
  }
});

test("directory catalogs stay encrypted and cache eviction preserves favorites and local edits", async () => {
  const { roots, openStorage } = memoryDocumentStorage();
  let secret: string | null = null;
  const options = { profileId: "policy-fixture", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 100,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => secret,
      save: async (value: string) => { secret = value; }, remove: async () => { secret = null; } } };
  const documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createVault("synthetic-master-password", true);
  await documents.register({ id: "folder", label: "Folder", password: "synthetic-password" });
  await documents.attachDownloads("folder");
  await documents.saveDirectorySnapshot("folder", "synthetic-device", "", {
    entries: [{ name: "remote-only.txt", path: "remote-only.txt", type: "file", size: 9, modifiedMs: 1 }],
    versionKey: "v1", loadedAtMs: 10,
  });
  assert.equal((await documents.loadDirectorySnapshot("folder", "synthetic-device", ""))?.entries[0].name,
    "remote-only.txt");
  for (const path of ["favorite.txt", "evictable.txt", "edited.txt"]) {
    const handle = await documents.beginDownload("folder", path, 3, 1);
    await documents.write(handle, 0, Uint8Array.of(1, 2, 3));
    await documents.finishDownload(handle);
  }
  const settings = await documents.profileSettings();
  settings.profile.cache.overrideBytes = 6;
  settings.folders.folder = { exclusions: [], ignorePatterns: [], paused: false,
    favorites: [{ key: "file:folder:favorite.txt", folderId: "folder", path: "favorite.txt",
      name: "favorite.txt", kind: "file" }] };
  await documents.saveProfileSettings(settings);
  const [folder] = await documents.list("syncpeer-root");
  const edited = (await documents.list(folder.id)).find(entry => entry.name === "edited.txt")!;
  const writer = await documents.open(edited.id, "rw");
  await documents.write(writer, 0, Uint8Array.of(9));
  await documents.release(writer);
  const evictable = (await documents.list(folder.id)).find(entry => entry.name === "evictable.txt")!;
  const reader = await documents.open(evictable.id, "r");
  const protectedResult = await documents.enforceCacheQuota();
  assert.deepEqual(protectedResult.evicted, []);
  assert.equal(protectedResult.protectedBytes, 9);
  assert.deepEqual(await documents.read(reader, 0, 3), Uint8Array.of(1, 2, 3));
  await assert.rejects(documents.discardCachedFile(evictable.id), /Close the document/);
  await assert.rejects(documents.discardCachedFile(edited.id), /local edits/);
  const favorite = (await documents.list(folder.id)).find(entry => entry.name === "favorite.txt")!;
  await assert.rejects(documents.discardCachedFile(favorite.id), /favorite selection/);
  const beforeEviction = await documents.syncBaseline(evictable.id);
  await documents.release(reader);
  assert.deepEqual((await documents.enforceCacheQuota({ folderId: "folder", path: "evictable.txt" })).evicted, [],
    "The just-finished manual download stays available during its quota pass");
  const result = await documents.enforceCacheQuota();
  assert.deepEqual(result.evicted, ["folder:evictable.txt"]);
  assert.equal(await documents.syncBaseline(evictable.id), undefined);
  await assert.rejects(documents.providerStat(evictable.id), /unavailable/);
  assert.equal((await documents.list(folder.id)).some(entry => entry.name === "evictable.txt"), false);
  const download = await documents.beginDownload("folder", "evictable.txt", 3, 1);
  await documents.write(download, 0, Uint8Array.of(1, 2, 3));
  await documents.finishDownload(download);
  assert.equal((await documents.syncBaseline(evictable.id))?.versionKey, beforeEviction?.versionKey,
    "Re-downloading identical evicted bytes must preserve the original causal version");
  assert.equal((await documents.providerStat(evictable.id)).name, "evictable.txt");
  assert.equal(await documents.discardCachedFile(evictable.id), true);
  assert.equal(await documents.syncBaseline(evictable.id), undefined);
  assert.deepEqual((await documents.cachedFiles()).map(file => file.path).sort(), ["edited.txt", "favorite.txt"]);
  assert.deepEqual(await documents.clearDisposableDownloads(), { removed: 0, preserved: 2 });
  for (const root of roots.values()) for (const entry of root.files.values()) {
    assert.equal(Buffer.from(entry.bytes).includes(Buffer.from("remote-only.txt")), false);
  }
  await documents.close();
});

test("opening a downloaded encrypted file without edits never removes it from DocumentsProvider", async () => {
  const { openStorage } = memoryDocumentStorage();
  const documents = createDocumentFilesystem({ profileId: "downloaded-open-fixture", deviceCounterId: "42",
    openStorage, profile: await openStorage("profile"), randomBytes });
  try {
    await documents.initialize();
    await documents.createVault("synthetic-master", false);
    await documents.register({ id: "folder", label: "Fixture", password: "synthetic-folder-password" });
    await documents.attachDownloads("folder");
    const content = Uint8Array.of(1, 2, 3, 4);
    const download = await documents.beginDownload("folder", "database.kdbx", content.length, 1000);
    await documents.write(download, 0, content);
    await documents.finishDownload(download);
    const [folder] = await documents.list("syncpeer-root");
    const file = (await documents.list(folder.id)).find(value => value.name === "database.kdbx")!;
    assert.ok(file, "Downloaded file should be visible before opening.");
    assert.deepEqual(await documents.versions(file.id), [], "An absent archive directory means no history.");
    const opened = await documents.open(file.id, "rw");
    assert.deepEqual(await documents.read(opened, 0, 4), content);
    await documents.release(opened);
    assert.ok((await documents.list(folder.id)).some(value => value.id === file.id));
    assert.ok((await documents.cachedFiles()).some(value => value.path === "database.kdbx"));
    const reader = await documents.open(file.id, "r");
    assert.deepEqual(await documents.read(reader, 0, 4), content);
    await documents.release(reader);
  } finally { await documents.close(); }
});


test("published documents remain readable during a stalled download commit and publication notifies consumers", async () => {
  const { openStorage: backing } = memoryDocumentStorage();
  let hold = false, entered!: () => void, unblock!: () => void;
  const enteredCommit = new Promise<void>(resolve => { entered = resolve; });
  const resumeCommit = new Promise<void>(resolve => { unblock = resolve; });
  let notifications = 0;
  const openStorage = async (id: string) => {
    const storage = await backing(id);
    return { ...storage, createSink: async (path: string, size: number) => {
      const sink = await storage.createSink(path, size);
      return { ...sink, commit: async () => {
        if (hold && path.includes(".syncthing-enc/")) {
          hold = false; entered(); await resumeCommit;
        }
        await sink.commit();
      } };
    } };
  };
  const documents = createDocumentFilesystem({ profileId: "concurrent-download", deviceCounterId: "42",
    openStorage, profile: await openStorage("profile"), randomBytes, onDocumentChange: () => { notifications++; } });
  let publishing: Promise<void> | undefined;
  try {
    await documents.initialize();
    await documents.createVault("synthetic-master", false);
    await documents.register({ id: "folder", label: "Folder", password: "synthetic-folder-password" });
    await documents.attachDownloads("folder");
    const content = Uint8Array.of(1, 2, 3, 4);
    const old = await documents.beginDownload("folder", "old.mp4", content.length, 1000);
    await documents.write(old, 0, content); await documents.finishDownload(old);
    assert.equal(notifications, 1);
    const [folder] = await documents.list("syncpeer-root");
    const incoming = await documents.beginDownload("folder", "new.mp4", content.length, 2000);
    await documents.write(incoming, 0, content);
    hold = true;
    publishing = documents.finishDownload(incoming);
    await Promise.race([enteredCommit, publishing.then(() => assert.fail("Commit did not stall"))]);
    const result = await Promise.race([
      (async () => {
        assert.equal((await documents.cacheRegistrations()).folders.length, 1);
        assert.deepEqual((await documents.cachedStatuses("folder", ["old.mp4", "new.mp4"])).map(file => file.available), [true, false]);
        const items = await documents.list(folder.id);
        assert.deepEqual(items.map(item => item.name), ["old.mp4"]);
        const reader = await documents.open(items[0].id, "r");
        assert.deepEqual(await documents.read(reader, 0, content.length), content);
        return reader;
      })(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Published reads blocked by download")), 2000)),
    ]);
    assert.equal(notifications, 1);
    unblock(); await publishing;
    assert.equal(notifications, 2);
    assert.deepEqual((await documents.cachedStatuses("folder", ["old.mp4", "new.mp4"])).map(file => file.available), [true, true]);
    assert.deepEqual((await documents.list(folder.id)).map(item => item.name).sort(), ["new.mp4", "old.mp4"]);
    await documents.release(result);
  } finally {
    unblock(); await publishing?.catch(() => {});
    await documents.close();
  }
});

test("DocumentsProvider can recreate deleted files and directories over replica tombstones", async () => {
  const { openStorage } = memoryDocumentStorage();
  const documents = createDocumentFilesystem({ profileId: "recreate-tombstones", deviceCounterId: "42",
    openStorage, profile: await openStorage("profile"), randomBytes });
  try {
    await documents.initialize();
    await documents.createVault("synthetic-master", false);
    await documents.register({ id: "folder", label: "Folder", password: "synthetic-folder-password" });
    const [root] = await documents.list("syncpeer-root");
    for (const [name, directory] of [["reused.txt", false], ["reused-directory", true]] as const) {
      const original = await documents.create(root.id, name, directory);
      assert.equal(await documents.remove(original.id), true);
      assert.equal((await documents.list(root.id)).some(entry => entry.name === name), false);
      const recreated = await documents.create(root.id, name, directory);
      assert.equal(recreated.name, name);
      assert.equal(recreated.directory, directory);
      await assert.rejects(documents.create(root.id, name, directory), /changed|exists/i);
    }
  } finally { await documents.close(); }
});

test("registered encrypted documents reopen with remembered credentials, and lock revokes handles", async () => {
  const { roots, openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const options = { profileId: "synthetic-profile", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, save: async (secret: string) => { remembered = secret; },
      load: async () => remembered, remove: async () => { remembered = null; } } };
  let documents = createDocumentFilesystem(options);
  assert.equal((await documents.initialize()).vault.phase, "uninitialized");
  await documents.createVault("synthetic-master", true);
  await documents.register({ id: "fixture-folder", label: "Fixture", password: "synthetic-folder-password" });
  const profileSettings = await documents.profileSettings();
  profileSettings.profile.versioning = "trash";
  profileSettings.folders["fixture-folder"] = { favorites: [{ key: "folder:fixture-folder:",
    folderId: "fixture-folder", path: "", name: "Fixture", kind: "folder" }], exclusions: [],
    ignorePatterns: [], paused: false };
  await documents.saveProfileSettings(profileSettings);
  const [folder] = await documents.list("syncpeer-root");
  const file = await documents.create(folder.id, "sample.txt", false);
  const writer = await documents.open(file.id, "rw");
  await documents.write(writer, 0, Uint8Array.of(1, 2, 3, 4));
  await documents.flush(writer);
  await documents.write(writer, 1, Uint8Array.of(8, 9));
  await documents.release(writer);
  await documents.close();
  documents = createDocumentFilesystem(options);
  assert.equal((await documents.initialize()).vault.phase, "unlocked");
  assert.equal((await documents.list(folder.id))[0].size, 4);
  const reader = await documents.open(file.id, "r");
  assert.deepEqual(await documents.read(reader, 0, 4), Uint8Array.of(1, 8, 9, 4));
  const firstWriter = await documents.open(file.id, "rw");
  const staleWriter = await documents.open(file.id, "rw");
  await documents.write(firstWriter, 0, Uint8Array.of(5));
  await documents.flush(firstWriter);
  await documents.write(staleWriter, 0, Uint8Array.of(6));
  await assert.rejects(documents.flush(staleWriter), /changed|version|stale/i);
  await assert.rejects(documents.write(staleWriter, 0, Uint8Array.of(7)), /closed/i);
  await documents.release(firstWriter);
  const append = await documents.open(file.id, "wa");
  await documents.write(append, 0, Uint8Array.of(10));
  await documents.release(append);
  const currentReader = await documents.open(file.id, "r");
  assert.deepEqual(await documents.read(currentReader, 0, 5), Uint8Array.of(5, 8, 9, 4, 10));
  const versions = await documents.versions(file.id);
  assert.ok(versions.length >= 2);
  const archived = versions.at(-1)!;
  await documents.restoreVersion(file.id, archived.id);
  const restoredReader = await documents.open(file.id, "r");
  const restoredBytes = await documents.read(restoredReader, 0, archived.sizeBytes);
  assert.notDeepEqual(restoredBytes, Uint8Array.of(5, 8, 9, 4, 10));
  await documents.release(restoredReader);
  assert.ok((await documents.versions(file.id)).length > versions.length,
    "Restore archives the current bytes and publishes restored data as a new version");
  profileSettings.profile.versioning = "simple";
  await documents.saveProfileSettings(profileSettings);
  for (const byte of [11, 12]) {
    const revision = await documents.open(file.id, "rwt");
    await documents.write(revision, 0, Uint8Array.of(byte));
    await documents.release(revision);
  }
  assert.equal((await documents.versions(file.id)).length, 1,
    "Encrypted archives apply the same selected simple-version retention policy");
  await documents.lock();
  await assert.rejects(documents.read(reader, 0, 1));
  await documents.close();
  documents = createDocumentFilesystem(options);
  assert.equal((await documents.initialize()).vault.phase, "locked", "Manual lock survives restart");
  await assert.rejects(documents.unlock("wrong-password"));
  await documents.unlock("synthetic-master");
  const recovered = await documents.list(folder.id);
  assert.equal(recovered.length, 2, "Stale acknowledged edits recover as a separate conflict copy");
  assert.deepEqual((await documents.status()).recoveryIssues, []);
  const conflict = recovered.find(file => file.name.includes(".sync-conflict-"))!;
  const conflictReader = await documents.open(conflict.id, "r");
  assert.deepEqual(await documents.read(conflictReader, 0, 4), Uint8Array.of(6, 8, 9, 4));
  await documents.release(conflictReader);
  const transfer = await documents.beginDownload("fixture-folder", "nested/download.txt", 4, 1000);
  assert.equal((await documents.list(folder.id)).some(file => file.name === "nested"), true);
  await documents.write(transfer, 2, Uint8Array.of(3, 4));
  await assert.rejects(documents.finishDownload(transfer), /incomplete/i);
  await documents.write(transfer, 0, Uint8Array.of(1, 2));
  await documents.finishDownload(transfer);
  const renameSource = await documents.create(folder.id, "rename-source.txt", false);
  const renameWriter = await documents.open(renameSource.id, "rwt");
  await documents.write(renameWriter, 0, Uint8Array.of(4, 5, 6));
  await documents.release(renameWriter);
  const renamed = await documents.rename(renameSource.id, "renamed.txt");
  const renamedReader = await documents.open(renamed.id, "r");
  assert.deepEqual(await documents.read(renamedReader, 0, 3), Uint8Array.of(4, 5, 6));
  await documents.release(renamedReader);
  assert.equal(await documents.remove(renamed.id), true);
  assert.equal((await documents.list(folder.id)).some(file => file.name === "renamed.txt"), false);
  const removableDirectory = await documents.create(folder.id, "removable", true);
  const removableFile = await documents.create(removableDirectory.id, "nested.txt", false);
  const removableWriter = await documents.open(removableFile.id, "rwt");
  await documents.write(removableWriter, 0, Uint8Array.of(7, 8, 9));
  await documents.release(removableWriter);
  assert.equal(await documents.remove(removableDirectory.id), true);
  await assert.rejects(documents.stat(removableFile.id), /unavailable/i);
  assert.equal((await documents.list(folder.id)).some(file => file.name === "removable"), false);
  await documents.attachDownloads("fixture-folder");
  const cached = await documents.cachedFiles();
  const downloaded = cached.find(file => file.path === "nested/download.txt")!;
  assert.equal(downloaded.sizeBytes, 4);
  const picker = await documents.open(encodeDocumentId(decodeDocumentId(folder.id).folderId, downloaded.path), "rw");
  await documents.write(picker, 0, Uint8Array.of(9));
  await documents.release(picker);
  await assert.rejects(documents.beginDownload("fixture-folder", downloaded.path, 4, 2000), /Local edits/);
  const partial = await documents.beginDownload("fixture-folder", "partial.txt", 4, 3000);
  await documents.write(partial, 0, Uint8Array.of(1));
  await documents.close();
  documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.unlock("synthetic-master");
  assert.equal((await documents.status()).folders[0].downloads, true);
  assert.equal((await documents.cachedFiles()).some(file => file.path === "partial.txt"), false, "Incomplete downloads must never be recovered as complete files");
  await documents.close();
  for (const root of roots.values()) for (const entry of root.files.values()) {
    assert.equal(Buffer.from(entry.bytes).includes(Buffer.from("synthetic-folder-password")), false);
  }
  const crypto = await deriveUntrustedFolderCrypto("fixture-folder", "synthetic-folder-password");
  let archives = 0;
  try {
    for (const root of roots.values()) for (const [path, entry] of root.files) {
      if (!path.startsWith(".stversions/") || entry.type !== "file") continue;
      const encryptedName = path.split("/").slice(2).join("/");
      assert.ok(encryptedName, "Archive retains the original encrypted path");
      const metadata = await loadEncryptedDiskMetadata({ size: entry.bytes.length,
        readRange: async (offset, size) => entry.bytes.slice(offset, offset + size) }, encryptedName, crypto.folderKey);
      try {
        assert.ok(["sample.txt", "nested/download.txt", "rename-source.txt", "renamed.txt",
          "removable/nested.txt"].includes(metadata.fileInfo.name));
        archives++;
      } finally { metadata.fileKey.fill(0); }
    }
    assert.ok(archives > 0);
  } finally { crypto.folderKey.fill(0); }
});

test("legacy folder registrations migrate only after encrypted read-back and stay hidden while locked", async () => {
  const { roots, openStorage } = memoryDocumentStorage();
  const profile = await openStorage("profile");
  const options = { profileId: "migration-fixture", deviceCounterId: "42", openStorage, profile, randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => null,
      save: async () => {}, remove: async () => {} } };
  const documents = createDocumentFilesystem(options);
  await documents.initialize();
  await documents.createVault("synthetic-master-password", false);
  await documents.close();
  const legacy = [{ id: "legacy-folder", label: "Private legacy label", storageId: "legacy-root" }];
  const data = new TextEncoder().encode(JSON.stringify(legacy));
  const sink = await profile.createSink(".syncpeer-document-folders", data.length);
  await sink.write(0, data); await sink.commit();
  const reopened = createDocumentFilesystem(options);
  assert.deepEqual((await reopened.initialize()).folders, []);
  assert.ok(roots.get("profile")!.files.has(".syncpeer-document-folders"));
  assert.deepEqual((await reopened.unlock("synthetic-master-password")).folders, legacy);
  assert.equal(roots.get("profile")!.files.has(".syncpeer-document-folders"), false);
  await reopened.lock();
  assert.deepEqual((await reopened.status()).folders, []);
  const locked = await dispatchDocumentCommandWithSessionConfiguration(
    reopened, { operation: "cacheRegistrations" }, () => {});
  assert.equal((locked as { vault: { phase: string } }).vault.phase, "locked");
  assert.deepEqual((locked as { folders: unknown[] }).folders, [],
    "Locked registration snapshots must not expose folder metadata");
  await reopened.close();
});

test("backup commands restore portable credentials without device-local roots or documents", async () => {
  const { dispatchDocumentCommand } = await import("../packages/core/dist/sync/documentCommands.js");
  const makeDocuments = async (options?: {
    onSessionConfigurationChange?: () => void;
    onDiagnostic?: (event: string) => void;
    beforeLock?: () => Promise<void>;
  }) => {
    const fixture = memoryDocumentStorage();
    const openStorage = async (id: string) => {
      const bytes = await fixture.openStorage(id);
      return { ...bytes, withLock: async <T>(operation: () => Promise<T>) => {
        await options?.beforeLock?.();
        return bytes.withLock(operation);
      } };
    };
    return createDocumentFilesystem({ profileId: "backup-fixture", deviceCounterId: "42", openStorage,
      profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024,
      rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => null,
        save: async () => {}, remove: async () => {} },
      onSessionConfigurationChange: options?.onSessionConfigurationChange,
      onDiagnostic: options?.onDiagnostic });
  };
  const source = await makeDocuments();
  await source.initialize();
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await source.createVault("synthetic-master-password", false, "SOURCE", kit.publicKey);
  await assert.rejects(dispatchDocumentCommand(source, { operation: "sessionSharedFolders" }),
    /remote device identity/i);
  const [sourceSettings] = await source.sessionSharedFolders("SOURCE");
  assert.match(sourceSettings.id, /^[a-f0-9]{32}$/);
  assert.equal(sourceSettings.encryption.mode, "encrypted");
  assert.equal((sourceSettings.encryption as { password: string }).password.length, 64);
  assert.deepEqual(await source.list("syncpeer-root"), [], "The settings folder is never user-visible");
  await source.register({ id: "photos", label: "Photos", password: "synthetic-folder-password" });
  assert.deepEqual((await source.sharedPersonalSpaceSettings()).settings?.folders.photos.credential,
    { label: "Photos", password: "synthetic-folder-password" });
  await source.saveConnectionPasswords({ photos: "synthetic-folder-password" });
  await source.saveUiState({ deviceLocal: "synthetic-private-device" });
  const backup = await dispatchDocumentCommand(source, { operation: "exportRecoveryBackup", password: "synthetic-backup-password" });
  const pairedIdentity = await createOwnedDeviceIdentity(crypto.subtle, randomBytes, "PAIRED");
  const joiningDevice = { id: pairedIdentity.id, syncthingId: pairedIdentity.syncthingId,
    state: pairedIdentity.state, signingKey: pairedIdentity.signingKey };
  const pairingTransfer = await dispatchDocumentCommand(source, { operation: "exportPairingTransfer",
    localDeviceId: "SOURCE", joiningDevice });
  assert.deepEqual(await source.sessionSharedFolders("EXTERNAL"), [],
    "An ordinary external peer must never receive the hidden personal-space settings folder");
  assert.equal((await source.sessionSharedFolders("PAIRED"))[0]?.id, sourceSettings.id,
    "An approved owned device may receive the settings folder");
  assert.equal((await source.sessionSharedFolders("P-A-I-R-E-D"))[0]?.id, sourceSettings.id,
    "Formatted forms of an approved device ID select the same policy");
  const target = await makeDocuments();
  await target.initialize();
  await assert.rejects(dispatchDocumentCommand(target, { operation: "restoreRecoveryBackup", backup,
    recoveryPassword: "wrong-password", password: "new-synthetic-master" }));
  await dispatchDocumentCommand(target, { operation: "restoreRecoveryBackup", backup,
    recoveryPassword: "synthetic-backup-password", password: "new-synthetic-master" });
  await assert.rejects(dispatchDocumentCommand(target, { operation: "recoverOwnedDevice",
    localDeviceId: "RECOVERED", kit, password: "wrong-password" }), /recovery kit/i);
  await dispatchDocumentCommand(target, { operation: "recoverOwnedDevice",
    localDeviceId: "RECOVERED", kit, password: "synthetic-offline-kit-password" });
  assert.deepEqual((await target.ownedDevices()).devices.map(device => [device.syncthingId, device.state]),
    [["SOURCE", "revoked"], ["RECOVERED", "active"]]);
  assert.deepEqual((await target.status()).folders, []);
  assert.equal(await target.uiState(), null);
  assert.deepEqual(await target.connectionPasswords(), { photos: "synthetic-folder-password" });
  await target.register({ id: "photos", label: "Recovered photos", password: "synthetic-folder-password" });
  assert.deepEqual(await target.cachedFiles(), []);
  let pairedSessionInvalidations = 0;
  let beforePairedLock = async () => {};
  let pairedDiagnostic: (event: string) => void = () => {};
  const paired = await makeDocuments({
    onSessionConfigurationChange: () => { pairedSessionInvalidations += 1; },
    onDiagnostic: event => pairedDiagnostic(event),
    beforeLock: () => beforePairedLock(),
  });
  await paired.initialize();
  await dispatchDocumentCommand(paired, { operation: "importPairingTransfer", transfer: pairingTransfer,
    identity: pairedIdentity, password: "paired-device-master", remember: false });
  const [pairedSettings] = await paired.sessionSharedFolders("SOURCE");
  assert.equal(pairedSettings.id, sourceSettings.id);
  assert.deepEqual(pairedSettings.encryption, sourceSettings.encryption);
  assert.deepEqual(await paired.list("syncpeer-root"), [], "Pairing does not expose the settings folder");
  assert.deepEqual((await dispatchDocumentCommand(paired, { operation: "ownedDevices" }) as { devices: unknown[] }).devices,
    pairingTransfer.trust.updates.at(-1)?.devices);
  assert.deepEqual(await paired.connectionPasswords(), {}, "Pairing does not copy device-local credentials directly");
  assert.equal(await pairedSettings.replica?.receive?.(pairedSettings.id,
    await sourceSettings.replica!.scan(), sourceSettings.replica!.readBlock), true);
  assert.deepEqual((await paired.status()).folders.map(folder => folder.id), ["photos"],
    "The approved peer imports the signed credential after encrypted settings replica exchange.");
  assert.equal(pairedSessionInvalidations, 1,
    "A received credential must invalidate the prepared/live peer view when hydration changes the effective folder set.");
  await paired.sessionSharedFolders("SOURCE");
  const sourceProfile = await source.profileSettings();
  sourceProfile.folders.photos = { ...defaultFolderSettings(), favorites: [{
    key: "folder:photos:", folderId: "photos", path: "", name: "Photos", kind: "folder",
  }] };
  await source.saveProfileSettings(sourceProfile);
  assert.equal(await pairedSettings.replica?.receive?.(pairedSettings.id,
    await sourceSettings.replica!.scan(), sourceSettings.replica!.readBlock), true);
  await paired.status();
  assert.equal(pairedSessionInvalidations, 1,
    "Another device's received favorite selection must not rebuild this device's live peer session.");
  await source.savePersonalSpaceSetting(["folders", "photos", "shareTargets"],
    [{ kind: "device", syncthingId: "PAIRED" }]);
  assert.equal(await pairedSettings.replica?.receive?.(pairedSettings.id,
    await sourceSettings.replica!.scan(), sourceSettings.replica!.readBlock), true);
  await paired.status();
  assert.equal(pairedSessionInvalidations, 2,
    "A received share-target change must invalidate this device's prepared/live peer view.");
  await source.savePersonalSpaceSetting(["folders", "photos", "shareTargets"],
    [{ kind: "personal-space" }]);
  const firstUpdate = await sourceSettings.replica!.scan();
  await source.savePersonalSpaceSetting(["folders", "photos", "shareTargets"],
    [{ kind: "device", syncthingId: "SOURCE" }]);
  const secondUpdate = await sourceSettings.replica!.scan();
  const refreshBlocked = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  pairedDiagnostic = event => {
    if (event !== "document.settings_refresh.started") return;
    pairedDiagnostic = () => {};
    beforePairedLock = async () => {
      beforePairedLock = async () => {};
      refreshBlocked.resolve();
      await releaseRefresh.promise;
    };
  };
  await pairedSettings.replica!.receive!(pairedSettings.id, firstUpdate, sourceSettings.replica!.readBlock);
  await refreshBlocked.promise;
  try {
    await pairedSettings.replica!.receive!(pairedSettings.id, secondUpdate, sourceSettings.replica!.readBlock);
  } finally { releaseRefresh.resolve(); }
  await paired.status();
  assert.equal(pairedSessionInvalidations, 3,
    "A received revision during refresh must not consume the new configuration key without invalidating the session.");
  await assert.rejects(paired.register({ id: "photos", label: "Photos", password: "wrong-password" }),
    /password changes/i);
  await assert.rejects(dispatchDocumentCommand(target, { operation: "restoreRecoveryBackup", backup,
    recoveryPassword: "synthetic-backup-password", password: "new-synthetic-master" }), /already exists/);
  await source.close(); await target.close(); await paired.close();
});

test("personal-space settings replica survives restart and is revoked by lock", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const options = { profileId: "settings-folder-fixture", deviceCounterId: "42", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async (value: string) => { remembered = value; }, remove: async () => { remembered = null; } } };
  let documents = createDocumentFilesystem(options);
  await documents.initialize();
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await documents.createVault("synthetic-master-password", true, "DEVICE", kit.publicKey);
  const [settings] = await documents.sessionSharedFolders("DEVICE");
  const deviceId = (await documents.ownedDevices()).localDeviceId!;
  const change = { id: "one", deviceId, path: ["folders", "photos", "retention"],
    parents: [], value: { minimumCopies: 2, retentionRevision: 2, holders: [] } };
  await documents.appendPersonalSpaceChange(change);
  await assert.rejects(documents.appendPersonalSpaceChange(change), /already exists|duplicate/i);
  assert.equal((await documents.sharedPersonalSpaceSettings()).settings?.folders.photos.minimumCopies, 2);
  await documents.appendPersonalSpaceChange({ ...change, id: "two",
    value: { minimumCopies: 3, retentionRevision: 2, holders: [] } });
  const conflict = await documents.sharedPersonalSpaceSettings();
  assert.equal(conflict.settings, null);
  assert.deepEqual(conflict.conflicts[0]?.heads, ["one", "two"]);
  await documents.resolvePersonalSpaceConflict(["folders", "photos", "retention"], "two");
  assert.equal((await documents.sharedPersonalSpaceSettings()).settings?.folders.photos.minimumCopies, 3);
  await documents.close();

  documents = createDocumentFilesystem(options);
  assert.equal((await documents.initialize()).vault.phase, "unlocked");
  const [reopened] = await documents.sessionSharedFolders("DEVICE");
  assert.equal(reopened.id, settings.id);
  const persisted = await documents.personalSpaceChanges();
  assert.equal(persisted.length, 3);
  assert.equal(typeof persisted[0]?.signature, "string");
  assert.equal((await documents.sharedPersonalSpaceSettings()).settings?.folders.photos.minimumCopies, 3);
  await documents.lock();
  await assert.rejects(documents.sessionSharedFolders("DEVICE"), /locked/i);
  await documents.close();
});

test("an approved device registers a signed shared folder credential without auto-downloading", async () => {
  const { openStorage } = memoryDocumentStorage();
  const documents = createDocumentFilesystem({ profileId: "shared-credential-fixture", deviceCounterId: "42",
    openStorage, profile: await openStorage("profile"), randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024 });
  await documents.initialize();
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await documents.createVault("synthetic-master-password", false, "DEVICE", kit.publicKey);
  const deviceId = (await documents.ownedDevices()).localDeviceId!;
  await documents.rememberFolder({ id: "photos", label: "Photos" });
  await documents.appendPersonalSpaceChange({ id: "shared-credential", deviceId,
    path: ["folders", "photos", "credential"], parents: [],
    value: { label: "Photos", password: "synthetic-shared-folder-password" } });
  await documents.sessionSharedFolders("DEVICE");
  assert.deepEqual((await documents.status()).folders.map(folder => [folder.id, Boolean(folder.downloads)]),
    [["photos", false]]);
  await assert.rejects(documents.register({ id: "photos", label: "Photos",
    password: "wrong-password" }), /password changes/i);
  await documents.register({ id: "photos", label: "Photos",
    password: "synthetic-shared-folder-password" });
  assert.deepEqual((await documents.status()).folders.map(folder => [folder.id, Boolean(folder.downloads)]),
    [["photos", false]], "A rejected password must not replace the signed credential or start downloads.");
  assert.equal((await documents.personalSpaceChanges()).length, 1,
    "Importing a shared credential must not republish it as a conflicting edit.");
  await documents.close();
});

test("shared favorite selections apply to the local profile while other devices remain isolated", async () => {
  const { openStorage } = memoryDocumentStorage();
  const documents = createDocumentFilesystem({ profileId: "shared-favorites-fixture", deviceCounterId: "43", openStorage,
    profile: await openStorage("profile"), randomBytes, availableBytes: async () => 1024 * 1024 * 1024,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => null,
      save: async () => {}, remove: async () => {} } });
  await documents.initialize();
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  await documents.createVault("synthetic-master-password", false, "DEVICE", kit.publicKey);
  const deviceId = (await documents.ownedDevices()).localDeviceId!;
  const favorite = { folderId: "photos", key: "file:photos:a", path: "a", name: "A", kind: "file" as const };
  await documents.savePersonalSpaceSetting(["folders", "photos", "devices", deviceId],
    { favorites: [favorite], exclusions: [] });
  await documents.savePersonalSpaceSetting(["folders", "photos", "devices", "another-device"],
    { favorites: [], exclusions: [] }).then(() => assert.fail("A device must not edit another device's selection"),
      error => assert.match(String(error), /device selection/i));
  assert.deepEqual((await documents.profileSettings()).folders.photos.favorites, [favorite]);
  const next = await documents.profileSettings();
  next.folders.photos.favorites = [];
  await documents.saveProfileSettings(next);
  assert.deepEqual((await documents.profileSettings()).folders.photos.favorites, []);
  assert.equal((await documents.personalSpaceChanges()).length, 2);
  await documents.close();
});

test("an existing vault keeps local favorites until its device writes a shared selection", async () => {
  const { openStorage } = memoryDocumentStorage();
  const profile = await openStorage("profile");
  await profile.initializeReplica();
  const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
  const favorite = { folderId: "photos", key: "folder:photos:", path: "", name: "Photos", kind: "folder" as const };
  const vault = createCredentialVault({ profileId: "existing-favorites-fixture", randomBytes,
    storage: createCredentialVaultStorage(profile, profile),
    bootstrapStorage: createPersonalSpaceBootstrapStorage(profile, profile), revokeAccess: async () => {} });
  await vault.create("synthetic-master-password", false, "DEVICE", kit.publicKey);
  await vault.saveProfileSettings({ ...defaultProfileSettings(), folders: {
    photos: { ...defaultFolderSettings(), favorites: [favorite] },
  } });
  await vault.close();

  const documents = createDocumentFilesystem({ profileId: "existing-favorites-fixture", deviceCounterId: "44",
    openStorage, profile, randomBytes, availableBytes: async () => 1024 * 1024 * 1024,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => null,
      save: async () => {}, remove: async () => {} } });
  await documents.initialize();
  await documents.unlock("synthetic-master-password");
  const legacy = (await documents.profileSettings()).folders.photos;
  assert.deepEqual(legacy.favorites, [], "A legacy root favorite is no longer a bookmark");
  assert.equal(legacy.sync, "whole-folder", "A legacy root favorite becomes the whole-folder sync mode");
  const deviceId = (await documents.ownedDevices()).localDeviceId!;
  await documents.savePersonalSpaceSetting(["folders", "photos", "devices", deviceId],
    { favorites: [], exclusions: [] });
  assert.equal((await documents.profileSettings()).folders.photos.sync, undefined,
    "An explicit shared selection without sync must still replace the legacy whole-folder choice");
  await documents.close();
});

test("native folders keep plaintext content in the chosen directory and metadata in the private store", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "native-folder-fixture", deviceCounterId: "11", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: {
      isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; },
    },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "journal", label: "Journal", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "journal-directory" });
    const rootId = encodeDocumentId("journal", "");
    const folderId = (await documents.create(rootId, "notes", true)).id;
    const fileId = (await documents.create(folderId, "entry.txt", false)).id;
    const bytes = new TextEncoder().encode("native entry");
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, bytes);
    await documents.flush(handle);
    await documents.release(handle);

    const content = roots.get("journal-directory")!;
    assert.deepEqual(content.files.get("notes/entry.txt")?.bytes, bytes,
      "Native content must be a real file at its real relative path");
    const privateStore = [...roots.entries()]
      .find(([id]) => id !== "profile" && id !== "journal-directory")?.[1];
    assert.ok(privateStore, "The folder keeps a private store for its history");
    assert.ok(!privateStore!.files.has("notes/entry.txt"), "Native content must not be duplicated in the private store");
    assert.ok(privateStore!.files.has(".syncpeer-replica-index"), "Causal history stays encrypted in the private store");

    const reopened = await documents.open(fileId, "r");
    assert.equal(new TextDecoder().decode(await documents.read(reopened, 0, bytes.length)), "native entry");
    await documents.release(reopened);
    assert.equal((await documents.status()).folders.find(folder => folder.id === "journal")?.storageBackend, "native");
    assert.equal((await documents.cacheRegistrations()).folders.find(folder => folder.id === "journal")?.storageBackend,
      "native", "The folder list learns about real local directories from the cheap registry read");
    // "Open Local" shows the real directory, so directory metadata names its native root.
    assert.equal((await documents.stat(rootId)).nativeRootId, "journal-directory");
    assert.equal((await documents.stat(folderId)).nativeRootId, "journal-directory");
    assert.equal((await documents.stat(fileId)).nativeRootId, undefined,
      "Files keep opening through Syncpeer's provider");

    await assert.rejects(
      documents.register({ id: "journal", label: "Journal", storageBackend: "native", nativeRootId: "other-directory" }),
      /storage backend requires migration/);
    await documents.register({ id: "journal", label: "Journal", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "journal-directory" });
    assert.equal(content.files.get("notes/entry.txt")?.bytes.length, bytes.length,
      "Re-registering the same native root must not disturb its files");
  } finally { await documents.close(); }
});

test("native folders reject local copy release because their files are the user's copy", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "native-release-fixture", deviceCounterId: "12", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "native", label: "Native", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "native-directory" });
    await documents.attachDownloads("native");
    await assert.rejects(documents.releaseLocalCopy("native", "dangerous", "RELEASE LOCAL COPY"),
      /Native folders keep their files in the selected directory/);
  } finally { await documents.close(); }
});

test("native folder adoption requires explicit initial-merge confirmation", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "native-merge-fixture", deviceCounterId: "13", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    const content = await openStorage("prefilled-directory");
    await content.initializeReplica();
    const sink = await content.createSink("existing.txt", 7);
    await sink.write(0, new TextEncoder().encode("prefill")); await sink.commit();

    await assert.rejects(documents.register({ id: "native", label: "Native", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "prefilled-directory" }),
    /confirm merging them into this shared folder/);
    assert.equal((await documents.status()).folders.length, 0,
      "A refused adoption must not register the folder");

    await documents.register({ id: "native", label: "Native", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "prefilled-directory", confirmInitialMerge: true });
    const listed = await documents.providerList(encodeDocumentId("native", ""));
    assert.deepEqual(listed.map(entry => entry.id), [encodeDocumentId("native", "existing.txt")],
      "The confirmed merge adopts the existing file");
    const read = await documents.open(encodeDocumentId("native", "existing.txt"), "r");
    assert.equal(new TextDecoder().decode(await documents.read(read, 0, 7)), "prefill");
    await documents.release(read);
    assert.ok(roots.get("prefilled-directory")!.files.has("existing.txt"));
  } finally { await documents.close(); }
});

test("confirming native bulk loss is one-shot, not a standing bypass", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "native-bulk-loss-fixture", deviceCounterId: "14", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "native", label: "Native", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "native-directory" });
    const rootId = encodeDocumentId("native", "");
    const names = Array.from({ length: 20 }, (_, index) => `f${String(index).padStart(2, "0")}.txt`);
    for (const name of names) {
      const id = (await documents.create(rootId, name, false)).id;
      const handle = await documents.open(id, "w");
      await documents.write(handle, 0, new TextEncoder().encode(name));
      await documents.flush(handle);
      await documents.release(handle);
    }
    const content = roots.get("native-directory")!;
    for (const name of names.slice(0, 10)) content.files.delete(name);
    await assert.rejects(documents.create(rootId, "probe", true), /confirm this deletion/,
      "A ten-of-twenty loss must be refused");
    await documents.confirmNativeBulkLoss("native");
    assert.equal((await documents.providerList(rootId)).length, 10,
      "The confirmed loss keeps exactly the surviving files; the refused create never happened");

    for (const name of names.slice(10, 18)) content.files.delete(name);
    await assert.rejects(documents.create(rootId, "probe2", true), /confirm this deletion/,
      "A later loss needs a new confirmation instead of a standing bypass");
    assert.equal((await documents.providerList(rootId)).length, 10,
      "The second refusal must not have rewritten the index either");
  } finally { await documents.close(); }
});


test("moving a folder to a local directory keeps identity, content and history", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "native-migration-fixture", deviceCounterId: "15", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const folderId = (await documents.create(rootId, "journal", true)).id;
    const fileId = (await documents.create(folderId, "entry.txt", false)).id;
    const bytes = new TextEncoder().encode("migrated entry");
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, bytes);
    await documents.flush(handle);
    await documents.release(handle);
    const listingBefore = (await documents.providerList(rootId)).map(entry => entry.id);
    const privateStoreId = (await documents.status()).folders.find(folder => folder.id === "notes")!.storageId;
    assert.equal((await documents.stat(rootId)).nativeRootId, undefined,
      "Encrypted folders have no real directory to open");

    await documents.migrateFolderBackend("notes", { storageBackend: "native", nativeRootId: "notes-directory" });

    const folder = (await documents.status()).folders.find(value => value.id === "notes")!;
    assert.equal(folder.storageBackend, "native");
    assert.equal(folder.nativeRootId, "notes-directory");
    assert.equal(folder.storageId, privateStoreId, "The private store identity and its history stay in place");
    assert.deepEqual((await documents.providerList(rootId)).map(entry => entry.id), listingBefore,
      "Document IDs and paths are unchanged by the backend switch");
    const content = roots.get("notes-directory")!;
    assert.ok(content.files.has("journal/entry.txt"), "Content now lives as a real file in the directory");
    const privateStore = roots.get(privateStoreId)!;
    assert.ok(!privateStore.files.has("journal/entry.txt"),
      "No encrypted duplicate of the content is left behind");
    assert.ok(privateStore.files.has(".syncpeer-replica-index"), "Causal history stays in the private store");
    const reopened = await documents.open(fileId, "r");
    assert.equal(new TextDecoder().decode(await documents.read(reopened, 0, bytes.length)), "migrated entry");
    await documents.release(reopened);
  } finally { await documents.close(); }
});

test("moving a local-directory folder back to encrypted storage keeps identity and history", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "virtual-migration-fixture", deviceCounterId: "16", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "notes-directory" });
    const rootId = encodeDocumentId("notes", "");
    const fileId = (await documents.create(rootId, "entry.txt", false)).id;
    const bytes = new TextEncoder().encode("round trip");
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, bytes);
    await documents.flush(handle);
    await documents.release(handle);

    await documents.migrateFolderBackend("notes", { storageBackend: "virtual" });

    const folder = (await documents.status()).folders.find(value => value.id === "notes")!;
    assert.equal(folder.storageBackend, undefined, "The folder is back on the encrypted backend");
    assert.equal(folder.nativeRootId, undefined);
    assert.deepEqual((await documents.providerList(rootId)).map(entry => entry.id),
      [encodeDocumentId("notes", "entry.txt")]);
    assert.ok(roots.get("notes-directory")!.files.has("entry.txt"),
      "The original directory is kept until explicit cleanup");
    const privateStore = roots.get(folder.storageId)!;
    assert.ok(!privateStore.files.has("entry.txt"),
      "Encrypted content is stored under an encrypted name, not the plaintext path");
    const reopened = await documents.open(fileId, "r");
    assert.equal(new TextDecoder().decode(await documents.read(reopened, 0, bytes.length)), "round trip");
    await documents.release(reopened);
  } finally { await documents.close(); }
});

test("DocumentsProvider roots separate locally available files from remote-only entries", async () => {
  const { openStorage } = memoryDocumentStorage();
  const remoteCalls: Array<{ folderId: string; path: string }> = [];
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "provider-roots-fixture", deviceCounterId: "17", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
    remoteDirectory: async (folderId, path) => {
      remoteCalls.push({ folderId, path });
      return folderId === "remote"
        ? [{ name: "shared.txt", type: "file" as const, size: 12, modifiedMs: 5000 }] : [];
    },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    await documents.register({ id: "remote", label: "Remote", browseOnly: true });
    await documents.setVisibleFolders(["notes", "remote"]);

    assert.deepEqual(documents.providerRoots().map(root => [root.rootId, root.documentId]),
      [["syncpeer-local", "syncpeer-local-root"], ["syncpeer", "syncpeer-root"]]);
    const allRoots = await documents.providerList("syncpeer-root");
    assert.deepEqual(allRoots.map(entry => entry.id).sort(), ["notes/", "remote/"]);
    assert.equal(allRoots.find(entry => entry.id === "notes/")?.available, true);
    assert.equal(allRoots.find(entry => entry.id === "remote/")?.available, false,
      "A folder without local content is not offered as local");
    assert.deepEqual((await documents.providerList("syncpeer-local-root")).map(entry => entry.id),
      ["local/notes/"], "The Local root only lists folders with local content");

    const remoteList = await documents.providerList("remote/");
    assert.deepEqual(remoteList.map(entry => [entry.id, entry.available]), [["remote/shared.txt", false]]);
    assert.deepEqual(remoteCalls, [{ folderId: "remote", path: "" }],
      "Remote listing asks for metadata only and never for content");
    assert.deepEqual(await documents.providerStat("remote/shared.txt"),
      { id: "remote/shared.txt", name: "shared.txt", size: 12, directory: false, modifiedMs: 5000, available: false });

    await assert.rejects(documents.providerStat("local/remote/shared.txt"),
      /not available on this device/);
    await assert.rejects(documents.providerOpen("local/remote/shared.txt", "r"),
      /not available on this device/);

    assert.equal(documents.providerIsChild("syncpeer-root", "local/notes/"), false,
      "A Local-scoped id is never a child of the All root");
    assert.equal(documents.providerIsChild("syncpeer-local-root", "local/notes/"), true);
    assert.equal(documents.providerIsChild("local/notes/", "notes/"), false);
    assert.equal(documents.providerIsChild("notes/", "local/notes/entry.txt"), false);
    assert.equal(documents.providerIsChild("local/notes/", "local/remote/shared.txt"), false,
      "Subtrees stay inside their scope and folder");
    assert.equal(documents.providerIsChild("local/notes/", "local/notes/entry.txt"), true);
  } finally { await documents.close(); }
});

test("All files lists remote-only entries inside an attached local folder", async () => {
  const { openStorage } = memoryDocumentStorage();
  const encoder = new TextEncoder();
  let online = true;
  const remote = {
    entries: [
      { name: "local.txt", type: "file" as const, size: 5, modifiedMs: 1_000 },
      { name: "remote.txt", type: "file" as const, size: 6, modifiedMs: 2_000 },
      { name: "nested", type: "directory" as const, size: 0, modifiedMs: 3_000 },
    ],
    content: encoder.encode("remote"),
  };
  const documents = createDocumentFilesystem({
    profileId: "provider-all-files-fixture", deviceCounterId: "24", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: (() => { let remembered: string | null = null; return {
      isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async (value: string) => { remembered = value; }, remove: async () => { remembered = null; } }; })(),
    remoteDirectory: async (folderId, path) => {
      assert.equal(folderId, "mixed");
      if (!online) throw new Error("Peer session is unavailable.");
      if (path === "nested") {
        return [{ name: "inside.txt", type: "file" as const, size: 6, modifiedMs: 4_000 }];
      }
      assert.equal(path, "");
      return remote.entries;
    },
    fetchRemoteFile: async () => remote.content.slice(),
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "mixed", label: "Mixed", password: "synthetic-native-password" });
    await documents.attachDownloads("mixed");
    const download = await documents.beginDownload("mixed", "local.txt", 5, 1_000);
    await documents.write(download, 0, encoder.encode("local"));
    await documents.finishDownload(download);

    const all = await documents.providerList("mixed/");
    assert.deepEqual(all.map(entry => [entry.name, entry.directory, entry.available]), [
      ["local.txt", false, true],
      ["nested", true, false],
      ["remote.txt", false, false],
    ], "All files merges remote-only entries into an attached folder without duplicating local ones");
    assert.equal((await documents.providerStat("mixed/remote.txt")).available, false);
    assert.deepEqual((await documents.providerList("mixed/nested")).map(entry => [entry.name, entry.available]),
      [["inside.txt", false]], "A remote-only directory lists its remote children");
    const handle = await documents.providerOpen("mixed/remote.txt", "r");
    try { assert.equal(new TextDecoder().decode(await documents.read(handle, 0, 6)), "remote"); }
    finally { await documents.release(handle); }

    const local = await documents.providerList("local/mixed/");
    assert.deepEqual(local.map(entry => entry.name), ["local.txt"],
      "The Local root keeps its local-only filter");
    await assert.rejects(documents.providerStat("local/mixed/remote.txt"),
      /not available on this device/);
    await assert.rejects(documents.providerOpen("local/mixed/remote.txt", "r"),
      /not available on this device/);

    online = false;
    assert.deepEqual((await documents.providerList("mixed/")).map(entry => entry.name),
      ["local.txt"], "An offline peer falls back to the local index");
  } finally { await documents.close(); }
});

test("DocumentsProvider roots hide empty registrations until a session offers them", async () => {
  const { openStorage } = memoryDocumentStorage();
  const encoder = new TextEncoder();
  const documents = createDocumentFilesystem({
    profileId: "provider-visible-folders-fixture", deviceCounterId: "25", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: (() => { let remembered: string | null = null; return {
      isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async (value: string) => { remembered = value; }, remove: async () => { remembered = null; } }; })(),
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    for (const folder of [
      { id: "kept", label: "Kept", password: "synthetic-native-password" },
      { id: "stale", label: "Stale", password: "synthetic-native-password" },
      { id: "owned", label: "Owned", password: "synthetic-native-password", createdLocally: true },
    ]) {
      await documents.register(folder);
      await documents.attachDownloads(folder.id);
    }
    const download = await documents.beginDownload("kept", "file.txt", 4, 1_000);
    await documents.write(download, 0, encoder.encode("data"));
    await documents.finishDownload(download);

    const ids = async () => (await documents.providerList("syncpeer-root")).map(entry => entry.id).sort();
    assert.deepEqual(await ids(), ["kept/", "owned/"],
      "An empty registration that no peer offers is hidden; local bytes and locally created roots remain");
    await dispatchDocumentCommandWithSessionConfiguration(documents,
      { operation: "setVisibleFolders", ids: ["stale"] }, () => {});
    assert.deepEqual(await ids(), ["kept/", "owned/", "stale/"],
      "A folder in the authorized session becomes visible again");
    await documents.setVisibleFolders([]);
    assert.deepEqual(await ids(), ["kept/", "owned/"],
      "A withdrawn or unauthorized folder is hidden without deleting its registration");
  } finally { await documents.close(); }
});

test("directory snapshots are advisory for folders without local storage", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "snapshot-advisory-fixture", deviceCounterId: "18", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const snapshot = { entries: [], versionKey: "", loadedAtMs: 1 };
  try {
    await documents.initialize();
    await documents.createVault("synthetic-master-password", false);
    await documents.register({ id: "remote", label: "Remote", browseOnly: true });
    // A released or browse-only folder has no private store to snapshot into; the
    // listing that produced these entries must still succeed.
    await documents.saveDirectorySnapshot("remote", "device-1", "", snapshot);
    await assert.rejects(documents.saveDirectorySnapshot("missing", "device-1", "", snapshot),
      /Document folder is unavailable/);
    await documents.lock();
    await assert.rejects(documents.saveDirectorySnapshot("remote", "device-1", "", snapshot),
      /Document vault is locked/);
  } finally { await documents.close(); }
});

test("directory ids tolerate a trailing slash from document clients", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "trailing-slash-fixture", deviceCounterId: "19", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const directoryId = (await documents.create(rootId, "journal", true)).id;
    assert.deepEqual(await documents.list(`${directoryId}/`), []);
    assert.equal((await documents.stat(`${directoryId}/`)).directory, true);
    assert.deepEqual((await documents.providerList(`local/${directoryId}/`)).map(entry => entry.id), []);
  } finally { await documents.close(); }
});

test("same KeePass file name in two folders keeps distinct stable document URIs", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const open = async () => {
    const documents = createDocumentFilesystem({
      profileId: "keepass-uri-fixture", deviceCounterId: "20", openStorage,
      profile: await openStorage("profile"), randomBytes,
      rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
        save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
    });
    await documents.initialize();
    return documents;
  };
  const documents = await open();
  let second;
  try {
    await documents.createLocalVault();
    for (const folderId of ["vaults-private", "vaults-work"]) {
      await documents.register({ id: folderId, label: folderId, password: "synthetic-native-password" });
      const rootId = encodeDocumentId(folderId, "");
      const id = (await documents.create(rootId, "keepass2db.kdbx", false)).id;
      // The id is the persisted identity; no display abbreviation may change it.
      assert.equal(id, `${folderId}/keepass2db.kdbx`);
      assert.equal((await documents.providerStat(id)).id, id);
    }
    const first = await documents.providerStat("vaults-private/keepass2db.kdbx");
    const other = await documents.providerStat("vaults-work/keepass2db.kdbx");
    assert.notEqual(first.id, other.id, "Identical file names in different folders never share a URI");
    // Restart: a new filesystem instance must resolve the same persisted ids.
    const restarted = await open();
    second = restarted;
    assert.equal((await restarted.providerStat("vaults-private/keepass2db.kdbx")).id,
      "vaults-private/keepass2db.kdbx");
    // DocumentsUI keys a persisted grant on the document URI; the full id must
    // survive a URI round trip, not just its last path segment.
    const uri = `content://dev.syncpeer.app.documents/document/${encodeURIComponent(first.id)}`;
    assert.equal(decodeURIComponent(uri.split("/document/")[1]), "vaults-private/keepass2db.kdbx");
    assert.equal("vaults-private/keepass2db.kdbx".split("/").at(-1), "keepass2db.kdbx",
      "A last-path-segment display shows only the file name; the persisted URI keeps the folder");
  } finally {
    await second?.close();
    await documents.close();
  }
});

test("a remote-only file opens through the bounded preview cache without a local copy", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let fetches = 0;
  const encoder = new TextEncoder();
  const remote = {
    entries: [{ name: "report.txt", type: "file" as const, size: 11, modifiedMs: 5_000 }],
    content: encoder.encode("preview me!"),
  };
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "provider-preview-fixture", deviceCounterId: "22", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
    remoteDirectory: async () => remote.entries,
    fetchRemoteFile: async (_folderId, _path, maxBytes) => {
      fetches += 1;
      assert.equal(maxBytes, 8 * 1024 * 1024);
      return remote.content.slice();
    },
  });
  const readAll = async (handle: number, size: number) =>
    new TextDecoder().decode(await documents.read(handle, 0, size));
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "remote", label: "Remote", browseOnly: true });
    const settingsBefore = await documents.profileSettings();
    const folder = (await documents.status()).folders.find(value => value.id === "remote")!;

    const first = await documents.providerOpen("remote/report.txt", "r");
    assert.equal(await readAll(first, 11), "preview me!");
    await documents.release(first);
    assert.equal(fetches, 1, "the preview is fetched once");
    assert.deepEqual((await documents.profileSettings()).folders, settingsBefore.folders,
      "previewing never creates a favorite");
    assert.ok(!roots.get(folder.storageId)!.files.has("report.txt"),
      "the preview is an encrypted record, not a plaintext cache file");

    const second = await documents.providerOpen("remote/report.txt", "r");
    assert.equal(await readAll(second, 11), "preview me!");
    await documents.release(second);
    assert.equal(fetches, 1, "a matching cached preview is reused");

    remote.content = encoder.encode("changed view");
    remote.entries[0] = { ...remote.entries[0], size: remote.content.length, modifiedMs: 6_000 };
    const third = await documents.providerOpen("remote/report.txt", "r");
    assert.equal(await readAll(third, 12), "changed view");
    await documents.release(third);
    assert.equal(fetches, 2, "changed remote metadata refetches instead of serving stale bytes");

    await assert.rejects(documents.providerOpen("local/remote/report.txt", "r"),
      /not available on this device/);
    await assert.rejects(documents.providerOpen("remote/report.txt", "w"),
      /before editing it here/);
  } finally { await documents.close(); }
});

test("the provider preview cache stays bounded", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  const encoder = new TextEncoder();
  const remote = { names: Array.from({ length: 33 }, (_, index) => `f${index}.txt`), content: encoder.encode("x") };
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "provider-preview-bound-fixture", deviceCounterId: "23", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
    remoteDirectory: async () => remote.names.map(name => ({ name, type: "file" as const, size: 1, modifiedMs: 1_000 })),
    fetchRemoteFile: async () => remote.content.slice(),
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "remote", label: "Remote", browseOnly: true });
    const folder = (await documents.status()).folders.find(value => value.id === "remote")!;
    for (const name of remote.names) {
      const handle = await documents.providerOpen(`remote/${name}`, "r");
      await documents.release(handle);
    }
    const blobs = [...roots.get(folder.storageId)!.files.keys()]
      .filter(name => name.startsWith(".syncpeer-provider-preview-"));
    assert.equal(blobs.length, 32, "only the newest 32 previews are kept");
  } finally { await documents.close(); }
});

test("missing-file preview shows the count before any deletion is recorded", async () => {
  const { openStorage, roots } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "native-preview-fixture", deviceCounterId: "24", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "native", label: "Native", password: "synthetic-native-password",
      storageBackend: "native", nativeRootId: "native-directory" });
    const rootId = encodeDocumentId("native", "");
    const names = Array.from({ length: 9 }, (_, index) => `f${index}.txt`);
    for (const name of names) {
      const id = (await documents.create(rootId, name, false)).id;
      const handle = await documents.open(id, "w");
      await documents.write(handle, 0, new TextEncoder().encode(name));
      await documents.flush(handle);
      await documents.release(handle);
    }
    const content = roots.get("native-directory")!;
    for (const name of names.slice(0, 8)) content.files.delete(name);

    assert.deepEqual(await documents.nativeBulkLossPreview("native"),
      { blocked: true, missing: 8, known: 9 });
    assert.equal((await documents.providerList(rootId)).length, 9,
      "previewing never changes what the index reports");
    await documents.confirmNativeBulkLoss("native");
    assert.deepEqual(await documents.nativeBulkLossPreview("native"),
      { blocked: false, missing: 0, known: 1 });
  } finally { await documents.close(); }
});

test("a locked vault reports precise errors for listing and snapshots", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "locked-runtime-fixture", deviceCounterId: "28", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const snapshot = { entries: [], versionKey: "", loadedAtMs: 1 };
  try {
    await documents.initialize();
    await documents.createVault("synthetic-master-password", false);
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const fileId = (await documents.create(rootId, "entry.txt", false)).id;
    await documents.lock();
    assert.equal((await documents.status()).vault.phase, "locked");
    // A provider listing and a snapshot save while locked must be precise
    // failures, never a generic runtime/IllegalStateException.
    await assert.rejects(documents.providerList("syncpeer-root"), /Document vault is locked/);
    await assert.rejects(documents.providerList(rootId), /Document vault is locked/);
    await assert.rejects(documents.providerStat(fileId), /Document vault is locked/);
    await assert.rejects(documents.saveDirectorySnapshot("notes", "device-1", "", snapshot),
      /Document vault is locked/);
    await documents.unlock("synthetic-master-password");
    assert.ok((await documents.providerList(rootId)).some(entry => entry.id === fileId));
    await documents.saveDirectorySnapshot("notes", "device-1", "", snapshot);
  } finally { await documents.close(); }
});

test("concurrent enumeration and snapshot saves do not lose writes", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "concurrent-snapshot-fixture", deviceCounterId: "29", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      const id = (await documents.create(rootId, name, false)).id;
      const handle = await documents.open(id, "w");
      await documents.write(handle, 0, new TextEncoder().encode(name));
      await documents.flush(handle);
      await documents.release(handle);
    }
    // Enumerations and snapshot saves race the same private store; every save
    // must be serialized and every listing must stay consistent.
    const listings = Array.from({ length: 8 }, () => documents.providerList(rootId));
    const snapshots = Array.from({ length: 8 }, (_, index) =>
      documents.saveDirectorySnapshot("notes", `device-${index}`, "", {
        entries: [], versionKey: "", loadedAtMs: index }));
    const results = await Promise.all([...listings, ...snapshots]);
    const listed = results.slice(0, listings.length) as Array<Array<{ id: string }>>;
    assert.ok(listed.every(entries => entries.length === 3), "every concurrent listing is complete");
    assert.ok((await documents.providerList(rootId)).length === 3);
  } finally { await documents.close(); }
});

test("browsing stays consistent while a large download is in progress", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "concurrent-download-browse-fixture", deviceCounterId: "30", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  const bytes = new Uint8Array(1024 * 1024).map((_, index) => index % 251);
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const handle = await documents.beginDownload("notes", "large.bin", bytes.length, 1000, null,
      { encrypted: false });
    const chunk = 131072;
    const writes: Array<Promise<unknown>> = [];
    let browsed = 0;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      writes.push(documents.writeBatch(handle, [{ offset, bytes: bytes.slice(offset, offset + chunk) }]));
      if (offset === 3 * chunk) {
        // Browsing runs against the published index, never the open draft.
        for (let run = 0; run < 5; run++) {
          const listed = await documents.providerList(rootId);
          assert.ok(!listed.some(entry => entry.name === "large.bin"),
            "an in-progress download is not published as a finished file");
          browsed += 1;
        }
      }
    }
    await Promise.all(writes);
    await documents.finishDownload(handle);
    const listed = await documents.providerList(rootId);
    assert.ok(listed.some(entry => entry.name === "large.bin"));
    const read = await documents.open(encodeDocumentId("notes", "large.bin"), "r");
    assert.equal(await documents.size(read), bytes.length);
    await documents.release(read);
    assert.equal(browsed, 5);
  } finally { await documents.close(); }
});

test("Local-scoped stat and open work for files that are available locally", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "local-scope-stat-fixture", deviceCounterId: "31", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async value => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "notes", label: "Notes", password: "synthetic-native-password" });
    const rootId = encodeDocumentId("notes", "");
    const fileId = (await documents.create(rootId, "entry.txt", false)).id;
    const handle = await documents.open(fileId, "w");
    await documents.write(handle, 0, new TextEncoder().encode("local bytes"));
    await documents.flush(handle);
    await documents.release(handle);
    // A Local-scoped client (KeePass preloads its database this way) must be able
    // to stat and open a file that is present, not only list it.
    const scoped = `local/${fileId}`;
    assert.equal((await documents.providerStat(scoped)).available, true);
    const read = await documents.providerOpen(scoped, "r");
    assert.equal(new TextDecoder().decode(await documents.read(read, 0, 11)), "local bytes");
    await documents.release(read);
    assert.equal((await documents.providerStat(fileId)).available, true);
  } finally { await documents.close(); }
});

test("a case collision found on first folder use is retained in status without aborting later use", async () => {
  const { openStorage } = memoryDocumentStorage();
  let remembered: string | null = null;
  const options = async () => ({
    profileId: "case-open-fixture", deviceCounterId: "77", openStorage,
    profile: await openStorage("profile"), randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async (value: string) => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  let documents = createDocumentFilesystem(await options());
  try {
    await documents.initialize();
    await documents.createLocalVault();
    await documents.register({ id: "case", label: "Case", password: "case-password",
      storageBackend: "native", nativeRootId: "case-native" });
    await documents.close();
    const content = await openStorage("case-native");
    for (const [path, text] of [["Photos/a.txt", "a"], ["photos/b.txt", "b"]] as const) {
      const bytes = new TextEncoder().encode(text);
      const sink = await content.createSink(path, bytes.length);
      await sink.write(0, bytes);
      await sink.commit();
    }
    documents = createDocumentFilesystem(await options());
    await documents.initialize();
    assert.deepEqual(await documents.list(encodeDocumentId("case", "")), [],
      "The collision is discovered lazily and does not abort the folder listing");
    const folder = (await documents.status()).folders.find(value => value.id === "case")!;
    assert.ok(folder.caseCollision?.length, "the open-time collision is retained in folder status");
    assert.match(folder.error ?? "", /case-insensitive/i);
    assert.doesNotMatch(folder.error ?? "", /Photos|photos/,
      "the status error stays path-free; paths live in caseCollision");
  } finally { await documents.close(); }
});

test("reports a long document queue wait with the operation that held it", () => {
  assert.equal(queueWaitDiagnostic({ operation: "setVisibleFolders", holder: "favoriteSync",
    waitMs: 4_999, lastReportedAtMs: 0, nowMs: 10_000 }), null);
  assert.deepEqual(queueWaitDiagnostic({ operation: "setVisibleFolders", holder: "favoriteSync",
    waitMs: 130_433, lastReportedAtMs: 0, nowMs: 200_000 }),
  { operation: "setVisibleFolders", holder: "favoriteSync", waitMs: 130_433 });
  assert.deepEqual(queueWaitDiagnostic({ operation: "saveUiState", holder: undefined,
    waitMs: 6_000, lastReportedAtMs: 0, nowMs: 60_000 }),
  { operation: "saveUiState", holder: "none", waitMs: 6_000 },
  "An idle queue means the isolate was busy outside document work");
  assert.equal(queueWaitDiagnostic({ operation: "saveUiState", holder: "favoriteSync",
    waitMs: 6_000, lastReportedAtMs: 50_000, nowMs: 60_000 }), null);
});

test("setVisibleFolders does not wait behind a blocked document write", { timeout: 10_000 }, async () => {
  const { openStorage } = memoryDocumentStorage();
  const profile = await openStorage("profile");
  let remembered: string | null = null;
  const documents = createDocumentFilesystem({
    profileId: "visible-folders-queue-fixture", deviceCounterId: "79", openStorage, profile, randomBytes,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => remembered,
      save: async (value: string) => { remembered = value; }, remove: async () => { remembered = null; } },
  });
  await documents.initialize();
  await documents.createLocalVault();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const original = profile.createSink;
  profile.createSink = async (path: string, size: number) => {
    const sink = await original(path, size);
    return { ...sink, commit: async () => {
      if (path === ".syncpeer-vault-record") { entered(); await gate; }
      await sink.commit();
    } };
  };
  try {
    const slow = documents.saveUiState({ visible: ["stale"] });
    await enteredPromise;
    const startedAt = performance.now();
    const outcome = await Promise.race([
      documents.setVisibleFolders(["kept"]).then(() => "resolved"),
      new Promise<string>(resolve => setTimeout(() => resolve("blocked"), 1_000)),
    ]);
    const elapsed = performance.now() - startedAt;
    assert.equal(outcome, "resolved",
      `setVisibleFolders waited ${elapsed.toFixed(0)}ms behind the document queue`);
    assert.ok(elapsed < 500, `setVisibleFolders took ${elapsed.toFixed(0)}ms`);
    release();
    await slow;
  } finally {
    release();
    await documents.close();
  }
});

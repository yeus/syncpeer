import { sha256 } from "@noble/hashes/sha2.js";
import { validateBlockPlan, type RangeDigest } from "../transfer/blockReuse.js";
import { deriveUntrustedFolderCrypto, encryptUntrustedFilename } from "../core/model/untrusted.js";
import type { PasswordKdf } from "../core/model/passwordKdf.js";
import { createCredentialVault, type RememberedUnlockSecretStore } from "./credentialVault.js";
import { createCredentialVaultStorage, createPersonalSpaceBootstrapStorage } from "./credentialVaultStorage.js";
import { createFolderRegistry, type FolderRegistration } from "./folderRegistry.js";
import { createFolderRegistryStorage } from "./folderRegistryStorage.js";
import { createEncryptedReplicaStorage } from "./encryptedReplicaStorage.js";
import { createDirectoryReplicaStorage } from "./directoryReplicaStorage.js";
import { createEncryptedReplicaIndexStorage } from "./encryptedReplicaPersistence.js";
import { createEncryptedMigrationDestination } from "./encryptedMigrationDestination.js";
import { planFolderMigration, runFolderMigration, type FolderStorageBinding } from "./folderMigration.js";
import { assertPeerListing, planFolderConversion } from "./folderConversion.js";
import { CaseCollisionError } from "./pathCaseCollisions.js";
import { createFolderReplica } from "./replicaStorage.js";
import { createReplicaController } from "./replicaControl.js";
import { createReplicaFileSource } from "./replicaFileSource.js";
import type { LocalFolderReplica } from "./replicaIndex.js";
import { removeAbandonedEncryptedScratch } from "./encryptedScratch.js";
import { openDocumentDraft, openDocumentDownloadDraft, recoverDocumentDrafts } from "./documentDraft.js";
import { loadEncryptedDiskMetadata, readEncryptedDiskRange } from "./encryptedFilesystem.js";
import type { createNativeFilesystem } from "./nativeFilesystem.js";
import { assertReplicaPath, isInternalReplicaPath } from "./replicaPaths.js";
import { encodeDocumentId, decodeDocumentId } from "./documentId.js";
import { versionVectorKey } from "../core/protocol/versionVector.js";
import type { CachedFileRecord } from "../ui/browserClient.js";
import { cachedFileKey, sameDeviceId } from "../ui/helpers.js";
import { deleteDocumentBaseline, loadDocumentBaseline, saveDocumentBaseline } from "./documentBaseline.js";
import { clearFavoriteRenames, loadFavoriteSyncState, recordFavoriteRename,
  removeFavoriteSyncEntry, saveFavoriteSyncEntries, saveFavoriteSyncSummary,
  type FavoriteSyncEntry, type FavoriteSyncSummary } from "./documentFavoriteState.js";
import { classifyFavoritePath, folderSyncSelection } from "../ui/favoriteSelection.js";
import { defaultFolderSettings, type SyncpeerProfileSettings } from "./profileSettings.js";
import { cacheQuotaBytes, planCacheEvictions } from "./profileSettings.js";
import { planVersionRemovals } from "./folderSync.js";
import { clearMigrationRecord, loadCacheAccess, loadDirectorySnapshot, loadMigrationRecord, loadPeerListing,
  loadStaleDownloads, saveCacheAccess, saveDirectorySnapshot, saveMigrationRecord, savePeerListing, saveStaleDownloads,
  type StoredDirectorySnapshot } from "./documentPrivateRecords.js";
import { createPersonalSpaceSettingsJournal } from "./personalSpaceSettingsJournal.js";
import { materializePersonalSpaceSettings } from "./personalSpaceSettings.js";
import { resolvePersonalSpaceChanges } from "./personalSpaceChanges.js";
import { createSpaceMembershipJournal } from "./spaceMembershipJournal.js";
import type { PersonalSpaceChange } from "./personalSpaceChanges.js";
import { resolveFolderShareDevices, settingsFolderDevices,
  type OwnedDeviceIdentity, type OwnedSpaceDevice } from "./personalSpaceSharing.js";
import { authorizeReplicaRelease, defaultFolderRetentionPolicy, folderManifestDigestFromBep,
  verifyLocalReplicaManifest, verifyRemoteReplicaManifest, type FolderRetentionPolicy,
  type LocalReleaseRecord } from "./folderRetention.js";
import { folderRetentionPolicyFromSettings } from "./personalSpaceSettings.js";
import { purgePrivateReplicaContents } from "./replicaPurge.js";
import { PREVIEW_MAX_BYTES, readProviderPreview, writeProviderPreview } from "./providerPreview.js";
import { defaultBulkLossPolicy, planBulkLoss } from "./replicaBulkLoss.js";
import type { SyncpeerSessionHandle } from "../client.js";

type NativeFs = Awaited<ReturnType<typeof createNativeFilesystem>>;
type Vault = ReturnType<typeof createCredentialVault>;
type FolderRegistry = ReturnType<typeof createFolderRegistry>;
type ReplicaFileSource = Awaited<ReturnType<typeof createReplicaFileSource>>;
type DocumentDraft = Awaited<ReturnType<typeof openDocumentDraft>>;

interface DocumentFilesystemOptions {
  profileId: string;
  deviceCounterId: string;
  profile: NativeFs;
  openStorage: (id: string, mode?: "readOnly") => Promise<NativeFs>;
  rememberedSecret: RememberedUnlockSecretStore;
  randomBytes: (size: number) => Uint8Array | Promise<Uint8Array>;
  availableBytes: () => Promise<number>;
  /** Defaults to the in-process scrypt derivation; platforms may inject a worker. */
  kdf?: PasswordKdf;
  onDiagnostic?: (event: string, details?: Record<string, unknown>) => void;
  /** Diagnostic stage names only; never include private document metadata. */
  onInitializeStage?: (stage: "profile-replica" | "vault-load" | "folders-open" | "initial-status") => void;
  onSessionConfigurationChange?: () => void;
  /** Notify external document consumers after an atomic background publication. */
  onDocumentChange?: () => void | Promise<void>;
  /**
   * Metadata-only remote directory listing for folders without a local replica.
   * Implementations must never download content while listing.
   */
  remoteDirectory?: (folderId: string, path: string) =>
    Promise<Array<{ name: string; type: "file" | "directory"; size: number; modifiedMs: number }>>;
  /**
   * Fetch a remote-only file for a provider preview without attaching the
   * folder. Implementations must refuse files larger than `maxBytes`.
   */
  fetchRemoteFile?: (folderId: string, path: string, maxBytes: number) => Promise<Uint8Array>;
}

interface DocumentHandle {
  documentId: string;
  reader?: ReplicaFileSource;
  writer?: DocumentDraft;
  dirty: boolean;
  append?: boolean;
  download?: { size: number; modifiedMs: number; remoteFingerprint?: string;
    ranges: Array<{ offset: number; end: number }> };
}

interface DownloadMetadata {
  encrypted: boolean;
  sourceDeviceId?: string;
  contentId?: string;
  blocks?: readonly RangeDigest[];
}
interface CacheCandidate {
  key: string;
  sizeBytes: number;
  lastAccessedMs: number;
  protected: boolean;
  folder: FolderRegistration;
  path: string;
}

interface DocumentRuntime {
  readonly options: DocumentFilesystemOptions;
  configs: ReturnType<typeof createFolderRegistryStorage>;
  readonly storage: Map<string, NativeFs>;
  /** Plaintext content stores for native-backed folders; the private store owns their metadata. */
  readonly content: Map<string, NativeFs>;
  /** Backend case capability reported by native content stores. */
  readonly caseSensitivity: Map<string, { caseSensitivity: "sensitive" | "insensitive"; assumed: boolean }>;
  readonly folderKeys: Map<string, Uint8Array>;
  readonly handles: Map<number, DocumentHandle>;
  readonly stalePreviewGrants: Map<string, number>;
  /** Folders currently offered by the authorized peer; in-memory provider visibility. */
  visibleFolderIds: Set<string>;
  readonly recoveryIssues: Map<string, string[]>;
  /** One-shot confirmations for a native folder scan that would withdraw many files. */
  readonly bulkLossConfirmations: Set<string>;
  /** One-shot confirmations to adopt existing plaintext files as local versions. */
  readonly initialMergeConfirmations: Set<string>;
  settingsFolder?: { id: string; replica: LocalFolderReplica; close: () => Promise<void> };
  settingsRevision: number;
  refreshedSettingsRevision: number;
  pendingReceivedSettingsRevision: number;
  sharedSessionConfigurationKey?: string;
  settingsRefreshQueued: boolean;
  vault: Vault;
  registry: FolderRegistry | undefined;
  nextHandle: number;
  closed: boolean;
  syncMutationRevision: number;
  queue: Promise<void>;
  activeQueueOperation?: string;
  /** Throttle for queue-wait diagnostics; advisory and in-memory only. */
  lastQueueWaitDiagnosticAtMs: number;
  readonly concurrentReads: Set<Promise<unknown>>;
  closeTask: Promise<void> | undefined;
}

const randomStorageId = async (runtime: DocumentRuntime): Promise<string> =>
  [...await runtime.options.randomBytes(16)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

const createVersionId = async (runtime: DocumentRuntime): Promise<string> =>
  `${Date.now()}-${await randomStorageId(runtime)}`;

const versionTime = (path: string): number | null => {
  const match = /^\.stversions\/(\d{13})-[a-f0-9]{32}$/.exec(path);
  return match ? Number(match[1]) : null;
};

export const LOCAL_ROOT_DOCUMENT_ID = "syncpeer-local-root";
export const ALL_ROOT_DOCUMENT_ID = "syncpeer-root";
export const LOCAL_ROOT_ID = "syncpeer-local";
export const ALL_ROOT_ID = "syncpeer";

const toEntry = (
  folder: FolderRegistration,
  path: string,
  size: number,
  directory: boolean,
  modifiedMs = 0,
  available?: boolean,
) => ({
  id: encodeDocumentId(folder.id, path),
  name: path ? path.split("/").at(-1)! : folder.label,
  size,
  directory,
  modifiedMs,
  ...(available === undefined ? {} : { available }),
});

/** Two roots over one metadata index: Local filters, All files lists everything. */
const providerRootsAction = () => ([
  { rootId: LOCAL_ROOT_ID, documentId: LOCAL_ROOT_DOCUMENT_ID, title: "Syncpeer",
    summary: "Files available on this device" },
  { rootId: ALL_ROOT_ID, documentId: ALL_ROOT_DOCUMENT_ID, title: "Syncpeer (all files)",
    summary: "All shared files, including remote-only entries" },
]);

const PROVIDER_LOCAL_SCOPE = "local";

const parseProviderId = (id: string): { scope: "all" | "local"; canonical: string } =>
  id.startsWith(`${PROVIDER_LOCAL_SCOPE}/`)
    ? { scope: "local", canonical: id.slice(PROVIDER_LOCAL_SCOPE.length + 1) }
    : { scope: "all", canonical: id };

const scopedProviderId = (canonical: string, scope: "all" | "local"): string =>
  scope === "local" ? `${PROVIDER_LOCAL_SCOPE}/${canonical}` : canonical;

const isProviderRoot = (id: string): boolean =>
  id === LOCAL_ROOT_DOCUMENT_ID || id === ALL_ROOT_DOCUMENT_ID;

/** The Local root document is the local scope even though its id carries no prefix. */
const providerScopeOf = (id: string): "all" | "local" =>
  id === LOCAL_ROOT_DOCUMENT_ID ? "local" : parseProviderId(id).scope;

/** Only the provider may relate two documents; the shapes are never guessed by a shell. */
const providerIsChildAction = (parent: string, child: string): boolean => {
  if (isProviderRoot(child) || parent === child) return false;
  const parentId = parseProviderId(parent), childId = parseProviderId(child);
  if (providerScopeOf(parent) !== providerScopeOf(child)) return false;
  if (isProviderRoot(parentId.canonical)) return true;
  const parentDoc = decodeDocumentId(parentId.canonical), childDoc = decodeDocumentId(childId.canonical);
  return parentDoc.folderId === childDoc.folderId && childDoc.path !== parentDoc.path &&
    childDoc.path.startsWith(parentDoc.path ? `${parentDoc.path}/` : "");
};

/**
 * Registered folder stores open on first use. Startup only loads their
 * registrations so unlocking a profile does not wait for every folder's KDF,
 * storage initialization and replica scan.
 */
const ensureFolderOpen = async (runtime: DocumentRuntime, folderId: string): Promise<FolderRegistration> => {
  if (runtime.vault.status().phase !== "unlocked" || !runtime.registry) {
    throw new Error("Document vault is locked.");
  }
  const registry = runtime.registry;
  const folder = registry.getState().find(value => value.id === folderId);
  if (!folder) throw new Error("Document folder is unavailable.");
  if (registry.getReplica(folderId) || folder.browseOnly) return folder;
  try { await registry.open(folderId); }
  catch (error) { if (!(error instanceof CaseCollisionError)) throw error; }
  return folder;
};

/**
 * A provider client may address a folder that is registered but not open yet
 * (for example right after unlock or while the peer session is still settling).
 * Open it on demand instead of failing the document.
 */
const ensureProviderFolderOpen = async (runtime: DocumentRuntime, folderId: string) => {
  const folder = runtime.registry?.getState().find(value => value.id === folderId);
  if (!folder || folder.browseOnly) return;
  try { await ensureFolderOpen(runtime, folderId); }
  catch { /* the caller reports the precise failure afterwards */ }
};

/** A registered non-browse-only folder owns a local store even while it is not open. */
const folderHasLocalContent = (folder: FolderRegistration): boolean =>
  folder.storageBackend === "native" || folder.browseOnly !== true;

const assertRanges = (ranges: readonly { offset: number; size: number }[]): void => {
  if (ranges.length > 256 || ranges.some(range => !Number.isSafeInteger(range.offset) || range.offset < 0 ||
    !Number.isSafeInteger(range.size) || range.size < 0 || !Number.isSafeInteger(range.offset + range.size))) {
    throw new Error("Invalid document ranges.");
  }
};

const hashReplicaFile = async (replica: LocalFolderReplica, path: string): Promise<string> => {
  const source = await createReplicaFileSource(replica, path), hash = sha256.create();
  for (let offset = 0; offset < source.size; offset += 131072) {
    const data = await source.readRange(offset, Math.min(131072, source.size - offset));
    try { hash.update(data); } finally { data.fill(0); }
  }
  return [...hash.digest()].map(byte => byte.toString(16).padStart(2, "0")).join("");
};

const removeReplicaPaths = async (
  replica: LocalFolderReplica,
  folderId: string,
  paths: readonly string[],
): Promise<void> => {
  for (const path of [...paths].sort((left, right) => right.length - left.length)) {
    const current = (await replica.scan()).find(value => value.name === path && !value.deleted);
    if (!current) continue;
    await replica.edit!({ method: "delete", folderId, path,
      modifiedMs: Date.now(), expectedVersion: current.version ?? {} });
  }
};

// Unknown operations invalidate conservatively. Only explicitly independent
// reads or UI bookkeeping may leave the reconciliation generation unchanged.
const syncNeutralOperations = new Set(["status", "profileSettings", "connectionPasswords", "ownedDevices",
  "publishedRead", "cacheRegistrations", "cachedFiles", "favoriteSyncState", "syncBaseline",
  "saveFavoriteSyncSummary", "loadDirectorySnapshot", "directorySnapshot", "uiState", "saveUiState",
  "setVisibleFolders"]);

const QUEUE_WAIT_REPORT_MS = 5_000;
const QUEUE_WAIT_REPORT_INTERVAL_MS = 30_000;

/** Decide whether a queued command waited long enough to be worth journaling.
 * A wait is real elapsed time, so `holder` may be absent when the isolate was
 * blocked outside this queue (for example by long session work).
 */
export const queueWaitDiagnostic = (input: {
  operation: string;
  holder: string | undefined;
  waitMs: number;
  lastReportedAtMs: number;
  nowMs: number;
}): { operation: string; holder: string; waitMs: number } | null => {
  if (input.waitMs < QUEUE_WAIT_REPORT_MS ||
    input.nowMs - input.lastReportedAtMs < QUEUE_WAIT_REPORT_INTERVAL_MS) return null;
  return { operation: input.operation, holder: input.holder ?? "none", waitMs: input.waitMs };
};

const runQueued = <T>(runtime: DocumentRuntime, fn: () => Promise<T>, operation = "other"): Promise<T> => {
  const mutates = !syncNeutralOperations.has(operation);
  if (mutates) runtime.syncMutationRevision++;
  const queuedAtMs = Date.now();
  const task = runtime.queue.then(async () => {
    await Promise.allSettled([...runtime.concurrentReads]);
    if (runtime.closed) throw new Error("Documents are closed.");
    const nowMs = Date.now();
    const waited = queueWaitDiagnostic({ operation, holder: runtime.activeQueueOperation,
      waitMs: nowMs - queuedAtMs, lastReportedAtMs: runtime.lastQueueWaitDiagnosticAtMs, nowMs });
    if (waited) {
      runtime.lastQueueWaitDiagnosticAtMs = nowMs;
      try { runtime.options.onDiagnostic?.("document.command.queue_wait", waited); }
      catch { /* Diagnostics must never interrupt document work. */ }
    }
    runtime.activeQueueOperation = operation;
    return fn().finally(() => {
      if (mutates) runtime.syncMutationRevision++;
      runtime.activeQueueOperation = undefined;
    });
  });
  runtime.queue = task.then(() => {}, () => {});
  return task;
};
// Downloads mutate only private drafts until publication. Admit committed-file
// reads while those long operations run, but drain them before any next mutation
// (in particular locking the vault or releasing a folder). Never bypass the
// queue for a writable handle or a partially downloaded file.
const runPublishedRead = <T>(runtime: DocumentRuntime, fn: () => Promise<T>, operation = "publishedRead"): Promise<T> => {
  if (runtime.closed) return Promise.reject(new Error("Documents are closed."));
  if (!["downloadWrite", "downloadCommit", "digestCachedFiles", "beginDownload", "cachedFiles", "directorySnapshot"].includes(runtime.activeQueueOperation ?? "")) {
    return runQueued(runtime, fn, operation);
  }
  if (runtime.concurrentReads.size >= 8) return runQueued(runtime, fn, operation);
  const task = Promise.resolve().then(fn);
  runtime.concurrentReads.add(task);
  void task.then(() => runtime.concurrentReads.delete(task), () => runtime.concurrentReads.delete(task));
  return task;
};


const revokeAccess = async (runtime: DocumentRuntime): Promise<void> => {
  runtime.stalePreviewGrants.clear();
  runtime.bulkLossConfirmations.clear();
  runtime.initialMergeConfirmations.clear();
  runtime.caseSensitivity.clear();
  const pending = [...runtime.handles.values()]; runtime.handles.clear();
  const results = await Promise.allSettled(pending.map(handle => handle.writer?.close()));
  const settingsResult = await Promise.allSettled([runtime.settingsFolder?.close()]);
  runtime.settingsFolder = undefined;
  runtime.pendingReceivedSettingsRevision = -1;
  runtime.sharedSessionConfigurationKey = undefined;
  runtime.refreshedSettingsRevision = -1;
  const registryResult = await Promise.allSettled([runtime.registry?.close()]);
  runtime.registry = undefined;
  // A failed controller/storage close must never retain unlocked folder keys.
  for (const key of runtime.folderKeys.values()) key.fill(0);
  runtime.folderKeys.clear();
  const storageResults = await Promise.allSettled([
    ...[...runtime.storage.values()].map(bytes => bytes.close()),
    ...[...runtime.content.values()].filter(content => ![...runtime.storage.values()].includes(content)).map(content => content.close()),
  ]);
  runtime.storage.clear();
  runtime.content.clear();
  const errors = [...results, ...settingsResult, ...registryResult, ...storageResults]
    .filter(result => result.status === "rejected");
  if (errors.length) throw new Error("Some document handles could not be closed.");
};

const settingsStorageId = (folderId: string) =>
  [...sha256(new TextEncoder().encode(`syncpeer.personal-settings-storage.v1:${folderId}`)).slice(0, 16)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");

const reconcileSpaceDeviceMembership = async (runtime: DocumentRuntime) => {
  let local = await runtime.vault.spaceDeviceMembership();
  if (!local) return null;
  if (!runtime.settingsFolder) throw new Error("Personal-space settings storage is unavailable.");
  const journal = createSpaceMembershipJournal(runtime.settingsFolder.replica, runtime.settingsFolder.id);
  const remote = await journal.load();
  for (let index = 0; index < Math.min(remote.length, local.trust.updates.length); index++) {
    if (remote[index].hash !== local.trust.updates[index].hash) throw new Error("Trusted device list fork detected.");
  }
  if (remote.length > local.trust.updates.length) {
    await runtime.vault.acceptSpaceDeviceMembership({ genesisKey: local.trust.genesisKey,
      knownHead: remote.at(-1)!.hash, updates: remote });
    local = (await runtime.vault.spaceDeviceMembership())!;
  } else if (remote.length < local.trust.updates.length) {
    await journal.appendMissing(local.trust.updates, local.localDeviceId);
  }
  return local;
};

const openPersonalSpaceFolder = async (runtime: DocumentRuntime): Promise<void> => {
  const descriptor = await runtime.vault.personalSpaceFolder();
  if (!descriptor || runtime.settingsFolder?.id === descriptor.id) return;
  await runtime.settingsFolder?.close();
  runtime.settingsFolder = undefined;
  const crypto = await deriveUntrustedFolderCrypto(descriptor.id, descriptor.password, runtime.options.kdf);
  let bytes: NativeFs | undefined;
  try {
    bytes = await runtime.options.openStorage(settingsStorageId(descriptor.id));
    await bytes.initializeReplica();
    await bytes.withLock(() => removeAbandonedEncryptedScratch(bytes!));
    const encrypted = createEncryptedReplicaStorage(bytes, {
      folderKey: crypto.folderKey, randomBytes: runtime.options.randomBytes,
      withLock: bytes.withLock, checkHealth: bytes.checkHealth, archive: async () => {},
    });
    const replica = createReplicaController(createFolderReplica(
      encrypted, runtime.options.deviceCounterId, sha256), {
      onCommittedChange: source => {
        runtime.settingsRevision++;
        if (source === "received") {
          runtime.pendingReceivedSettingsRevision = runtime.settingsRevision;
          queueSharedSettingsRefresh(runtime);
        }
      },
    });
    await replica.scan();
    runtime.settingsFolder = { id: descriptor.id, replica, close: async () => {
      try { await bytes!.close(); } finally { crypto.folderKey.fill(0); }
    } };
    runtime.pendingReceivedSettingsRevision = -1;
    runtime.sharedSessionConfigurationKey = undefined;
    runtime.refreshedSettingsRevision = -1;
    await reconcileSpaceDeviceMembership(runtime);
  } catch (error) {
    runtime.settingsFolder = undefined;
    crypto.folderKey.fill(0);
    await bytes?.close().catch(() => undefined);
    throw error;
  }
};

const openFolderStorage = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  folderKey: Uint8Array,
): Promise<NativeFs> => {
  let bytes: NativeFs;
  try { bytes = await runtime.options.openStorage(folder.storageId); }
  catch (error) { folderKey.fill(0); throw error; }
  try {
    await bytes.initializeReplica();
    await bytes.withLock(() => removeAbandonedEncryptedScratch(bytes));
    return bytes;
  } catch (error) { folderKey.fill(0); await bytes.close(); throw error; }
};

const openNativeContent = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
): Promise<NativeFs> => {
  if (folder.storageBackend !== "native" || !folder.nativeRootId) throw new Error("Native folder root is unavailable.");
  const content = await runtime.options.openStorage(folder.nativeRootId);
  try {
    // Adoption of already-present files is a confirmed, recorded decision; an
    // unconfirmed native root must still be empty.
    await content.initializeReplica({ adoptExisting: folder.adopted === true });
    await content.checkHealth();
    return content;
  } catch (error) { await content.close(); throw error; }
};

const createFolderStorageBackend = (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  privateBytes: NativeFs,
  folderKey: Uint8Array,
) => {
  if (folder.storageBackend !== "native") {
    return createEncryptedReplicaStorage(privateBytes, {
      folderKey, randomBytes: runtime.options.randomBytes, withLock: privateBytes.withLock,
      checkHealth: privateBytes.checkHealth, archive: createArchiveVersion(runtime, folder, privateBytes),
    });
  }
  const content = runtime.content.get(folder.storageId);
  if (!content) throw new Error("Native folder content is not open.");
  const index = createEncryptedReplicaIndexStorage(privateBytes, {
    folderKey, randomBytes: runtime.options.randomBytes, checkHealth: privateBytes.checkHealth,
    hasContentEntries: async () => (await content.listEntries()).some(entry => !isInternalReplicaPath(entry.path)),
    mayAdoptExisting: async () => runtime.initialMergeConfirmations.has(folder.id),
  });
  return createDirectoryReplicaStorage(content, {
    caseSensitivity: content.caseSensitivity ?? "insensitive",
    caseSensitivityAssumed: content.caseSensitivityAssumed ?? true,
    loadIndex: index.loadIndex, saveIndex: index.saveIndex, withLock: privateBytes.withLock,
    checkHealth: content.checkHealth,
    archive: async path => { await createArchiveVersion(runtime, folder, content)(path, path); },
    // A scan probes the directory twice (initial and stability re-read); the
    // confirmation covers the explicit user action, not one storage call.
    confirmBulkLoss: async () => runtime.bulkLossConfirmations.has(folder.id),
  });
};

const pruneStoredVersions = async (
  bytes: NativeFs,
  storedPath: string,
  versioning: "trash" | "simple" | "staggered",
): Promise<void> => {
  const roots = await bytes.listDirectory(".stversions");
  const versions = (await Promise.all(roots.map(async root => {
    const createdMs = root.type === "directory" ? versionTime(root.path) : null;
    return createdMs === null || !await bytes.stat(`${root.path}/${storedPath}`)
      ? null : { id: root.path, createdMs };
  }))).filter((version): version is { id: string; createdMs: number } => version !== null);
  for (const root of planVersionRemovals(versions, {
    externalDeletion: "ignore", versioning,
    ...(versioning === "staggered" ? { maxAgeMs: 365 * 86_400_000 } : {}),
  }, Date.now())) {
    await bytes.remove(`${root}/${storedPath}`, false);
    if ((await bytes.listDirectory(root)).length === 0) await bytes.remove(root, true);
  }
};

const createArchiveVersion = (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  bytes: NativeFs,
) => async (path: string, originalPath: string): Promise<void> => {
  const settings = await effectiveProfileSettings(runtime);
  const folderSettings = settings.folders[folder.id] ?? defaultFolderSettings();
  const selection = classifyFavoritePath({ folderId: folder.id, path: originalPath, kind: "file" },
    folderSyncSelection(folder.id, folderSettings, folder.storageBackend),
    folderSettings.exclusions, folderSettings.ignorePatterns);
  if (selection.status !== "favorite" || settings.profile.versioning === "disabled") return;
  if (!await bytes.stat(".stversions")) await bytes.makeDirectory(".stversions");
  const versionRoot = ".stversions/" + await createVersionId(runtime);
  await bytes.makeDirectory(versionRoot);
  // The original ciphertext path is needed to decrypt archived metadata.
  await bytes.copy(path, versionRoot + "/" + path);
  await pruneStoredVersions(bytes, path, settings.profile.versioning);
};

const makeFolderClose = (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  bytes: NativeFs,
  content: NativeFs | undefined,
  folderKey: Uint8Array,
) => async (): Promise<void> => {
  try {
    const results = await Promise.allSettled([bytes.close(), ...(content && content !== bytes ? [content.close()] : [])]);
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  } finally {
    folderKey.fill(0); runtime.folderKeys.delete(folder.storageId);
    runtime.storage.delete(folder.storageId); runtime.content.delete(folder.storageId);
    runtime.caseSensitivity.delete(folder.storageId);
  }
};

const openFolderRuntime = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
) => {
  const password = await runtime.vault.folderPassword(folder.id);
  if (!password) throw new Error("Folder credentials are unavailable.");
  const crypto = await deriveUntrustedFolderCrypto(folder.id, password, runtime.options.kdf);
  const bytes = await openFolderStorage(runtime, folder, crypto.folderKey);
  const content = folder.storageBackend === "native"
    ? await openNativeContent(runtime, folder).catch(async (error: unknown) => { await bytes.close(); throw error; })
    : undefined;
  try {
    if (content) {
      runtime.content.set(folder.storageId, content);
      runtime.caseSensitivity.set(folder.storageId, {
        caseSensitivity: content.caseSensitivity, assumed: content.caseSensitivityAssumed,
      });
    }
    const backend = createFolderStorageBackend(runtime, folder, bytes, crypto.folderKey);
    const replica = createReplicaController(createFolderReplica(backend, runtime.options.deviceCounterId, sha256));
    await replica.scan();
    runtime.recoveryIssues.set(folder.storageId, await recoverDocumentDrafts(bytes, {
      folderId: folder.id, folderKey: crypto.folderKey, replica, randomBytes: runtime.options.randomBytes,
    }));
    runtime.storage.set(folder.storageId, bytes);
    runtime.folderKeys.set(folder.storageId, crypto.folderKey);
    return { replica, close: makeFolderClose(runtime, folder, bytes, content, crypto.folderKey) };
  } catch (error) {
    crypto.folderKey.fill(0);
    runtime.content.delete(folder.storageId);
    if (content) await content.close().catch(() => {});
    await bytes.close().catch(() => {});
    throw error;
  }
};

/** Load registrations and finish interrupted releases; folder stores stay closed until used. */
const initializeRegisteredFolders = async (runtime: DocumentRuntime): Promise<void> => {
  if (runtime.vault.status().phase !== "unlocked") return;
  await openPersonalSpaceFolder(runtime);
  runtime.registry ??= createFolderRegistry({
    ...runtime.configs,
    commitRelease: (folders, record) => runtime.vault.commitLocalRelease(record, folders),
    open: (folder) => openFolderRuntime(runtime, folder),
  });
  await runtime.registry.initialize();
  for (const release of await runtime.vault.pendingLocalReleases()) {
    const id = release.kind === "safe" ? release.proposal.folderId : release.exception.folderId;
    const folder = runtime.registry.getState().find(value => value.id === id && value.browseOnly);
    if (!folder) throw new Error("Pending local release has no browse-only folder registration.");
    const storage = await runtime.options.openStorage(folder.storageId);
    try { await purgePrivateReplicaContents(storage); }
    finally { await storage.close(); }
    await runtime.vault.completeLocalRelease(id);
  }
};

const documentStatus = async (runtime: DocumentRuntime) => {
  const vault = runtime.vault.status();
  const snapshot = vault.phase === "unlocked" ? await runtime.configs.status() : null;
  return {
    vault,
    folders: (snapshot?.folders ?? []).map(folder => {
      const state = runtime.registry?.getState().find(value => value.id === folder.id);
      const capability = runtime.caseSensitivity.get(folder.storageId);
      return {
        ...folder,
        ...(state?.error ? { error: state.error } : {}),
        ...(state?.caseCollision ? { caseCollision: state.caseCollision } : {}),
        ...(capability ?? {}),
      };
    }),
    pendingLocalReleases: snapshot?.pendingLocalReleases.map(record => record.kind === "safe"
      ? record.proposal.folderId : record.exception.folderId) ?? [],
    recoveryIssues: [...runtime.recoveryIssues.values()].flat(),
  };
};

const initializeFilesystem = async (runtime: DocumentRuntime) => {
  runtime.options.onInitializeStage?.("profile-replica");
  await runtime.options.profile.initializeReplica();
  runtime.options.onInitializeStage?.("vault-load");
  await runtime.vault.initialize();
  runtime.options.onInitializeStage?.("folders-open");
  await initializeRegisteredFolders(runtime);
  runtime.options.onInitializeStage?.("initial-status");
  return documentStatus(runtime);
};

const closeFilesystem = (runtime: DocumentRuntime): Promise<void> => {
  runtime.closed = true;
  runtime.closeTask ??= runtime.queue.then(async () => {
    await Promise.allSettled([...runtime.concurrentReads]);
    await runtime.vault.close();
    await runtime.options.profile.close();
  });
  return runtime.closeTask;
};

/** Directory clients may address a directory with a trailing slash; ids are one form. */
const normalizedDocumentPath = (path: string): string =>
  path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path === "/" ? "" : path;

const resolveDocument = async (runtime: DocumentRuntime, id: string) => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  const decoded = decodeDocumentId(id);
  const folderId = decoded.folderId, path = normalizedDocumentPath(decoded.path);
  if (path) { assertReplicaPath(path); if (isInternalReplicaPath(path)) throw new Error("Private document."); }
  const folder = await ensureFolderOpen(runtime, folderId);
  const replica = runtime.registry!.getReplica(folder.id);
  if (!replica) throw new Error("Document folder is not open.");
  return { folder, replica, path, bytes: runtime.storage.get(folder.storageId)! };
};

const documentStat = async (runtime: DocumentRuntime, id: string) => {
  const { folder, path, replica } = await resolveDocument(runtime, id);
  if (!path) return toEntry(folder, "", 0, true, 0, folderHasLocalContent(folder));
  const info = (await (replica.publishedFiles?.() ?? replica.scan())).find(file => file.name === path && !file.deleted && !file.invalid);
  if (!info || ![0, 1].includes(Number(info.type ?? 0))) throw new Error("Document is unavailable.");
  // Availability must be reported by every read path: the Local provider scope
  // refuses documents that do not claim local bytes.
  return toEntry(folder, path, Number(info.size ?? 0), info.type === 1, Number(info.modified_s ?? 0) * 1000,
    folder.storageBackend === "native" ? true : !info.invalid);
};

const openWritableDraft = async (
  runtime: DocumentRuntime,
  id: string,
  truncate: boolean,
) => {
  const { folder, replica, path, bytes } = await resolveDocument(runtime, id);
  return openDocumentDraft(bytes, { folderId: folder.id, path, truncate, replica,
    folderKey: runtime.folderKeys.get(folder.storageId)!, randomBytes: runtime.options.randomBytes });
};

const requireHandle = (runtime: DocumentRuntime, id: number): DocumentHandle => {
  const found = runtime.handles.get(id);
  if (!found) throw new Error("Document handle is closed.");
  return found;
};

const writeToHandle = async (
  runtime: DocumentRuntime,
  id: number,
  offset: number,
  bytes: Uint8Array,
): Promise<void> => {
  const value = requireHandle(runtime, id);
  if (!value.writer) throw new Error("Document is read only.");
  if (value.download && offset + bytes.length > value.download.size) {
    throw new Error("Download write exceeds expected size.");
  }
  await value.writer.write(value.append ? await value.writer.size() : offset, bytes); value.dirty = true;
  if (value.download && bytes.length) {
    value.download.ranges = value.writer.downloadRanges();
  }
};

const writeBatchToHandle = async (
  runtime: DocumentRuntime,
  id: number,
  input: readonly { offset: number; bytes: Uint8Array }[],
): Promise<void> => {
  const value = requireHandle(runtime, id);
  if (!value.writer) throw new Error("Document is read only.");
  if (!Array.isArray(input) || input.length > 8 || input.some(write =>
    !Number.isSafeInteger(write.offset) || write.offset < 0 || write.bytes.length > 131072 ||
    !Number.isSafeInteger(write.offset + write.bytes.length)) ||
    input.reduce((total, write) => total + write.bytes.length, 0) > 8 * 131072) {
    throw new Error("Invalid document write batch.");
  }
  let appendOffset = value.append ? await value.writer.size() : 0;
  const writes = input.map(write => {
    const offset = value.append ? appendOffset : write.offset;
    if (value.append) appendOffset += write.bytes.length;
    return { offset, bytes: write.bytes };
  });
  if (writes.some(write => value.download && write.offset + write.bytes.length > value.download.size)) {
    throw new Error("Download write exceeds expected size.");
  }
  if (writes.every(write => !write.bytes.length)) return;
  await value.writer.writeBatch(writes);
  value.dirty = true;
  if (value.download) value.download.ranges = value.writer.downloadRanges();
};

const touchCachedFile = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  path: string,
): Promise<void> => {
  if (!folder.downloads) return;
  const bytes = runtime.storage.get(folder.storageId)!, key = runtime.folderKeys.get(folder.storageId)!;
  const access = await loadCacheAccess(bytes, key);
  const now = Date.now();
  if (now - (access[path] ?? 0) < 60_000) return;
  access[path] = now;
  await saveCacheAccess(bytes, key, runtime.options.randomBytes, access);
};

const openArchivedSource = async (
  runtime: DocumentRuntime,
  storageId: string,
  path: string,
  versionId: string,
) => {
  if (!/^(?:\d{13}-)?[a-f0-9]{32}$/.test(versionId)) throw new Error("Invalid document version.");
  const bytes = runtime.storage.get(storageId)!;
  const key = runtime.folderKeys.get(storageId)!;
  const encrypted = await encryptUntrustedFilename(key, path);
  const archivePath = `.stversions/${versionId}/${encrypted}`;
  const stat = await bytes.stat(archivePath);
  if (!stat || stat.type !== "file") throw new Error("Document version is unavailable.");
  const source = { size: stat.size, readRange: (offset: number, size: number) => bytes.readRange(archivePath, offset, size) };
  const metadata = await loadEncryptedDiskMetadata(source, encrypted, key);
  if (metadata.fileInfo.name !== path) { metadata.fileKey.fill(0); throw new Error("Document version does not match this path."); }
  return { source, metadata };
};

const requireUnlockedRegistry = (runtime: DocumentRuntime): FolderRegistry => {
  if (runtime.vault.status().phase !== "unlocked" || !runtime.registry) {
    throw new Error("Document vault is locked.");
  }
  return runtime.registry;
};

const findVisibleFolder = async (
  runtime: DocumentRuntime,
  folderId: string,
): Promise<FolderRegistration | null> => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === folderId);
  if (!folder) return null;
  // Snapshot metadata is advisory: an unopened or credential-less folder keeps none.
  try { await ensureFolderOpen(runtime, folderId); } catch { return null; }
  return registry.getReplica(folderId) ? folder : null;
};

const favoriteStateTarget = async (runtime: DocumentRuntime, folderId: string) => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = await ensureFolderOpen(runtime, folderId);
  const bytes = runtime.storage.get(folder.storageId), key = runtime.folderKeys.get(folder.storageId);
  if (!bytes || !key || !registry.getReplica(folderId)) throw new Error("Document folder is not open.");
  return { bytes, key };
};

const rememberFolderAction = async (
  runtime: DocumentRuntime,
  folder: { id: string; label: string },
) => {
  if (!runtime.registry) throw new Error("Folder storage is unavailable.");
  if (!runtime.registry.getState().some(value => value.id === folder.id)) {
    await runtime.registry.add({ ...folder, storageId: await randomStorageId(runtime) }, false);
  }
  return documentStatus(runtime);
};

const assertNoPendingLocalRelease = async (runtime: DocumentRuntime, folderId: string) => {
  const pending = await runtime.vault.pendingLocalReleases();
  if (pending.some(record => (record.kind === "safe" ? record.proposal.folderId : record.exception.folderId) === folderId)) {
    throw new Error("Complete the pending local release cleanup before reopening this folder.");
  }
};

/** Probe a user-selected directory without adopting it: how many real files are already there? */
const countNativeFolderFiles = async (
  runtime: DocumentRuntime,
  nativeRootId: string,
): Promise<number> => {
  const content = await runtime.options.openStorage(nativeRootId);
  try {
    await content.checkHealth();
    return (await content.listEntries())
      .filter(entry => entry.type === "file" && !isInternalReplicaPath(entry.path)).length;
  } finally { await content.close(); }
};

const registerFolderAction = async (
  runtime: DocumentRuntime,
  folder: { id: string; label: string; password?: string; createdLocally?: boolean;
    storageBackend?: "virtual" | "native"; nativeRootId?: string; confirmInitialMerge?: boolean; browseOnly?: boolean },
  publishCredential = true,
) => {
  if (!runtime.registry) throw new Error("Folder storage is unavailable.");
  await assertNoPendingLocalRelease(runtime, folder.id);
  if (!folder.id.trim() || !folder.label.trim() || folder.id !== folder.id.trim() || folder.label !== folder.label.trim()) {
    throw new Error("Invalid folder registration.");
  }
  const native = folder.storageBackend === "native" && folder.nativeRootId !== undefined;
  const alreadyRegistered = runtime.registry.getState().some(value => value.id === folder.id);
  // Only a first-time registration adopts existing files; reopening an adopted
  // folder must not ask again.
  if (native && !alreadyRegistered && folder.confirmInitialMerge !== true) {
    const present = await countNativeFolderFiles(runtime, folder.nativeRootId!);
    if (present > 0) {
      throw new Error(`Selected folder already contains ${present} file(s); ` +
        "confirm merging them into this shared folder before synchronization starts.");
    }
  }
  const existing = await runtime.vault.folderPassword(folder.id);
  if (existing === null) await runtime.vault.addFolder(folder.id, folder.password);
  else if (folder.password !== undefined && folder.password !== existing) {
    throw new Error("Folder password changes require migration.");
  }
  if (runtime.registry.getState().some(value => value.id === folder.id)) {
    const current = runtime.registry.getState().find(value => value.id === folder.id)!;
    // The registry owns the storage binding. A reconnect that names no backend
    // reopens the folder as it is; only an explicit different binding is refused.
    if (folder.storageBackend !== undefined &&
      ((current.storageBackend === "native") !== (folder.storageBackend === "native") ||
        folder.nativeRootId !== undefined && current.nativeRootId !== folder.nativeRootId)) {
      throw new Error("Changing a folder's storage backend requires migration.");
    }
    await runtime.registry.open(folder.id);
  } else {
    if (native && folder.confirmInitialMerge === true) runtime.initialMergeConfirmations.add(folder.id);
    try {
      await runtime.registry.add({ id: folder.id, label: folder.label, storageId: await randomStorageId(runtime),
        ...(folder.storageBackend === "native" && folder.nativeRootId
          ? { storageBackend: "native" as const, nativeRootId: folder.nativeRootId } : {}),
        ...(native && folder.confirmInitialMerge === true ? { adopted: true } : {}),
        ...(folder.browseOnly === true ? { browseOnly: true } : {}),
        ...(folder.createdLocally ? { createdLocally: true } : {}) }, folder.browseOnly !== true);
    } finally { runtime.initialMergeConfirmations.delete(folder.id); }
  }
  if (publishCredential) await publishSharedFolderCredential(runtime, folder.id, folder.label);
  return documentStatus(runtime);
};

const unlockAfterVaultChange = async (
  runtime: DocumentRuntime,
  change: () => Promise<unknown>,
) => {
  await change();
  await initializeRegisteredFolders(runtime);
  return documentStatus(runtime);
};

type StorageTarget = { storageBackend: "virtual" } | { storageBackend: "native"; nativeRootId: string };

/** One adapter per binding for migration reads and writes; the index is never involved. */
const openBackendAdapter = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  binding: FolderStorageBinding,
) => {
  if (binding.storageBackend === "native") {
    const content = await runtime.options.openStorage(binding.nativeRootId);
    try {
      // A migration target is an explicit user action and conflicts are refused
      // before anything is written.
      await content.initializeReplica({ adoptExisting: true });
      await content.checkHealth();
    } catch (error) { await content.close(); throw error; }
    return {
      adapter: {
        listEntries: () => content.listEntries(),
        createSink: (path: string, size: number, modifiedMs?: number) => content.createSink(path, size, modifiedMs),
        makeDirectory: (path: string) => content.makeDirectory(path),
        readRange: (path: string, offset: number, size: number) => content.readRange(path, offset, size),
      },
      close: () => content.close(),
    };
  }
  const bytes = runtime.storage.get(folder.storageId);
  const key = runtime.folderKeys.get(folder.storageId);
  if (!bytes || !key) throw new Error("Folder storage is not open.");
  return {
    adapter: createEncryptedMigrationDestination(bytes, { folderKey: key,
      randomBytes: runtime.options.randomBytes, checkHealth: bytes.checkHealth }),
    close: async () => {},
  };
};

const conversionFolderContext = async (runtime: DocumentRuntime, folderId: string, targetRootId: string) => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === folderId);
  if (!folder) throw new Error("Document folder is unavailable.");
  if (folder.storageBackend === "native") throw new Error("This folder already uses a local directory.");
  if (folder.browseOnly) throw new Error("Reattach local storage before converting this folder.");
  if (!targetRootId.trim()) throw new Error("Choose an existing local directory.");
  if (targetRootId === folder.storageId) throw new Error("The selected directory is not a separate folder root.");
  if (registry.getState().some(value => value.id !== folderId && value.storageBackend === "native" &&
    value.nativeRootId === targetRootId)) {
    throw new Error("This directory is already used by another folder.");
  }
  if ([...runtime.handles.values()].some(handle => decodeDocumentId(handle.documentId).folderId === folderId)) {
    throw new Error("Close this folder's open documents before converting it.");
  }
  await ensureFolderOpen(runtime, folderId);
  const replica = registry.getReplica(folderId), privateBytes = runtime.storage.get(folder.storageId);
  const key = runtime.folderKeys.get(folder.storageId);
  if (!replica?.publishedFiles || !privateBytes || !key) throw new Error("Folder storage is not open.");
  return { registry, folder, replica, privateBytes, key };
};

const assertNoPendingConversion = async (privateBytes: NativeFs, key: Uint8Array) => {
  const record = await loadMigrationRecord(privateBytes, key);
  if (record) {
    throw new Error(record.phase === "committed"
      ? "This folder already has a completed storage migration; finish it before converting again."
      : "A storage conversion is interrupted; cancel it before starting again.");
  }
};

const folderConversionPreviewAction = async (runtime: DocumentRuntime, folderId: string, targetRootId: string,
  liveListing?: unknown) => {
  const { replica, privateBytes, key } = await conversionFolderContext(runtime, folderId, targetRootId);
  await assertNoPendingConversion(privateBytes, key);
  // A live peer list replaces the saved one; without a connection the last list is used.
  const peerListing = liveListing === undefined ? await loadPeerListing(privateBytes, key)
    : assertPeerListing(liveListing);
  if (liveListing !== undefined && peerListing) {
    await savePeerListing(privateBytes, { folderKey: key, randomBytes: runtime.options.randomBytes,
      listing: peerListing });
  }
  if (await replica.hasPendingPublication?.()) {
    throw new Error("Resolve the unfinished file publication before converting.");
  }
  // The target is an existing directory that may have no replica marker yet;
  // a writable registration would require one, and a preview must not create it.
  const target = await runtime.options.openStorage(targetRootId, "readOnly");
  try {
    await target.checkHealth();
    const plan = await planFolderConversion({
      folderId, from: { storageBackend: "virtual" },
      to: { storageBackend: "native", nativeRootId: targetRootId },
      remoteFiles: await replica.publishedFiles!(),
      source: target,
      hash: sha256,
      availableBytes: await runtime.options.availableBytes?.() ?? null,
      caseSensitivity: target.caseSensitivity,
      peerListing: peerListing ?? undefined,
    });
    return { planHash: plan.planHash, counts: plan.counts, refusals: plan.refusals,
      peerComparison: plan.peerComparison ?? null };
  } finally { await target.close(); }
};

const startFolderConversionAction = async (runtime: DocumentRuntime, folderId: string,
  targetRootId: string, planHash: string) => {
  const { registry, replica, privateBytes, key } = await conversionFolderContext(runtime, folderId, targetRootId);
  await assertNoPendingConversion(privateBytes, key);
  const folder = registry.getState().find(value => value.id === folderId)!;
  const currentRecordStore = () => {
    const bytes = runtime.storage.get(folder.storageId), currentKey = runtime.folderKeys.get(folder.storageId);
    if (!bytes || !currentKey) throw new Error("Folder storage is not open.");
    return { bytes, key: currentKey };
  };
  let paused = false, rebound = false, target: NativeFs | undefined;
  let source: Awaited<ReturnType<typeof openBackendAdapter>> | undefined;
  try {
    await registry.pause(folderId);
    paused = true;
    target = await runtime.options.openStorage(targetRootId);
    await target.initializeReplica({ adoptExisting: true });
    await target.checkHealth();
    if (!replica.publishedFilesWhilePaused || !replica.hasPendingPublicationWhilePaused) {
      throw new Error("Folder storage does not support conversion reads.");
    }
    const plan = await planFolderConversion({
      folderId, from: { storageBackend: "virtual" },
      to: { storageBackend: "native", nativeRootId: targetRootId },
      remoteFiles: await replica.publishedFilesWhilePaused(),
      source: target,
      hash: sha256,
      pendingPublication: await replica.hasPendingPublicationWhilePaused(),
      availableBytes: await runtime.options.availableBytes?.() ?? null,
      caseSensitivity: target.caseSensitivity,
    });
    if (plan.planHash !== planHash) {
      throw new Error("The folder changed since the preview. Run the preview again before confirming.");
    }
    if (plan.refusals.length) throw new Error(plan.refusals[0]);
    source = await openBackendAdapter(runtime, folder, { storageBackend: "virtual" });
    const record = await runFolderMigration({
      plan, source: source.adapter, destination: target,
      hash: sha256, commitOnSuccess: false,
      saveRecord: value => saveMigrationRecord(privateBytes, { folderKey: key,
        randomBytes: runtime.options.randomBytes, record: value }),
    });
    try {
      await registry.rebind(folderId, { storageBackend: "native", nativeRootId: targetRootId });
      rebound = true;
      paused = false;
    } catch (error) {
      await registry.rebind(folderId, {}).catch(() => undefined);
      try { await clearMigrationRecord(currentRecordStore().bytes); } catch { /* Best effort after rollback. */ }
      throw error;
    }
    const committed = currentRecordStore();
    await saveMigrationRecord(committed.bytes, { folderKey: committed.key,
      randomBytes: runtime.options.randomBytes, record: { ...record, phase: "committed" } });
    return documentStatus(runtime);
  } catch (error) {
    if (!rebound) {
      if (paused) await registry.resume(folderId).catch(() => undefined);
      try { await clearMigrationRecord(currentRecordStore().bytes); } catch { /* Best effort before retry. */ }
    }
    throw error;
  } finally {
    await source?.close();
    await target?.close();
  }
};

const cancelFolderConversionAction = async (runtime: DocumentRuntime, id: string) => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === id);
  if (!folder) throw new Error("Document folder is unavailable.");
  const bytes = runtime.storage.get(folder.storageId), key = runtime.folderKeys.get(folder.storageId);
  if (!bytes || !key) throw new Error("Folder storage is not open.");
  const record = await loadMigrationRecord(bytes, key);
  if (!record) return false;
  if (record.from.storageBackend !== "virtual" || record.to.storageBackend !== "native") {
    throw new Error("This interrupted storage migration is not an existing-directory conversion.");
  }
  const current: FolderStorageBinding = folder.storageBackend === "native" && folder.nativeRootId
    ? { storageBackend: "native", nativeRootId: folder.nativeRootId } : { storageBackend: "virtual" };
  if (JSON.stringify(current) === JSON.stringify(record.to)) {
    if (record.phase !== "committed") {
      await saveMigrationRecord(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes,
        record: { ...record, phase: "committed" } });
    }
    throw new Error("The conversion already completed; finish the storage cleanup instead.");
  }
  if (record.phase === "committed") throw new Error("The storage record does not match this folder.");
  await clearMigrationRecord(bytes);
  return true;
};

const migrateFolderBackendAction = async (runtime: DocumentRuntime, folderId: string,
  target: StorageTarget) => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === folderId);
  if (!folder) throw new Error("Document folder is unavailable.");
  if ([...runtime.handles.values()].some(handle => decodeDocumentId(handle.documentId).folderId === folderId)) {
    throw new Error("Close this folder's open documents before moving its storage.");
  }
  await ensureFolderOpen(runtime, folderId);
  const replica = registry.getReplica(folderId), privateBytes = runtime.storage.get(folder.storageId);
  if (!replica?.publishedFiles || !privateBytes) throw new Error("Folder storage is not open.");
  const from: FolderStorageBinding = folder.storageBackend === "native" && folder.nativeRootId
    ? { storageBackend: "native", nativeRootId: folder.nativeRootId } : { storageBackend: "virtual" };
  const source = await openBackendAdapter(runtime, folder, from);
  const destination = await openBackendAdapter(runtime, folder, target);
  try {
    const plan = planFolderMigration({ folderId, from, to: target,
      files: await replica.publishedFiles(), destinationEntries: await destination.adapter.listEntries(),
      availableBytes: await runtime.options.availableBytes?.() ?? null });
    if (plan.refusals.length) throw new Error(plan.refusals[0]);
    // Quiesce background writers, then copy from the same plaintext view the
    // engine exposes; pausing never makes a source unreadable.
    await registry.pause(folderId);
    await runFolderMigration({ plan, destination: destination.adapter, hash: sha256,
      source: { readRange: (path, offset, size) => source.adapter.readRange(path, offset, size) },
      saveRecord: record => saveMigrationRecord(privateBytes, { folderKey: runtime.folderKeys.get(folder.storageId)!,
        randomBytes: runtime.options.randomBytes, record }) });
    await registry.rebind(folderId, target.storageBackend === "native"
      ? { storageBackend: "native", nativeRootId: target.nativeRootId } : {});
    // The committed record is kept on purpose: it names the previous storage that
    // still holds bytes until the user explicitly finalizes the migration.
  } finally {
    await source.close();
    await destination.close();
  }
  return documentStatus(runtime);
};

const folderMigrationStatusAction = async (runtime: DocumentRuntime, id: string) => {
  const folder = requireUnlockedRegistry(runtime).getState().find(value => value.id === id);
  if (!folder) throw new Error("Document folder is unavailable.");
  const bytes = runtime.storage.get(folder.storageId), key = runtime.folderKeys.get(folder.storageId);
  if (!bytes || !key) return null;
  let record = await loadMigrationRecord(bytes, key);
  const current: FolderStorageBinding = folder.storageBackend === "native" && folder.nativeRootId
    ? { storageBackend: "native", nativeRootId: folder.nativeRootId } : { storageBackend: "virtual" };
  if (record?.phase === "verifying" && JSON.stringify(current) === JSON.stringify(record.to)) {
    record = { ...record, phase: "committed" };
    await saveMigrationRecord(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes, record });
  }
  return record;
};

/**
 * Finish a completed backend switch. Only Syncpeer-managed encrypted content is
 * removed; a user-selected directory is never deleted, and archived versions are
 * deliberately retained.
 */
const finalizeFolderMigrationAction = async (runtime: DocumentRuntime, id: string, confirmed: boolean) => {
  if (confirmed !== true) throw new Error("Confirm removing the previous storage copy first.");
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === id);
  if (!folder) throw new Error("Document folder is unavailable.");
  if ([...runtime.handles.values()].some(handle => decodeDocumentId(handle.documentId).folderId === id)) {
    throw new Error("Close this folder's open documents before cleaning up its previous storage.");
  }
  await ensureFolderOpen(runtime, id);
  const bytes = runtime.storage.get(folder.storageId), key = runtime.folderKeys.get(folder.storageId);
  const replica = registry.getReplica(id);
  if (!bytes || !key || !replica?.publishedFiles) throw new Error("Folder storage is not open.");
  const record = await loadMigrationRecord(bytes, key);
  if (!record || record.phase !== "committed") {
    throw new Error("There is no completed storage migration to finish.");
  }
  const current = folder.storageBackend === "native" && folder.nativeRootId
    ? { storageBackend: "native" as const, nativeRootId: folder.nativeRootId }
    : { storageBackend: "virtual" as const };
  if (JSON.stringify(current) !== JSON.stringify(record.to)) {
    throw new Error("The folder storage changed since the migration; nothing was removed.");
  }
  const removed: string[] = [];
  if (record.from.storageBackend === "virtual") {
    await bytes.withLock(async () => {
      await bytes.checkHealth();
      const removeEntry = async (entry: Awaited<ReturnType<typeof bytes.listDirectory>>[number]) => {
        if (entry.type === "directory") {
          for (const child of await bytes.listDirectory(entry.path)) await removeEntry(child);
        }
        await bytes.remove(entry.path, entry.type === "directory");
        removed.push(entry.path);
      };
      // Everything outside private records, the version archive and the folder
      // marker is encrypted replica content, including encrypted directory names.
      for (const entry of await bytes.listDirectory("")) {
        if (entry.path === ".stfolder" || entry.path === ".stversions" ||
          entry.path.startsWith(".syncpeer-")) continue;
        await removeEntry(entry);
      }
      if (removed.length) await bytes.flushChanges(removed);
    });
  }
  await clearMigrationRecord(bytes);
  return record.from.storageBackend === "native"
    ? { kind: "directory-kept" as const, message:
      "Your files are still in the previous directory; remove it yourself when you no longer need it." }
    : { kind: "encrypted-removed" as const, removed,
      message: "The previous encrypted copy was removed. Archived versions, if any, were retained." };
};

/** Show what a scan would withdraw before anyone confirms it. */
const nativeBulkLossPreviewAction = async (runtime: DocumentRuntime, id: string) => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === id);
  if (!folder) throw new Error("Document folder is unavailable.");
  if (folder.storageBackend !== "native" || !folder.nativeRootId) {
    throw new Error("Only native folders can lose files outside Syncpeer.");
  }
  await ensureFolderOpen(runtime, id);
  const replica = registry.getReplica(id);
  if (!replica?.publishedFiles) throw new Error("Folder is not open.");
  const known = (await replica.publishedFiles())
    .filter(info => !info.deleted && !info.invalid && !isInternalReplicaPath(info.name))
    .map(info => info.name);
  const content = await runtime.options.openStorage(folder.nativeRootId);
  try {
    await content.checkHealth();
    const present = new Set((await content.listEntries()).map(entry => entry.path));
    return planBulkLoss({ known, present, policy: defaultBulkLossPolicy });
  } finally { await content.close().catch(() => undefined); }
};

/** Consume the user's explicit confirmation, then rescan once. Never persists as a standing bypass. */
const confirmNativeBulkLossAction = async (runtime: DocumentRuntime, id: string) => {
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === id);
  if (!folder) throw new Error("Document folder is unavailable.");
  if (folder.storageBackend !== "native") {
    throw new Error("Only native folders can lose files outside Syncpeer.");
  }
  await ensureFolderOpen(runtime, id);
  runtime.bulkLossConfirmations.add(id);
  try { await registry.getReplica(id)?.scan(); }
  finally { runtime.bulkLossConfirmations.delete(id); }
  return documentStatus(runtime);
};

const attachDownloadsAction = async (runtime: DocumentRuntime, id: string): Promise<void> => {
  if (runtime.vault.status().phase !== "unlocked" || !runtime.registry) {
    throw new Error("Document vault is locked.");
  }
  await assertNoPendingLocalRelease(runtime, id);
  await runtime.registry.attachDownloads(id);
};

const detachDownloadsAction = async (runtime: DocumentRuntime, id: string) => {
  if (runtime.vault.status().phase !== "unlocked" || !runtime.registry) {
    throw new Error("Document vault is locked.");
  }
  await runtime.registry.detachDownloads(id);
  return documentStatus(runtime);
};

const loadDirectorySnapshotAction = async (
  runtime: DocumentRuntime,
  folderId: string,
  sourceDeviceId: string,
  path: string,
) => {
  const folder = await findVisibleFolder(runtime, folderId);
  if (!folder) return null;
  assertReplicaPath(path || "root");
  return loadDirectorySnapshot(
    runtime.storage.get(folder.storageId)!,
    runtime.folderKeys.get(folder.storageId)!,
    sourceDeviceId,
    path,
  );
};

const saveDirectorySnapshotAction = async (
  runtime: DocumentRuntime,
  folderId: string,
  sourceDeviceId: string,
  path: string,
  snapshot: StoredDirectorySnapshot,
) => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  const folder = runtime.registry?.getState().find(value => value.id === folderId);
  if (!folder) throw new Error("Document folder is unavailable.");
  const bytes = runtime.storage.get(folder.storageId), key = runtime.folderKeys.get(folder.storageId);
  // Offline listing snapshots are advisory metadata. A folder without local
  // storage (released, browse-only or still opening) simply keeps none instead
  // of failing the caller's listing or save.
  if (!bytes || !key) return;
  assertReplicaPath(path || "root");
  await saveDirectorySnapshot(bytes, {
    folderKey: key, randomBytes: runtime.options.randomBytes, sourceDeviceId, path, snapshot,
  });
};

/** The stale index is metadata, never a deletion. Local edits override stale hiding. */
const readStaleForFolder = async (runtime: DocumentRuntime, folder: FolderRegistration) =>
  loadStaleDownloads(runtime.storage.get(folder.storageId)!, runtime.folderKeys.get(folder.storageId)!);

const updateStaleForFolder = async (runtime: DocumentRuntime, folder: FolderRegistration,
  change: (current: Record<string, true>) => Record<string, true>) => {
  const current = await readStaleForFolder(runtime, folder), next = change(current);
  if (JSON.stringify(current) === JSON.stringify(next)) return;
  await saveStaleDownloads(runtime.storage.get(folder.storageId)!, runtime.folderKeys.get(folder.storageId)!,
    runtime.options.randomBytes, next);
  try { void Promise.resolve(runtime.options.onDocumentChange?.()).catch(() => undefined); }
  catch { /* Provider notification is best effort. */ }
};

const isCleanCachedRecord = (file: CachedFileRecord) =>
  !!file.syncBaseline && !file.syncBaseline.localDeletion && !file.localWriteOpen &&
  !!file.syncBaseline.versionKey && file.localVersionKey === file.syncBaseline.versionKey;

const updateCacheFreshnessAction = async (runtime: DocumentRuntime, folderId: string,
  observed: readonly { path: string; sizeBytes?: number; modifiedMs?: number;
    remoteFingerprint?: string; deleted?: boolean }[]) => {
  const folder = runtime.registry?.getState().find(item => item.id === folderId && item.downloads);
  if (!folder || runtime.vault.status().phase !== "unlocked") throw new Error("Downloads are unavailable.");
  const files = new Map((await cachedFilesAction(runtime, folderId)).map(file => [file.path, file]));
  const settings = (await effectiveProfileSettings(runtime)).folders[folderId] ?? defaultFolderSettings();
  const changes = new Map<string, boolean>();
  for (const remote of observed) {
    assertReplicaPath(remote.path);
    const local = files.get(remote.path);
    if (!local) continue;
    const selected = classifyFavoritePath({ folderId, path: remote.path, kind: "file" },
      folderSyncSelection(folderId, settings, folder.storageBackend), settings.exclusions, settings.ignorePatterns);
    if (selected.status === "favorite" || !isCleanCachedRecord(local)) {
      changes.set(remote.path, false);
      continue;
    }
    if (remote.deleted === true) changes.set(remote.path, true);
    else if (Number.isSafeInteger(remote.sizeBytes) && Number.isSafeInteger(remote.modifiedMs)) {
      changes.set(remote.path, remote.sizeBytes !== local.syncBaseline!.sizeBytes ||
        remote.modifiedMs !== local.syncBaseline!.modifiedMs ||
        (remote.remoteFingerprint?.startsWith("blocks:") === true &&
          local.syncBaseline!.remoteFingerprint?.startsWith("blocks:") === true &&
          remote.remoteFingerprint !== local.syncBaseline!.remoteFingerprint));
    }
  }
  if (!changes.size) return;
  await updateStaleForFolder(runtime, folder, current => {
    const next = { ...current };
    for (const [path, stale] of changes) {
      if (stale) next[path] = true;
      else delete next[path];
    }
    return next;
  });
};

const cachedFilesAction = async (
  runtime: DocumentRuntime,
  folderId?: string,
): Promise<CachedFileRecord[]> => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  const files: CachedFileRecord[] = [];
  for (const folder of runtime.registry!.getState().filter(folder =>
    !folder.browseOnly && (folderId ? folder.id === folderId : folder.downloads))) {
    await ensureFolderOpen(runtime, folder.id);
    const stale = await readStaleForFolder(runtime, folder);
    for (const info of await runtime.registry!.getReplica(folder.id)!.scan()) {
      if (info.deleted || info.invalid || Number(info.type ?? 0) !== 0) continue;
      const modifiedMs = Number(info.modified_s ?? 0) * 1000 + Number(info.modified_ns ?? 0) / 1000000;
      const baseline = await loadDocumentBaseline(runtime.storage.get(folder.storageId)!,
        runtime.folderKeys.get(folder.storageId)!, info.name);
      const localVersionKey = versionVectorKey(info.version ?? {});
      const localWriteOpen = [...runtime.handles.values()].some(handle => handle.writer && !handle.download &&
        handle.documentId === encodeDocumentId(folder.id, info.name));
      files.push({ key: cachedFileKey(folder.id, info.name), folderId: folder.id, path: info.name,
        name: info.name.split("/").at(-1)!, sizeBytes: Number(info.size ?? 0), modifiedMs, cachedAtMs: modifiedMs,
        localPath: "syncpeer-document:" + encodeDocumentId(folder.id, info.name),
        localWriteOpen, localVersionKey, syncBaselineRequired: true, syncBaseline: baseline,
        stale: stale[info.name] === true && !!baseline && !baseline.localDeletion &&
          baseline.versionKey === localVersionKey && !localWriteOpen });
    }
  }
  return files;
};

const digestCachedFilesAction = async (
  runtime: DocumentRuntime,
  files: readonly { folderId: string; path: string }[],
) => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  const folders = new Set(runtime.registry!.getState().filter(folder => folder.downloads).map(folder => folder.id));
  const digests: Array<{ folderId: string; path: string; hash: string }> = [];
  for (const file of files) {
    if (!folders.has(file.folderId)) throw new Error("Downloads are not attached.");
    assertReplicaPath(file.path);
    if (isInternalReplicaPath(file.path)) throw new Error("Private document.");
    await ensureFolderOpen(runtime, file.folderId);
    const replica = runtime.registry!.getReplica(file.folderId)!;
    digests.push({ ...file, hash: await hashReplicaFile(replica, file.path) });
  }
  return digests;
};

const cachedStatusesAction = async (
  runtime: DocumentRuntime,
  folderId: string,
  paths: string[],
) => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  const folder = runtime.registry!.getState().find(folder => folder.id === folderId && folder.downloads);
  if (!folder) throw new Error("Downloads are not attached.");
  await ensureFolderOpen(runtime, folderId);
  const replica = runtime.registry!.getReplica(folderId)!;
  const stale = await readStaleForFolder(runtime, folder);
  const files = new Map((await (replica.publishedFiles?.() ?? replica.scan()))
    .filter(file => !file.deleted && !file.invalid).map(file => [file.name, file]));
  return Promise.all(paths.map(async path => {
    if (path) { assertReplicaPath(path); if (isInternalReplicaPath(path)) throw new Error("Private document."); }
    const file = files.get(path), id = encodeDocumentId(folder.id, path);
    const isStale = !!file && stale[path] === true && await isProviderStale(runtime, id);
    const available = (!path || !!file) && !isStale;
    return { path, available, stale: isStale,
      localPath: file ? "syncpeer-document:" + id : undefined,
      cachedAtMs: file ? Number(file.modified_s ?? 0) * 1000 : undefined };
  }));
};

const removeDocumentAction = async (runtime: DocumentRuntime, id: string) => {
  const file = await resolveDocument(runtime, id);
  const current = await file.replica.scan();
  const old = current.find(info => info.name === file.path && !info.deleted);
  if (!old) return false;
  const paths = old.type === 1
    ? current.filter(info => !info.deleted && (info.name === file.path || info.name.startsWith(file.path + "/")))
      .map(info => info.name)
    : [file.path];
  // Record explicit deletion intent only after the local mutation succeeds.
  // Missing bytes discovered by an index scan alone must never delete a peer copy.
  await removeReplicaPaths(file.replica, file.folder.id, paths);
  for (const path of paths) {
    const target = encodeDocumentId(file.folder.id, path);
    const baseline = await loadSyncBaselineAction(runtime, target);
    if (baseline) await setSyncBaselineAction(runtime, target, { ...baseline, localDeletion: true });
  }
  return true;
};

const recordRenamedFavorite = async (
  runtime: DocumentRuntime,
  folder: { id: string; storageId: string },
  from: string,
  to: string,
): Promise<void> => {
  const settings = await effectiveProfileSettings(runtime);
  const selected = settings.folders[folder.id]?.favorites.some(item => item.path === from);
  if (!selected) return;
  const bytes = runtime.storage.get(folder.storageId), key = runtime.folderKeys.get(folder.storageId);
  if (!bytes || !key) throw new Error("Document folder is not open.");
  await recordFavoriteRename(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes },
    { from, to, atMs: Date.now() });
};

/** Copies every descendant to the new prefix, then tombstones the old paths.
 * A partial copy is cleaned up before the error is surfaced.
 */
const renameDirectoryAction = async (
  runtime: DocumentRuntime,
  file: Awaited<ReturnType<typeof resolveDocument>>,
  descendants: Awaited<ReturnType<LocalFolderReplica["scan"]>>,
  target: string,
  modifiedMs: number,
): Promise<void> => {
  const sourcePrefix = file.path + "/", created: string[] = [];
  const fail = async (error: unknown): Promise<never> => {
    await removeReplicaPaths(file.replica, file.folder.id, created).catch(() => {});
    throw error;
  };
  try {
    await file.replica.edit!({ method: "mkdir", folderId: file.folder.id, path: target, modifiedMs, expectedVersion: null });
    created.push(target);
    for (const info of [...descendants].sort((left, right) => left.name.length - right.name.length)) {
      const next = target + "/" + info.name.slice(sourcePrefix.length);
      if (info.type === 1) {
        await file.replica.edit!({ method: "mkdir", folderId: file.folder.id, path: next, modifiedMs, expectedVersion: null });
      } else {
        await file.replica.edit!({ method: "write", folderId: file.folder.id, path: next, modifiedMs, expectedVersion: null,
          source: await createReplicaFileSource(file.replica, info.name) });
      }
      created.push(next);
    }
  } catch (error) { await fail(error); }
  try {
    await removeReplicaPaths(file.replica, file.folder.id,
      [...descendants].map(info => info.name).concat(file.path));
  } catch (error) { await fail(error); }
};

const renameDocumentAction = async (runtime: DocumentRuntime, id: string, name: string) => {
  assertReplicaPath(name);
  if (name.includes("/")) throw new Error("Expected one document name.");
  const file = await resolveDocument(runtime, id), current = await file.replica.scan();
  const old = current.find(info => info.name === file.path && !info.deleted);
  if (!old) throw new Error("Document is unavailable.");
  const parent = file.path.split("/").slice(0, -1).join("/"), target = parent ? `${parent}/${name}` : name;
  if (target === file.path) return documentStat(runtime, id);
  const previousTarget = current.find(info => info.name === target);
  if (previousTarget && !previousTarget.deleted) throw new Error("A document with that name already exists.");
  const modifiedMs = Date.now();
  if (old.type === 1) {
    const descendants = current.filter(info => !info.deleted && info.name.startsWith(file.path + "/"));
    await renameDirectoryAction(runtime, file, descendants, target, modifiedMs);
    await recordRenamedFavorite(runtime, file.folder, file.path, target);
    return documentStat(runtime, encodeDocumentId(file.folder.id, target));
  }
  const created = await file.replica.edit!({ method: "write", folderId: file.folder.id, path: target, modifiedMs,
    expectedVersion: previousTarget?.version ?? null, source: await createReplicaFileSource(file.replica, file.path) });
  try {
    await file.replica.edit!({ method: "delete", folderId: file.folder.id, path: file.path,
      modifiedMs, expectedVersion: old.version ?? {} });
  } catch (error) {
    await file.replica.edit!({ method: "delete", folderId: file.folder.id, path: target,
      modifiedMs, expectedVersion: created.version ?? {} }).catch(() => {});
    throw error;
  }
  await recordRenamedFavorite(runtime, file.folder, file.path, target);
  return documentStat(runtime, encodeDocumentId(file.folder.id, target));
};

/** Metadata-only remote entry for a folder that has no local replica. */
const remoteStat = async (runtime: DocumentRuntime, folder: FolderRegistration, path: string) => {
  const remote = runtime.options.remoteDirectory;
  if (!remote || !path) return null;
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const name = path.slice(path.lastIndexOf("/") + 1);
  const entry = (await remote(folder.id, parent)).find(value => value.name === name);
  return entry ? toEntry(folder, path, entry.size, entry.type === "directory", entry.modifiedMs, false) : null;
};

const statById = async (runtime: DocumentRuntime, id: string) => {
  const { folderId, path } = decodeDocumentId(id);
  const folder = runtime.registry?.getState().find(value => value.id === folderId);
  const entry = await statEntry(runtime, id, folder, path);
  // A directory in a real local folder names its root so "Open Local" can show
  // the user's directory instead of Syncpeer's provider view.
  return entry.directory && folder?.storageBackend === "native" && folder.nativeRootId
    ? { ...entry, nativeRootId: folder.nativeRootId } : entry;
};

const statEntry = async (runtime: DocumentRuntime, id: string, folder: FolderRegistration | undefined,
  path: string) => {
  const root = (await runtime.configs.load()).find(value => id === encodeDocumentId(value.id, ""));
  if (root) return toEntry(root, "", 0, true, 0, folderHasLocalContent(root));
  if (folder?.browseOnly && path) {
    const remote = await remoteStat(runtime, folder, path);
    if (remote) return remote;
  }
  return documentStat(runtime, id);
};

/** Hidden stale bytes remain readable only through an explicit one-shot read-only preview. */
const isProviderStale = async (runtime: DocumentRuntime, id: string) => {
  const canonical = parseProviderId(id).canonical;
  if (isProviderRoot(canonical)) return false;
  // A remote-only folder has no local bytes at all, so nothing can be stale.
  if (!runtime.registry?.getReplica(decodeDocumentId(canonical).folderId)) return false;
  const { folder, path, replica } = await resolveDocument(runtime, canonical);
  if (!path || !(await readStaleForFolder(runtime, folder))[path]) return false;
  const current = (await (replica.publishedFiles?.() ?? replica.scan()))
    .find(info => info.name === path && !info.deleted && !info.invalid);
  if (!current || Number(current.type ?? 0) !== 0) return false;
  const baseline = await loadDocumentBaseline(runtime.storage.get(folder.storageId)!,
    runtime.folderKeys.get(folder.storageId)!, path);
  return !!baseline?.versionKey && !baseline.localDeletion &&
    baseline.versionKey === versionVectorKey(current.version ?? {}) &&
    ![...runtime.handles.values()].some(handle => handle.documentId === id && handle.writer && !handle.download);
};

const hasStalePreviewGrant = (runtime: DocumentRuntime, id: string) =>
  (runtime.stalePreviewGrants.get(id) ?? 0) > Date.now();

const grantStalePreviewAction = async (runtime: DocumentRuntime, id: string) => {
  if (!await isProviderStale(runtime, id)) throw new Error("Only stale downloads can be previewed.");
  runtime.stalePreviewGrants.set(id, Date.now() + 90_000);
};

/** Metadata-only remote entries for the All-files scope; offline returns null. */
const providerRemoteDirectory = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  path: string,
): Promise<Array<{ name: string; type: "file" | "directory"; size: number; modifiedMs: number }> | null> => {
  const remote = runtime.options.remoteDirectory;
  if (!remote) return null;
  try { return await remote(folder.id, path); }
  catch { return null; }
};

/** Merge remote-only entries into an attached folder without duplicating local ones. */
const providerListAllEntries = async (runtime: DocumentRuntime, canonical: string) => {
  const { folderId, path } = decodeDocumentId(canonical);
  const folder = runtime.registry?.getState().find(value => value.id === folderId);
  let local: Awaited<ReturnType<typeof listEntriesAction>> = [];
  let localError: unknown;
  try { local = await listEntriesAction(runtime, canonical); }
  catch (error) { localError = error; }
  if (!folder || !runtime.registry!.getReplica(folderId)) {
    if (localError) throw localError;
    return local;
  }
  const remote = await providerRemoteDirectory(runtime, folder, path);
  if (!remote) {
    if (localError) throw localError;
    return local;
  }
  if (localError) {
    // Only a remote directory may replace a missing local entry; a remote file
    // or a local root failure must keep the original error.
    const remoteEntry = path ? await remoteStat(runtime, folder, path).catch(() => null) : null;
    if (!remoteEntry?.directory) throw localError;
  }
  const known = new Set(local.map(entry => decodeDocumentId(entry.id).path));
  const prefix = path ? `${path}/` : "";
  const merged = [...local];
  for (const entry of remote) {
    const entryPath = prefix + entry.name;
    if (known.has(entryPath)) continue;
    known.add(entryPath);
    merged.push(toEntry(folder, entryPath, entry.size, entry.type === "directory", entry.modifiedMs, false));
  }
  return merged.sort((left, right) => left.name.localeCompare(right.name));
};

const folderHasLiveFiles = async (runtime: DocumentRuntime, folder: FolderRegistration) => {
  if (folder.storageBackend === "native" || folder.createdLocally === true) return true;
  const replica = runtime.registry?.getReplica(folder.id);
  if (!replica) return false;
  try {
    return (await (replica.publishedFiles?.() ?? replica.scan()))
      .some(info => !info.deleted && !info.invalid && !isInternalReplicaPath(info.name) &&
        [0, 1].includes(Number(info.type ?? 0)));
  } catch { return false; }
};

/** Hide empty registrations that no current authorized session offers, without deleting them. */
const providerVisibleFolders = async (runtime: DocumentRuntime) => {
  const folders = await runtime.configs.load();
  const visible: FolderRegistration[] = [];
  for (const folder of folders) {
    if (runtime.visibleFolderIds.has(folder.id)) { visible.push(folder); continue; }
    // A registered local copy must be inspected before deciding it is empty.
    if (folder.downloads === true && !folder.browseOnly) {
      await ensureFolderOpen(runtime, folder.id).catch(() => undefined);
    }
    if (await folderHasLiveFiles(runtime, folder)) visible.push(folder);
  }
  return visible;
};

const setVisibleFoldersAction = (runtime: DocumentRuntime, ids: string[]) => {
  if (!Array.isArray(ids) || ids.length > 10000 ||
    ids.some(id => typeof id !== "string" || !id || id.length > 512) ||
    new Set(ids).size !== ids.length) throw new Error("Invalid visible folder IDs.");
  runtime.visibleFolderIds = new Set(ids);
};

const providerStatAction = async (runtime: DocumentRuntime, id: string) => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  if (isProviderRoot(id)) {
    const root = providerRootsAction().find(value => value.documentId === id)!;
    return { id, name: root.title, size: 0, directory: true, modifiedMs: 0 };
  }
  const { scope, canonical } = parseProviderId(id);
  if (canonical.includes("/")) await ensureProviderFolderOpen(runtime, decodeDocumentId(canonical).folderId);
  let entry: Awaited<ReturnType<typeof statById>>;
  try { entry = await statById(runtime, canonical); }
  catch (error) {
    const decoded = decodeDocumentId(canonical);
    const folder = runtime.registry?.getState().find(value => value.id === decoded.folderId);
    const remote = folder && decoded.path ? await remoteStat(runtime, folder, decoded.path).catch(() => null) : null;
    if (!remote) throw error;
    entry = remote;
  }
  if (scope === "local" && !entry.directory && entry.available !== true) {
    // The Local root never pretends a remote-only entry is a local file.
    throw new Error("Document is not available on this device.");
  }
  if (await isProviderStale(runtime, canonical) && !hasStalePreviewGrant(runtime, canonical)) {
    throw new Error("Document is stale. Update it in Syncpeer.");
  }
  return { ...entry, id: scopedProviderId(canonical, scope) };
};

const providerListAction = async (runtime: DocumentRuntime, id: string) => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  if (isProviderRoot(id)) {
    const folders = (await providerVisibleFolders(runtime)).map(folder => toEntry(folder, "", 0, true, 0,
      folderHasLocalContent(folder)));
    const scoped = folders.map(entry => ({ ...entry,
      id: scopedProviderId(entry.id, id === LOCAL_ROOT_DOCUMENT_ID ? "local" : "all") }));
    return id === LOCAL_ROOT_DOCUMENT_ID ? scoped.filter(entry => entry.available === true) : scoped;
  }
  const { scope, canonical } = parseProviderId(id);
  await ensureProviderFolderOpen(runtime, decodeDocumentId(canonical).folderId);
  const entries = scope === "all"
    ? await providerListAllEntries(runtime, canonical)
    : await listEntriesAction(runtime, canonical);
  const scoped = entries.map(entry => ({ ...entry, id: scopedProviderId(entry.id, scope) }));
  const visible = scope === "local"
    ? scoped.filter(entry => entry.directory || entry.available === true)
    : scoped;
  const { folderId } = decodeDocumentId(canonical);
  if (!runtime.registry!.getReplica(folderId)) return visible;
  const { folder } = await resolveDocument(runtime, canonical);
  const stale = await readStaleForFolder(runtime, folder);
  return (await Promise.all(visible.map(async entry => {
    const path = decodeDocumentId(parseProviderId(entry.id).canonical).path;
    return !stale[path] || !await isProviderStale(runtime, parseProviderId(entry.id).canonical) ? entry : null;
  }))).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
};

/**
 * Open a remote-only file through the bounded preview cache. The bytes are held
 * in memory for the lifetime of the handle, so the private store is closed again
 * immediately and the released folder gains no local copy.
 */
const openProviderPreview = async (runtime: DocumentRuntime, folder: FolderRegistration,
  path: string, mode: string, canonical: string) => {
  if (mode !== "r") throw new Error("Download this file in Syncpeer before editing it here.");
  const fetchRemote = runtime.options.fetchRemoteFile;
  if (!fetchRemote) throw new Error("This file is available remotely only. Download it in Syncpeer to open it here.");
  const password = await runtime.vault.folderPassword(folder.id);
  if (!password) throw new Error("Folder credentials are unavailable.");
  const crypto = await deriveUntrustedFolderCrypto(folder.id, password, runtime.options.kdf);
  const bytes = await runtime.options.openStorage(folder.storageId);
  try {
    await bytes.initializeReplica();
    await bytes.checkHealth();
    const stat = await remoteStat(runtime, folder, path);
    if (!stat || stat.directory) throw new Error("Document is unavailable.");
    if (stat.size > PREVIEW_MAX_BYTES) {
      throw new Error("Only files up to 8 MiB can be opened without a local copy.");
    }
    const cached = await readProviderPreview(bytes, crypto.folderKey, folder.id, path,
      { size: stat.size, modifiedMs: stat.modifiedMs });
    const content = cached?.bytes ?? await (async () => {
      const fetched = await fetchRemote(folder.id, path, PREVIEW_MAX_BYTES);
      if (fetched.length !== stat.size) throw new Error("Downloaded preview does not match the peer metadata.");
      await writeProviderPreview(bytes, { folderKey: crypto.folderKey,
        randomBytes: runtime.options.randomBytes, folderId: folder.id, path,
        modifiedMs: stat.modifiedMs, bytes: fetched });
      return fetched;
    })();
    if (runtime.handles.size >= 64) { content.fill(0); throw new Error("Too many open documents."); }
    const modifiedMs = stat.modifiedMs;
    const handle: DocumentHandle = { documentId: canonical, dirty: false, reader: {
      size: content.length,
      fileInfo: { name: path, type: 0, size: content.length, blocks: [],
        modified_s: Math.floor(modifiedMs / 1000), modified_ns: 0, version: { counters: [] } },
      readRange: async (offset: number, length: number) => {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
          offset + length > content.length) throw new Error("Invalid document range.");
        return content.slice(offset, offset + length);
      },
    } };
    const idNumber = ++runtime.nextHandle;
    runtime.handles.set(idNumber, handle);
    return idNumber;
  } finally {
    crypto.folderKey.fill(0);
    await bytes.close().catch(() => undefined);
  }
};

const providerOpenAction = async (runtime: DocumentRuntime, id: string, mode: string) => {
  const { scope, canonical } = parseProviderId(id);
  const { folderId, path } = decodeDocumentId(canonical);
  await ensureProviderFolderOpen(runtime, folderId);
  const local = await statById(runtime, canonical).catch(() => null);
  if (scope === "local" && (!local || (!local.directory && local.available !== true))) {
    throw new Error("Document is not available on this device.");
  }
  if (path && (!local || local.available !== true)) {
    const folder = runtime.registry?.getState().find(value => value.id === folderId);
    if (!folder || local?.directory) throw new Error("Document is unavailable.");
    // Remote-only preview: fetched bytes go into the bounded encrypted preview
    // cache, never into a re-attached local copy and never into favorites.
    return openProviderPreview(runtime, folder, path, mode, canonical);
  }
  if (await isProviderStale(runtime, canonical)) {
    if (mode !== "r" || !hasStalePreviewGrant(runtime, canonical)) {
      throw new Error("Document is stale. Update it in Syncpeer.");
    }
    runtime.stalePreviewGrants.delete(canonical);
  }
  return openHandleAction(runtime, canonical, mode);
};


const listRemoteFolderRoot = async (
  runtime: DocumentRuntime,
  folder: FolderRegistration,
  path: string,
) => {
  const remote = runtime.options.remoteDirectory;
  if (!remote) return [];
  const prefix = path ? `${path}/` : "";
  return (await remote(folder.id, path)).map(entry => toEntry(folder, prefix + entry.name,
    entry.size, entry.type === "directory", entry.modifiedMs, false));
};

const listEntriesAction = async (runtime: DocumentRuntime, id: string) => {
  if (id === ALL_ROOT_DOCUMENT_ID) {
    return (await runtime.configs.load()).map(folder => toEntry(folder, "", 0, true, 0,
      folderHasLocalContent(folder)));
  }
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  const decoded = decodeDocumentId(id);
  const root = runtime.registry!.getState().find(folder => folder.id === decoded.folderId);
  if (root && !runtime.registry!.getReplica(root.id)) {
    // Browse-only or credential-less folders stay metadata-only; opening local bytes
    // is only safe when the device owns a folder credential.
    if (root.browseOnly || !await runtime.vault.folderPassword(root.id)) {
      return listRemoteFolderRoot(runtime, root, decoded.path);
    }
    await ensureFolderOpen(runtime, root.id);
    const current = runtime.registry!.getState().find(value => value.id === root.id);
    if (!runtime.registry!.getReplica(root.id) && (current?.error || current?.caseCollision?.length)) {
      return listRemoteFolderRoot(runtime, root, decoded.path);
    }
  }
  const { folder, path, replica } = await resolveDocument(runtime, id);
  if (!(await documentStat(runtime, id)).directory) throw new Error("Document is not a directory.");
  const prefix = path ? path + "/" : "";
  return (await (replica.publishedFiles?.() ?? replica.scan())).filter(file => !file.deleted && !file.invalid && [0, 1].includes(Number(file.type ?? 0)) &&
    file.name.startsWith(prefix) && !file.name.slice(prefix.length).includes("/") && file.name !== path)
    .map(file => toEntry(folder, file.name, Number(file.size ?? 0), file.type === 1,
      Number(file.modified_s ?? 0) * 1000,
      // An evicted or withheld file is remote-only; native content is always local.
      folder.storageBackend === "native" ? true : !file.invalid));
};

const createEntryAction = async (
  runtime: DocumentRuntime,
  parentId: string,
  name: string,
  directory: boolean,
) => {
  assertReplicaPath(name); if (name.includes("/")) throw new Error("Expected one document name.");
  const parent = await resolveDocument(runtime, parentId), path = parent.path ? parent.path + "/" + name : name;
  if (!(await documentStat(runtime, parentId)).directory) throw new Error("Parent is not a directory.");
  const previous = (await parent.replica.scan()).find(info => info.name === path);
  if (previous && !previous.deleted) throw new Error("A document with that name already exists.");
  await parent.replica.edit!({ folderId: parent.folder.id, path, modifiedMs: Date.now(),
    expectedVersion: previous?.version ?? null,
    ...(directory ? { method: "mkdir" as const } : { method: "write" as const,
      source: { size: 0, readRange: async () => new Uint8Array() } }) });
  return documentStat(runtime, encodeDocumentId(parent.folder.id, path));
};

const assertDownloadRequest = (
  runtime: DocumentRuntime,
  size: number,
  modifiedMs: number,
  path: string,
): void => {
  if (runtime.vault.status().phase !== "unlocked") throw new Error("Document vault is locked.");
  if (runtime.handles.size >= 64) throw new Error("Too many open documents.");
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(modifiedMs) || modifiedMs < 0) {
    throw new Error("Invalid download metadata.");
  }
  assertReplicaPath(path);
};

const assertExpectedLocalHash = async (
  replica: LocalFolderReplica,
  path: string,
  expectedLocalHash: string | null,
): Promise<void> => {
  const current = (await replica.scan()).find(info => info.name === path && !info.deleted && !info.invalid);
  if (expectedLocalHash === null) {
    if (current) throw new Error("Local document changed before download began.");
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(expectedLocalHash) || !current) {
    throw new Error("Local document changed before download began.");
  }
  if (await hashReplicaFile(replica, path) !== expectedLocalHash) {
    throw new Error("Local document changed before download began.");
  }
};

const ensureDownloadParents = async (
  replica: LocalFolderReplica,
  folderId: string,
  path: string,
  modifiedMs: number,
): Promise<void> => {
  const parts = path.split("/");
  for (let count = 1; count < parts.length; count++) {
    const parent = parts.slice(0, count).join("/");
    const old = (await replica.scan()).find(info => info.name === parent);
    if (!old || old.deleted) await replica.edit!({ method: "mkdir", folderId, path: parent,
      expectedVersion: old?.version ?? null, modifiedMs });
    else if (old.type !== 1) throw new Error("Download parent is not a directory.");
  }
};

const openExistingReader = async (
  replica: LocalFolderReplica,
  path: string,
  writer: DocumentDraft,
): Promise<ReplicaFileSource | undefined> => {
  const old = (await replica.scan()).find(info => info.name === path && !info.deleted && !info.invalid);
  if (!old) return undefined;
  try { return await createReplicaFileSource(replica, path); }
  catch (error) { await writer.discard(); throw error; }
};

const beginDownloadAction = async (
  runtime: DocumentRuntime,
  folderId: string,
  path: string,
  size: number,
  modifiedMs: number,
  expectedLocalHash: string | null | undefined,
  metadata: DownloadMetadata,
): Promise<number> => {
  assertDownloadRequest(runtime, size, modifiedMs, path);
  if (metadata.blocks) validateBlockPlan(metadata.blocks, size);
  const folder = runtime.registry?.getState().find(folder => folder.id === folderId);
  if (!folder) throw new Error("Document folder is unavailable.");
  const documentId = encodeDocumentId(folder.id, path);
  const file = await resolveDocument(runtime, documentId);
  const existing = (await file.replica.scan()).find(info => info.name === path && !info.deleted);
  if (existing && [...runtime.handles.values()].some(handle =>
    handle.documentId === documentId && handle.writer)) {
    throw new Error("Local document has an open writer. Close it before replacing the download.");
  }
  if (existing && !existing.invalid && expectedLocalHash === undefined) {
    const baseline = await loadDocumentBaseline(file.bytes, runtime.folderKeys.get(folder.storageId)!, path);
    if (!baseline?.versionKey || baseline.localDeletion ||
        baseline.versionKey !== versionVectorKey(existing.version ?? {})) {
      throw new Error("Local edits are not synchronized. Preserve them before downloading a replacement.");
    }
  }
  if (expectedLocalHash !== undefined) await assertExpectedLocalHash(file.replica, path, expectedLocalHash);
  await ensureDownloadParents(file.replica, folderId, path, modifiedMs);
  const writer = await openDocumentDownloadDraft(file.bytes, { folderId, path,
    replica: file.replica, folderKey: runtime.folderKeys.get(folder.storageId)!, randomBytes: runtime.options.randomBytes,
    download: { folderId, path, sizeBytes: size, modifiedMs, encrypted: metadata.encrypted,
      ...(metadata.sourceDeviceId ? { sourceDeviceId: metadata.sourceDeviceId } : {}),
      ...(metadata.contentId ? { contentId: metadata.contentId } : {}),
      ...(metadata.blocks ? { blocks: metadata.blocks } : {}) } });
  const reader = await openExistingReader(file.replica, path, writer);
  const id = ++runtime.nextHandle;
  runtime.handles.set(id, { documentId, writer, reader, dirty: true,
    download: { size, modifiedMs, ranges: writer.downloadRanges(),
      ...(metadata.contentId ? { remoteFingerprint: metadata.contentId } : {}) } });
  return id;
};

const downloadRangesAction = async (runtime: DocumentRuntime, id: number) => {
  const value = requireHandle(runtime, id);
  if (!value.download) throw new Error("Not a download handle.");
  return value.download.ranges.map(range => ({ offset: range.offset, size: range.end - range.offset }));
};

const suspendDownloadAction = async (runtime: DocumentRuntime, id: number): Promise<void> => {
  const value = requireHandle(runtime, id);
  if (!value.download || !value.writer) throw new Error("Not a download handle.");
  runtime.handles.delete(id);
  await value.writer.close();
};

const finishDownloadAction = async (runtime: DocumentRuntime, id: number): Promise<void> => {
  const value = requireHandle(runtime, id), download = value.download;
  if (!download || !value.writer) throw new Error("Not a download handle.");
  if (await value.writer.size() !== download.size || (download.size &&
    (download.ranges.length !== 1 || download.ranges[0].offset !== 0 || download.ranges[0].end !== download.size))) {
    throw new Error("Download is incomplete.");
  }
  const file = await resolveDocument(runtime, value.documentId);
  const digest = await value.writer.flush(false, download.modifiedMs);
  if (!(digest instanceof Uint8Array) || digest.length !== 32) throw new Error("Download digest is unavailable.");
  const hash = [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const published = (await (file.replica.publishedFiles?.() ?? file.replica.scan())).find(info => info.name === file.path && !info.deleted);
  if (!published) throw new Error("Downloaded document was not published.");
  await saveDocumentBaseline(file.bytes, { path: file.path, folderKey: runtime.folderKeys.get(file.folder.storageId)!,
    randomBytes: runtime.options.randomBytes, baseline: { hash, sizeBytes: download.size, modifiedMs: download.modifiedMs,
      versionKey: versionVectorKey(published.version ?? {}),
      ...(download.remoteFingerprint ? { remoteFingerprint: download.remoteFingerprint } : {}) } });
  await updateStaleForFolder(runtime, file.folder, current => {
    const next = { ...current }; delete next[file.path]; return next;
  });
  await value.writer.close();
  runtime.handles.delete(id);
  // Service-owned downloads bypass dispatchDocumentCommand; notify SAF here.
  try { void Promise.resolve(runtime.options.onDocumentChange?.()).catch(() => undefined); }
  catch { /* Notification failure cannot undo a committed document. */ }
};
const setSyncBaselineAction = async (
  runtime: DocumentRuntime,
  id: string,
  baseline: NonNullable<CachedFileRecord["syncBaseline"]>,
): Promise<void> => {
  const file = await resolveDocument(runtime, id);
  await saveDocumentBaseline(file.bytes, { path: file.path, folderKey: runtime.folderKeys.get(file.folder.storageId)!,
    randomBytes: runtime.options.randomBytes, baseline });
};

const clearSyncBaselineAction = async (runtime: DocumentRuntime, id: string): Promise<void> => {
  const file = await resolveDocument(runtime, id);
  await deleteDocumentBaseline(file.bytes, file.path, runtime.folderKeys.get(file.folder.storageId)!);
};

const loadSyncBaselineAction = async (
  runtime: DocumentRuntime,
  id: string,
): Promise<NonNullable<CachedFileRecord["syncBaseline"]> | undefined> => {
  const file = await resolveDocument(runtime, id);
  return loadDocumentBaseline(file.bytes, runtime.folderKeys.get(file.folder.storageId)!, file.path);
};

const digestHandleAction = async (runtime: DocumentRuntime, id: number): Promise<string> => {
  const value = requireHandle(runtime, id);
  if (!value.writer) throw new Error("Not a writable document.");
  return [...await value.writer.digest()].map(byte => byte.toString(16).padStart(2, "0")).join("");
};

const digestRangesAction = async (
  runtime: DocumentRuntime,
  id: number,
  source: "cached" | "partial",
  ranges: readonly { offset: number; size: number }[],
) => {
  assertRanges(ranges);
  const value = requireHandle(runtime, id), file = source === "cached" ? value.reader : value.writer;
  if (!file) return [];
  const size = typeof file.size === "number" ? file.size : await file.size();
  const results: Array<{ offset: number; size: number; hash: Uint8Array }> = [];
  for (const range of ranges) {
    if (range.offset + range.size > size) continue;
    const hash = sha256.create();
    for (let done = 0; done < range.size; done += 131072) {
      const data = await file.readRange(range.offset + done, Math.min(131072, range.size - done));
      try { hash.update(data); } finally { data.fill(0); }
    }
    results.push({ ...range, hash: hash.digest() });
  }
  return results;
};

const copyRangesAction = async (
  runtime: DocumentRuntime,
  id: number,
  ranges: readonly { offset: number; size: number }[],
): Promise<void> => {
  assertRanges(ranges);
  const value = requireHandle(runtime, id);
  if (!value.download || !value.reader) throw new Error("Cached source is unavailable.");
  for (const range of ranges) {
    if (range.offset + range.size > value.reader.size) throw new Error("Cached range is unavailable.");
    for (let done = 0; done < range.size; done += 131072) {
      const data = await value.reader.readRange(range.offset + done, Math.min(131072, range.size - done));
      try { await writeToHandle(runtime, id, range.offset + done, data); } finally { data.fill(0); }
    }
  }
};

const openHandleAction = async (runtime: DocumentRuntime, id: string, mode: string): Promise<number> => {
  if (runtime.handles.size >= 64) throw new Error("Too many open documents.");
  if (!["r", "w", "wt", "wa", "rw", "rwt"].includes(mode)) throw new Error("Unsupported document mode.");
  const file = await resolveDocument(runtime, id);
  if ((await documentStat(runtime, id)).directory) throw new Error("Cannot open a directory.");
  const value: DocumentHandle = { documentId: id, dirty: false, append: mode === "wa" };
  if (mode === "r") value.reader = await createReplicaFileSource(file.replica, file.path, true);
  else {
    value.dirty = ["w", "wt", "rwt"].includes(mode);
    value.writer = await openWritableDraft(runtime, id, value.dirty);
  }
  if (mode === "r") {
    // Access timestamps are advisory. Always serialize the update with mutations,
    // even if a concurrent read outlasts the original download operation.
    void runQueued(runtime, async () => {
      if (runtime.vault.status().phase === "unlocked" && runtime.storage.get(file.folder.storageId) === file.bytes)
        await touchCachedFile(runtime, file.folder, file.path);
    }).catch(() => undefined);
  }
  if (runtime.handles.size >= 64) {
    await value.writer?.close();
    throw new Error("Too many open documents.");
  }
  const idNumber = ++runtime.nextHandle; runtime.handles.set(idNumber, value); return idNumber;
};

const flushHandleAction = async (runtime: DocumentRuntime, id: number): Promise<void> => {
  const value = requireHandle(runtime, id); if (!value.writer || !value.dirty) return;
  if (value.download) throw new Error("Use download completion to publish this handle.");
  try {
    await value.writer.flush(); value.dirty = false;
  } catch (error) {
    runtime.handles.delete(id);
    await value.writer.close();
    runtime.recoveryIssues.set((await resolveDocument(runtime, value.documentId)).folder.storageId,
      ["An encrypted edit needs recovery. Lock and unlock the vault to recover it; its data has been retained."]);
    throw error;
  }
};

const releaseHandleAction = async (runtime: DocumentRuntime, id: number, abort = false): Promise<void> => {
  const value = requireHandle(runtime, id); runtime.handles.delete(id);
  if (abort || value.download) { await value.writer?.discard(); return; }
  try { if (value.dirty) await value.writer!.flush(); }
  catch (error) {
    runtime.recoveryIssues.set((await resolveDocument(runtime, value.documentId)).folder.storageId,
      ["An encrypted edit needs recovery. Lock and unlock the vault to recover it; its data has been retained."]);
    throw error;
  }
  finally { await value.writer?.close(); }
};

const collectVersion = async (
  runtime: DocumentRuntime,
  storageId: string,
  path: string,
  versionId: string,
  versions: Array<{ id: string; modifiedMs: number; sizeBytes: number }>,
): Promise<void> => {
  try {
    const archived = await openArchivedSource(runtime, storageId, path, versionId);
    try {
      versions.push({ id: versionId,
        modifiedMs: Number(archived.metadata.fileInfo.modified_s ?? 0) * 1000 +
          Number(archived.metadata.fileInfo.modified_ns ?? 0) / 1000000,
        sizeBytes: Number(archived.metadata.fileInfo.size ?? 0) });
    } finally { archived.metadata.fileKey.fill(0); }
  } catch (error) {
    if (!(error instanceof Error && /unavailable/.test(error.message))) throw error;
  }
};

const listVersionsAction = async (runtime: DocumentRuntime, id: string) => {
  const { folder, path } = await resolveDocument(runtime, id);
  if (!path) throw new Error("Choose a file to view its versions.");
  // Native folders archive plaintext versions in their own content root.
  const archive = folder.storageBackend === "native"
    ? runtime.content.get(folder.storageId)!
    : runtime.storage.get(folder.storageId)!;
  // An unused version archive is not created until the first archived edit.
  if (!await archive.stat(".stversions")) return [];
  const roots = await archive.listDirectory(".stversions");
  const versions: Array<{ id: string; modifiedMs: number; sizeBytes: number }> = [];
  for (const root of roots) {
    if (root.type !== "directory" || !/^(?:\d{13}-)?[a-f0-9]{32}$/.test(root.path.slice(".stversions/".length))) continue;
    const versionId = root.path.slice(".stversions/".length);
    if (folder.storageBackend === "native") {
      const stat = await archive.stat(`${root.path}/${path}`);
      if (!stat || stat.type !== "file") continue;
      versions.push({ id: versionId, modifiedMs: versionTime(root.path) ?? stat.modifiedMs, sizeBytes: stat.size });
      continue;
    }
    await collectVersion(runtime, folder.storageId, path, versionId, versions);
  }
  return versions.sort((left, right) => right.modifiedMs - left.modifiedMs);
};

const versionResultOf = (info: { modified_s?: number; modified_ns?: number; size?: number }) => ({
  modifiedMs: Number(info.modified_s ?? 0) * 1000 + Number(info.modified_ns ?? 0) / 1000000,
  sizeBytes: Number(info.size ?? 0),
});

const restoreVersionAction = async (runtime: DocumentRuntime, id: string, versionId: string) => {
  const { folder, replica, path } = await resolveDocument(runtime, id);
  if (!path) throw new Error("Choose a file to restore.");
  if (!/^(?:\d{13}-)?[a-f0-9]{32}$/.test(versionId)) throw new Error("Invalid document version.");
  const current = (await replica.scan()).find(file => file.name === path);
  const restore = (source: { size: number; readRange: (offset: number, size: number) => Promise<Uint8Array> }) =>
    replica.edit!({ method: "write", folderId: folder.id, path,
      expectedVersion: current?.version ?? null, modifiedMs: Date.now(), source });
  if (folder.storageBackend === "native") {
    const content = runtime.content.get(folder.storageId)!;
    const archivePath = `.stversions/${versionId}/${path}`;
    const stat = await content.stat(archivePath);
    if (!stat || stat.type !== "file") throw new Error("Document version is unavailable.");
    return versionResultOf(await restore({ size: stat.size,
      readRange: (offset, size) => content.readRange(archivePath, offset, size) }));
  }
  const archived = await openArchivedSource(runtime, folder.storageId, path, versionId);
  try {
    return versionResultOf(await restore({ size: Number(archived.metadata.fileInfo.size ?? 0),
      readRange: (offset, size) => readEncryptedDiskRange(archived.source, archived.metadata, offset, size) }));
  } finally { archived.metadata.fileKey.fill(0); }
};

const collectCacheCandidates = async (
  runtime: DocumentRuntime,
  settings: Awaited<ReturnType<Vault["profileSettings"]>>,
  folder: FolderRegistration,
  candidates: CacheCandidate[],
): Promise<void> => {
  await ensureFolderOpen(runtime, folder.id);
  const replica = runtime.registry!.getReplica(folder.id)!;
  const bytes = runtime.storage.get(folder.storageId)!, key = runtime.folderKeys.get(folder.storageId)!;
  const access = await loadCacheAccess(bytes, key);
  const openDocuments = new Set([...runtime.handles.values()].map(handle => handle.documentId));
  const folderSettings = settings.folders[folder.id] ?? defaultFolderSettings();
  for (const info of await replica.scan()) {
    if (info.deleted || info.invalid || Number(info.type ?? 0) !== 0 || isInternalReplicaPath(info.name)) continue;
    const baseline = await loadDocumentBaseline(bytes, key, info.name);
    const selected = classifyFavoritePath({ folderId: folder.id, path: info.name, kind: "file" },
      folderSyncSelection(folder.id, folderSettings, folder.storageBackend),
      folderSettings.exclusions, folderSettings.ignorePatterns);
    const sameSize = baseline !== undefined && baseline.sizeBytes === Number(info.size ?? 0);
    const unchanged = sameSize && !baseline!.localDeletion && (baseline!.versionKey !== undefined
      ? baseline!.versionKey === versionVectorKey(info.version ?? {})
      : await hashReplicaFile(replica, info.name) === baseline!.hash);
    candidates.push({ key: cachedFileKey(folder.id, info.name), folder, path: info.name,
      sizeBytes: Number(info.size ?? 0), lastAccessedMs: access[info.name] ??
        Number(info.modified_s ?? 0) * 1000,
      protected: openDocuments.has(encodeDocumentId(folder.id, info.name)) ||
        selected.status === "favorite" || !unchanged });
  }
};
/** Withdraw authenticated disposable bytes; never send a causal delete. */
const evictCacheCandidate = async (runtime: DocumentRuntime, candidate: CacheCandidate) => {
  if (candidate.protected) throw new Error("Cached document is protected from eviction.");
  const replica = runtime.registry!.getReplica(candidate.folder.id)!;
  if (!replica.evictCachedFile) throw new Error("Local-only cache eviction is unavailable.");
  const current = (await replica.scan()).find(info =>
    info.name === candidate.path && !info.deleted && !info.invalid && Number(info.type ?? 0) === 0);
  if (!current?.version?.counters?.length) throw new Error("Cached document changed before eviction.");
  if ([...runtime.handles.values()].some(handle => handle.documentId === encodeDocumentId(candidate.folder.id, candidate.path))) {
    throw new Error("Close the document before clearing its cache.");
  }
  const changed = await replica.evictCachedFile(candidate.path, current.version);
  if (changed) {
    await clearSyncBaselineAction(runtime, encodeDocumentId(candidate.folder.id, candidate.path));
    await updateStaleForFolder(runtime, candidate.folder, value => {
      const next = { ...value };
      delete next[candidate.path];
      return next;
    });
  }
  return changed;
};

const enforceCacheQuotaAction = async (runtime: DocumentRuntime,
  preserve?: { folderId: string; path: string }) => {
  if (runtime.vault.status().phase !== "unlocked" || !runtime.registry) {
    throw new Error("Document vault is locked.");
  }
  const settings = await effectiveProfileSettings(runtime);
  const quotaBytes = cacheQuotaBytes(await runtime.options.availableBytes(), settings.profile.cache);
  const candidates: CacheCandidate[] = [];
  for (const folder of runtime.registry.getState().filter(value => value.downloads)) {
    await collectCacheCandidates(runtime, settings, folder, candidates);
  }
  const evicted: string[] = [];
  if (preserve) assertReplicaPath(preserve.path);
  const planned = planCacheEvictions(candidates.map(candidate =>
    preserve?.folderId === candidate.folder.id && preserve.path === candidate.path
      ? { ...candidate, protected: true } : candidate), quotaBytes);
  for (const key of planned) {
    const candidate = candidates.find(value => value.key === key)!;
    if (await evictCacheCandidate(runtime, candidate)) evicted.push(key);
  }
  const evictedBytes = candidates.filter(value => evicted.includes(value.key))
    .reduce((total, value) => total + value.sizeBytes, 0);
  return { quotaBytes,
    cachedBytes: candidates.reduce((total, value) => total + value.sizeBytes, 0) - evictedBytes,
    protectedBytes: candidates.filter(value => value.protected).reduce((total, value) => total + value.sizeBytes, 0),
    evicted };
};

const clearDisposableDownloadsAction = async (runtime: DocumentRuntime) => {
  if (runtime.vault.status().phase !== "unlocked" || !runtime.registry) {
    throw new Error("Document vault is locked.");
  }
  const settings = await effectiveProfileSettings(runtime), candidates: CacheCandidate[] = [];
  for (const folder of runtime.registry.getState().filter(value => value.downloads)) {
    await collectCacheCandidates(runtime, settings, folder, candidates);
  }
  let removed = 0;
  for (const candidate of candidates) {
    if (!candidate.protected && await evictCacheCandidate(runtime, candidate)) removed++;
  }
  return { removed, preserved: candidates.length - removed };
};

/** User-requested cache removal is not a synced file deletion. */
const discardCachedFileAction = async (runtime: DocumentRuntime, id: string) => {
  const { folder, path } = await resolveDocument(runtime, id);
  if (!path || !folder.downloads) throw new Error("Choose an attached download.");
  const candidates: CacheCandidate[] = [];
  await collectCacheCandidates(runtime, await effectiveProfileSettings(runtime), folder, candidates);
  const candidate = candidates.find(value => value.path === path);
  if (!candidate) return false;
  if (candidate.protected) throw new Error("Close the document, remove its favorite selection, and synchronize local edits before discarding the download.");
  return evictCacheCandidate(runtime, candidate);
};


const createLifecycleActions = (runtime: DocumentRuntime) => ({
  initialize: () => runQueued(runtime, () => initializeFilesystem(runtime)),
  status: () => runQueued(runtime, async () => {
    await refreshSharedFolderCredentialsIfChanged(runtime);
    return documentStatus(runtime);
  }, "status"),
  // Cache ownership reads are frequent during startup and transfer reconciliation.
  // Use the already-validated, in-memory registry instead of decrypting the
  // vault and probing the filesystem for every read-only lookup.
  cacheRegistrations: () => runPublishedRead(runtime, async () => {
    const vault = runtime.vault.status();
    const folders = vault.phase !== "unlocked" ? [] : runtime.registry?.getState().map(
      ({ id, label, storageId, downloads, browseOnly, createdLocally, storageBackend }) => ({
        id, label, storageId,
        ...(storageBackend === "native" ? { storageBackend } : {}),
        ...(downloads ? { downloads: true } : {}),
        ...(browseOnly ? { browseOnly: true } : {}),
        ...(createdLocally ? { createdLocally: true } : {}),
      })) ?? [];
    return { vault, folders };
  }, "cacheRegistrations"),
  close: () => closeFilesystem(runtime),
});

const sharedSettingsContext = async (runtime: DocumentRuntime, requireActive = false) => {
  const membership = await reconcileSpaceDeviceMembership(runtime);
  if (!membership || !runtime.settingsFolder) throw new Error("Trusted personal-space settings are unavailable.");
  if (requireActive && (!membership.localDeviceId || !membership.devices.some(device =>
    device.id === membership.localDeviceId && device.state === "active"))) {
    throw new Error("An active enrolled device is required to change shared settings.");
  }
  const journal = createPersonalSpaceSettingsJournal(runtime.settingsFolder.replica, runtime.settingsFolder.id);
  const changes = await journal.load();
  const result = await materializePersonalSpaceSettings(crypto.subtle, membership.trust, changes);
  return { membership, journal, changes, result };
};

const sharedSessionConfigurationKey = (
  context: Awaited<ReturnType<typeof sharedSettingsContext>>,
) => {
  const devices = context.membership.devices.map(device => ({
    id: device.id,
    syncthingId: device.syncthingId,
    state: device.state,
    retiredSyncthingIds: [...device.retiredSyncthingIds ?? []].sort(),
  })).sort((left, right) => left.id.localeCompare(right.id));
  const settings = context.result.settings;
  if (!settings) return JSON.stringify({
    localDeviceId: context.membership.localDeviceId,
    devices,
    folders: null,
  });
  const localDeviceId = context.membership.localDeviceId;
  const folders = Object.entries(settings.folders)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, folder]) => ({
      id,
      shareTargets: folder.shareTargets
        .map(target => target.kind === "personal-space"
          ? "personal-space"
          : `device:${target.syncthingId}`)
        .sort(),
      localSelection: localDeviceId ? folder.devices[localDeviceId] ?? null : null,
    }));
  return JSON.stringify({ localDeviceId, devices, folders });
};

const syncSharedFolderCredentials = async (runtime: DocumentRuntime,
  context: Awaited<ReturnType<typeof sharedSettingsContext>>) => {
  if (!context.result.settings) return false;
  let changed = false;
  for (const [id, folder] of Object.entries(context.result.settings.folders)) {
    if (!folder.credential) continue;
    const existing = await runtime.vault.folderPassword(id);
    if (existing && existing !== folder.credential.password) {
      throw new Error("A shared folder credential conflicts with this device's existing folder; no data was replaced.");
    }
    if (existing !== null && runtime.registry?.getState().some(value => value.id === id)) continue;
    await registerFolderAction(runtime, { id, ...folder.credential }, false);
    changed = true;
  }
  return changed;
};

const refreshSharedFolderCredentialsIfChanged = async (runtime: DocumentRuntime) => {
  if (runtime.closed || runtime.vault.status().phase !== "unlocked" || !runtime.settingsFolder ||
    runtime.settingsRevision === runtime.refreshedSettingsRevision) return false;
  const revision = runtime.settingsRevision;
  if (!await runtime.vault.spaceDeviceMembership()) return false;
  try { runtime.options.onDiagnostic?.("document.settings_refresh.started"); }
  catch { /* Diagnostics must not interrupt storage. */ }
  const context = await sharedSettingsContext(runtime);
  try { runtime.options.onDiagnostic?.("document.settings_refresh.context_ready"); }
  catch { /* Diagnostics must not interrupt storage. */ }
  const changed = await syncSharedFolderCredentials(runtime, context);
  try { runtime.options.onDiagnostic?.("document.settings_refresh.credentials_ready", { changed }); }
  catch { /* Diagnostics must not interrupt storage. */ }
  const receivedRevisionReady = runtime.pendingReceivedSettingsRevision >= 0 &&
    runtime.pendingReceivedSettingsRevision <= revision;
  const nextSessionConfigurationKey = sharedSessionConfigurationKey(context);
  // Materialization can already include a receive newer than the revision
  // captured above. Notify for its effective change before storing the key;
  // only clearing the pending receive must wait for that revision's refresh.
  const receivedSessionChange = runtime.pendingReceivedSettingsRevision >= 0 &&
    runtime.sharedSessionConfigurationKey !== undefined &&
    runtime.sharedSessionConfigurationKey !== nextSessionConfigurationKey;
  runtime.sharedSessionConfigurationKey = nextSessionConfigurationKey;
  runtime.refreshedSettingsRevision = revision;
  if (changed || receivedSessionChange) runtime.options.onSessionConfigurationChange?.();
  if (receivedRevisionReady) runtime.pendingReceivedSettingsRevision = -1;
  try { runtime.options.onDiagnostic?.("document.settings_refresh.completed", { receivedSessionChange }); }
  catch { /* Diagnostics must not interrupt storage. */ }
  return true;
};

const queueSharedSettingsRefresh = (runtime: DocumentRuntime) => {
  if (runtime.settingsRefreshQueued || runtime.closed) return;
  runtime.settingsRefreshQueued = true;
  queueMicrotask(() => {
    if (runtime.closed || runtime.vault.status().phase !== "unlocked") {
      runtime.settingsRefreshQueued = false;
      return;
    }
    void runQueued(runtime, () => refreshSharedFolderCredentialsIfChanged(runtime), "settingsRefresh").then(() => {
      runtime.settingsRefreshQueued = false;
      if (runtime.settingsRevision !== runtime.refreshedSettingsRevision) {
        queueSharedSettingsRefresh(runtime);
      }
    }).catch(error => {
      runtime.settingsRefreshQueued = false;
      try { runtime.options.onDiagnostic?.("document.settings_refresh.failed", {
        message: error instanceof Error ? error.message : String(error),
      }); } catch { /* Diagnostics must not interrupt storage. */ }
    });
  });
};

const publishSharedFolderCredential = async (runtime: DocumentRuntime, id: string, label: string) => {
  if (!runtime.settingsFolder || !await runtime.vault.spaceDeviceMembership()) return;
  const context = await sharedSettingsContext(runtime, true);
  if (context.result.conflicts.length) throw new Error("Resolve shared-settings conflicts before sharing a folder.");
  const password = await runtime.vault.folderPassword(id);
  if (!password) throw new Error("Registered folder credentials are unavailable.");
  const credential = { label, password };
  const prior = context.result.settings?.folders[id]?.credential;
  if (prior) {
    if (prior.password !== password) throw new Error("A different shared folder credential already exists.");
    return;
  }
  await appendSharedEdit(runtime, context, {
    path: ["folders", id, "credential"], parents: [], value: credential,
  });
};

type ReleaseRequest = { mode: "dangerous"; confirmedText: string } |
  { mode: "safe"; sessions: readonly Pick<SyncpeerSessionHandle, "remoteDeviceId" | "remoteFs" | "isClosed">[] };

const observeOnlineHolders = async (runtime: DocumentRuntime, folderId: string,
  policy: FolderRetentionPolicy, context: Awaited<ReturnType<typeof sharedSettingsContext>>,
  sessions: Extract<ReleaseRequest, { mode: "safe" }>["sessions"], manifestDigest: string) => {
  const observations: Array<{ holderId: string; session: typeof sessions[number];
    completion: Awaited<ReturnType<Vault["signReplicaCompletion"]>> }> = [];
  const failures: string[] = [];
  for (const holder of policy.holders.filter(value => value.id !== context.membership.localDeviceId)) {
    const peerId = holder.kind === "syncpeer"
      ? context.membership.devices.find(device => device.id === holder.id && device.state === "active")?.syncthingId
      : holder.id;
    const session = peerId && sessions.find(value => !value.isClosed() && sameDeviceId(value.remoteDeviceId, peerId));
    if (!session) { failures.push("a named holder is not connected with its authenticated identity"); continue; }
    try {
      if (await verifyRemoteReplicaManifest(session.remoteFs, folderId) !== manifestDigest || session.isClosed()) {
        failures.push("a connected holder's complete folder manifest differs from this device");
        continue;
      }
    } catch {
      failures.push("a connected holder could not provide every verified file block");
      continue;
    }
    const completedAtMs = Date.now();
    const completion = await runtime.vault.signReplicaCompletion({ folderId,
      holderId: holder.id, holderKind: holder.kind, manifestDigest,
      policyRevision: policy.revision, completedAtMs, liveUntilMs: completedAtMs + 5 * 60_000 });
    observations.push({ holderId: holder.id, session, completion });
  }
  return { observations, failures };
};

const prepareSafeRelease = async (runtime: DocumentRuntime, folderId: string,
  policy: FolderRetentionPolicy, context: Awaited<ReturnType<typeof sharedSettingsContext>>,
  replica: LocalFolderReplica | undefined, files: Awaited<ReturnType<LocalFolderReplica["scan"]>>,
  sessions: Extract<ReleaseRequest, { mode: "safe" }>["sessions"], manifestDigest: string): Promise<LocalReleaseRecord> => {
  const localId = context.membership.localDeviceId;
  if (!replica || !localId || !policy.holders.some(holder => holder.kind === "syncpeer" && holder.id === localId)) {
    throw new Error("Add this device as a complete-copy holder before a safe release.");
  }
  await verifyLocalReplicaManifest(replica, files);
  const { observations, failures } = await observeOnlineHolders(runtime, folderId, policy, context, sessions, manifestDigest);
  if (observations.filter(value => !value.session.isClosed()).length < policy.minimumCopies) {
    throw new Error(`Safe release needs more online verified complete copies: ${failures.join("; ") || "none were verified"}.`);
  }
  const current = await sharedSettingsContext(runtime, true);
  if (await verifyLocalReplicaManifest(replica, files) !== manifestDigest || !current.result.settings ||
    JSON.stringify(folderRetentionPolicyFromSettings(current.result.settings, folderId)) !== JSON.stringify(policy)) {
    throw new Error("Folder or trusted settings changed during release verification.");
  }
  const proposal = await runtime.vault.signRetentionReleaseProposal({ folderId,
    releaseHolderId: localId, policyRevision: policy.revision,
    rosterHead: policy.rosterHead, manifestDigest });
  const completions = [await runtime.vault.signReplicaCompletion({ folderId,
    holderId: localId, holderKind: "syncpeer", manifestDigest,
    policyRevision: policy.revision, completedAtMs: Date.now() }), ...observations.map(value => value.completion)];
  await authorizeReplicaRelease(crypto.subtle, { policy, currentManifestDigest: manifestDigest,
    proposal, completions, onlineHolderIds: [localId, ...observations.filter(value => !value.session.isClosed())
      .map(value => value.holderId)], trust: current.membership.trust, nowMs: Date.now() });
  return { kind: "safe", proposal, completions, decidedAtMs: Date.now() };
};

const releaseLocalCopyAction = async (runtime: DocumentRuntime, folderId: string,
  request: ReleaseRequest) => {
  if (request.mode === "dangerous" && request.confirmedText !== "RELEASE LOCAL COPY") {
    throw new Error("Type RELEASE LOCAL COPY to confirm the dangerous local release.");
  }
  const registry = requireUnlockedRegistry(runtime);
  const folder = registry.getState().find(value => value.id === folderId && value.downloads);
  if (!folder) throw new Error("This folder has no local copy to release.");
  if (folder.storageBackend === "native") {
    throw new Error("Native folders keep their files in the selected directory; local copy release does not apply.");
  }
  if ([...runtime.handles.values()].some(handle => decodeDocumentId(handle.documentId).folderId === folder.id)) {
    throw new Error("Close this folder's open documents before releasing its local copy.");
  }
  await ensureFolderOpen(runtime, folderId);
  const context = await sharedSettingsContext(runtime, true);
  const policy = context.result.settings
    ? folderRetentionPolicyFromSettings(context.result.settings, folderId)
    : defaultFolderRetentionPolicy(folderId, context.membership.trust.knownHead);
  const replica = registry.getReplica(folderId);
  let files: Awaited<ReturnType<LocalFolderReplica["scan"]>> = [];
  let manifestDigest = "unavailable";
  try {
    if (replica) {
      files = (await replica.scan()).filter(file => !isInternalReplicaPath(file.name));
      manifestDigest = folderManifestDigestFromBep(files);
    }
  } catch (error) { if (request.mode === "safe") throw error; }
  let record: LocalReleaseRecord;
  if (request.mode === "dangerous") {
    const exception = await runtime.vault.signDangerousLocalRelease({ folderId,
      policyRevision: policy.revision, rosterHead: policy.rosterHead,
      manifestDigest, createdAtMs: Date.now(), confirmedText: request.confirmedText });
    record = { kind: "dangerous", exception };
  } else record = await prepareSafeRelease(runtime, folderId, policy, context, replica, files,
    request.sessions, manifestDigest);
  await registry.commitBrowseOnlyRelease(folderId, record);
  const storage = await runtime.options.openStorage(folder.storageId);
  try { await purgePrivateReplicaContents(storage); }
  finally { await storage.close(); }
  await runtime.vault.completeLocalRelease(folderId);
  return record;
};

const appendSharedEdit = async (runtime: DocumentRuntime,
  context: Awaited<ReturnType<typeof sharedSettingsContext>>, change: Omit<PersonalSpaceChange, "id" | "deviceId">) => {
  const random = await runtime.options.randomBytes(16);
  if (random.length !== 16) throw new Error("Invalid shared setting random source.");
  const draft: PersonalSpaceChange = { id: Array.from(random, byte => byte.toString(16).padStart(2, "0")).join(""),
    deviceId: context.membership.localDeviceId!, ...change };
  const edit = await runtime.vault.signPersonalSpaceChange(draft);
  const next = await materializePersonalSpaceSettings(crypto.subtle, context.membership.trust,
    [...context.changes, edit]);
  await context.journal.append(edit);
  return next;
};

const effectiveProfileSettings = async (runtime: DocumentRuntime): Promise<SyncpeerProfileSettings> => {
  const base = await runtime.vault.profileSettings();
  if (!runtime.settingsFolder) return base;
  if (!await runtime.vault.spaceDeviceMembership()) return base;
  const { membership, result } = await sharedSettingsContext(runtime);
  if (!membership.localDeviceId || !result.settings) return base;
  const ids = new Set([...Object.keys(base.folders), ...Object.keys(result.settings.folders)]);
  const folders = Object.fromEntries([...ids].map(id => {
    const local = base.folders[id] ?? defaultFolderSettings();
    const selection = result.settings!.folders[id]?.devices[membership.localDeviceId!];
    return [id, { ...local, favorites: selection?.favorites ?? local.favorites,
      exclusions: selection?.exclusions ?? local.exclusions, sync: selection ? selection.sync : local.sync }];
  }));
  return { ...base, folders };
};

const saveEffectiveProfileSettings = async (runtime: DocumentRuntime, next: SyncpeerProfileSettings) => {
  const previous = await effectiveProfileSettings(runtime);
  // Personal Space is optional. A local-only profile must be able to save
  // its own settings without a shared settings replica or membership journal.
  const membership = runtime.settingsFolder
    ? await reconcileSpaceDeviceMembership(runtime)
    : null;
  if (membership?.localDeviceId) {
    for (const id of new Set([...Object.keys(previous.folders), ...Object.keys(next.folders)])) {
      const old = previous.folders[id] ?? defaultFolderSettings();
      const current = next.folders[id] ?? defaultFolderSettings();
      const oldSelection = { favorites: old.favorites, exclusions: old.exclusions, ...(old.sync ? { sync: old.sync } : {}) };
      const selection = { favorites: current.favorites, exclusions: current.exclusions,
        ...(current.sync ? { sync: current.sync } : {}) };
      if (JSON.stringify(selection) === JSON.stringify(oldSelection)) continue;
      const context = await sharedSettingsContext(runtime, true);
      if (context.result.conflicts.length) throw new Error("Resolve shared-settings conflicts before changing favorites.");
      const path = ["folders", id, "devices", membership.localDeviceId];
      const prior = resolvePersonalSpaceChanges(context.changes).values.find(item =>
        JSON.stringify(item.path) === JSON.stringify(path));
      await appendSharedEdit(runtime, context, { path, parents: prior?.heads ?? [], value: selection });
    }
  }
  await runtime.vault.saveProfileSettings(next);
};

const createSettingsActions = (runtime: DocumentRuntime) => ({
  connectionPasswords: () => runQueued(runtime, () => runtime.vault.connectionPasswords(), "connectionPasswords"),
  saveConnectionPasswords: (passwords: Record<string, string>) =>
    runQueued(runtime, () => runtime.vault.saveConnectionPasswords(passwords)),
  mergeConnectionPasswords: (passwords: Record<string, string>) =>
    runQueued(runtime, () => runtime.vault.mergeConnectionPasswords(passwords)),
  profileSettings: () => runQueued(runtime, () => effectiveProfileSettings(runtime), "profileSettings"),
  saveProfileSettings: (settings: Parameters<Vault["saveProfileSettings"]>[0]) =>
    runQueued(runtime, () => saveEffectiveProfileSettings(runtime, settings)),
  personalSpaceChanges: () => runQueued(runtime, () => {
    if (!runtime.settingsFolder) throw new Error("Personal-space settings storage is unavailable.");
    return createPersonalSpaceSettingsJournal(runtime.settingsFolder.replica, runtime.settingsFolder.id).load();
  }),
  sharedPersonalSpaceSettings: () => runQueued(runtime, async () => {
    return (await sharedSettingsContext(runtime)).result;
  }, "sharedPersonalSpaceSettings"),
  savePersonalSpaceSetting: (path: string[], value: unknown) => runQueued(runtime, async () => {
    const context = await sharedSettingsContext(runtime, true);
    if (context.result.conflicts.length) throw new Error("Resolve shared-settings conflicts before changing settings.");
    const prior = resolvePersonalSpaceChanges(context.changes).values.find(item =>
      JSON.stringify(item.path) === JSON.stringify(path));
    return appendSharedEdit(runtime, context, { path, parents: prior?.heads ?? [], value });
  }),
  resolvePersonalSpaceConflict: (path: string[], selectedHead: string) => runQueued(runtime, async () => {
    const context = await sharedSettingsContext(runtime, true);
    const conflict = context.result.conflicts.find(item => JSON.stringify(item.path) === JSON.stringify(path));
    const chosen = conflict?.changes.find(item => item.id === selectedHead);
    if (!conflict || !chosen) throw new Error("Selected shared-settings conflict head was not found.");
    return appendSharedEdit(runtime, context, { path, parents: conflict.heads,
      ...(chosen.deleted ? { deleted: true as const } : { value: chosen.value }) });
  }),
  appendPersonalSpaceChange: (change: PersonalSpaceChange) => runQueued(runtime, async () => {
    if (!runtime.settingsFolder) throw new Error("Personal-space settings storage is unavailable.");
    const signed = await runtime.vault.signPersonalSpaceChange(change);
    return createPersonalSpaceSettingsJournal(runtime.settingsFolder.replica, runtime.settingsFolder.id).append(signed);
  }),
  exportRecoveryBackup: (password: string) => runQueued(runtime, () => runtime.vault.exportRecoveryBackup(password)),
  exportPairingTransfer: (localSyncthingId: string, joiningDevice: OwnedSpaceDevice) => runQueued(runtime, async () => {
    const transfer = await runtime.vault.exportPairingTransfer(localSyncthingId, joiningDevice);
    await reconcileSpaceDeviceMembership(runtime);
    return transfer;
  }),
  importPairingTransfer: (transfer: Parameters<Vault["importPairingTransfer"]>[0], identity: OwnedDeviceIdentity,
    password: string, remember = true) => runQueued(runtime, () => unlockAfterVaultChange(runtime,
      () => runtime.vault.importPairingTransfer(transfer, identity, password, remember))),
  ownedDevices: () => runQueued(runtime, async () => {
    const membership = await reconcileSpaceDeviceMembership(runtime);
    return { localDeviceId: membership?.localDeviceId ?? null, devices: membership?.devices ?? [] };
  }, "ownedDevices"),
  revokeOwnedDevice: (deviceId: string) => runQueued(runtime, async () => {
    await runtime.vault.revokeOwnedDevice(deviceId);
    await reconcileSpaceDeviceMembership(runtime);
  }),
  restoreRecoveryBackup: (backup: Parameters<Vault["restoreRecoveryBackup"]>[0], recoveryPassword: string, password: string) =>
    runQueued(runtime, () => unlockAfterVaultChange(runtime, () => runtime.vault.restoreRecoveryBackup(backup, recoveryPassword, password))),
  uiState: () => runQueued(runtime, () => runtime.vault.uiState(), "uiState"),
  saveUiState: (value: unknown) => runQueued(runtime, () => runtime.vault.saveUiState(value), "saveUiState"),
  rememberFolder: (folder: { id: string; label: string }) =>
    runQueued(runtime, () => rememberFolderAction(runtime, folder)),
  // Provider visibility is in-memory bookkeeping. It must not wait behind a
  // long sync/list operation on the serialized document queue.
  setVisibleFolders: async (ids: string[]) => {
    if (runtime.closed) throw new Error("Documents are closed.");
    setVisibleFoldersAction(runtime, ids);
  },
  recoverOwnedDevice: (syncthingId: string, kit: Parameters<Vault["recoverOwnedDevice"]>[1], password: string) =>
    runQueued(runtime, async () => {
      await reconcileSpaceDeviceMembership(runtime);
      const trust = await runtime.vault.recoverOwnedDevice(syncthingId, kit, password);
      await reconcileSpaceDeviceMembership(runtime);
      return trust;
    }),
  createVault: (password: string, remember = false, localDeviceId?: string, recoveryKey?: string) => runQueued(runtime, async () => {
    return unlockAfterVaultChange(runtime,
      () => runtime.vault.create(password, remember, localDeviceId, recoveryKey));
  }),
  createLocalVault: () => runQueued(runtime, () =>
    unlockAfterVaultChange(runtime, () => runtime.vault.createDeviceProtected())),
  upgradeToPersonalSpace: (password: string, localDeviceId: string, recoveryKey: string,
    remember = true) => runQueued(runtime, () => unlockAfterVaultChange(runtime,
      () => runtime.vault.upgradeToPersonalSpace(password, localDeviceId, recoveryKey, remember))),
  unlock: (password: string) =>
    runQueued(runtime, () => unlockAfterVaultChange(runtime, () => runtime.vault.unlock(password))),
  unlockRemembered: () =>
    runQueued(runtime, () => unlockAfterVaultChange(runtime, () => runtime.vault.unlockRemembered())),
  changeMasterPassword: (password: string) =>
    runQueued(runtime, async () => { await runtime.vault.changeMasterPassword(password); return documentStatus(runtime); }),
  lock: () => runQueued(runtime, async () => { await runtime.vault.lock(); return documentStatus(runtime); }),
});

const createFolderActions = (runtime: DocumentRuntime) => ({
  releaseLocalCopy: (folderId: string, request: ReleaseRequest) =>
    runQueued(runtime, () => releaseLocalCopyAction(runtime, folderId, request)),
  localReleaseHistory: () => runQueued(runtime, () => runtime.vault.localReleaseHistory()),
  register: (folder: { id: string; label: string; password?: string; createdLocally?: boolean;
    storageBackend?: "virtual" | "native"; nativeRootId?: string; confirmInitialMerge?: boolean; browseOnly?: boolean }) =>
    runQueued(runtime, () => registerFolderAction(runtime, folder)),
  attachDownloads: (id: string) => runQueued(runtime, () => attachDownloadsAction(runtime, id)),
  nativeBulkLossPreview: (id: string) => runPublishedRead(runtime, () => nativeBulkLossPreviewAction(runtime, id)),
  folderMigrationStatus: (id: string) => runPublishedRead(runtime, () => folderMigrationStatusAction(runtime, id)),
  finalizeFolderMigration: (id: string, confirmed: boolean) =>
    runQueued(runtime, () => finalizeFolderMigrationAction(runtime, id, confirmed)),
  confirmNativeBulkLoss: (id: string) => runQueued(runtime, () => confirmNativeBulkLossAction(runtime, id)),
  migrateFolderBackend: (id: string, target: StorageTarget) =>
    runQueued(runtime, () => migrateFolderBackendAction(runtime, id, target)),
  folderConversionPreview: (id: string, nativeRootId: string, peerListing?: unknown) =>
    runQueued(runtime, () => folderConversionPreviewAction(runtime, id, nativeRootId, peerListing), "publishedRead"),
  startFolderConversion: (id: string, nativeRootId: string, planHash: string) =>
    runQueued(runtime, () => startFolderConversionAction(runtime, id, nativeRootId, planHash)),
  cancelFolderConversion: (id: string) =>
    runQueued(runtime, () => cancelFolderConversionAction(runtime, id)),
  detachDownloads: (id: string) => runQueued(runtime, () => detachDownloadsAction(runtime, id)),
  sessionSharedFolders: (remoteDeviceId: string) => {
    const queuedAt = Date.now();
    const trace = (event: string, details?: Record<string, unknown>) => {
      try { runtime.options.onDiagnostic?.(event, details); }
      catch { /* Diagnostic observers must not interrupt folder preparation. */ }
    };
    trace("document.session_folders.queued", { activeOperation: runtime.activeQueueOperation ?? "none" });
    return runQueued(runtime, async () => {
      trace("document.session_folders.queued_done", { queuedMs: Date.now() - queuedAt });
      if (!remoteDeviceId) return [];
      requireUnlockedRegistry(runtime);
      const personalSpaceFolder = await runtime.vault.personalSpaceFolder();
      if (personalSpaceFolder && runtime.settingsFolder?.id !== personalSpaceFolder.id) {
        throw new Error("Personal-space settings storage is unavailable.");
      }
      // A not-yet-enrolled vault has no space device membership even if its encrypted
      // personal-space storage already exists. Explicit root favorites can still
      // be shared with the authenticated ordinary Syncthing peer.
      const membership = await runtime.vault.spaceDeviceMembership();
      trace("document.session_folders.membership_done");
      const context = membership ? await sharedSettingsContext(runtime) : null;
      trace("document.session_folders.context_done");
      if (context) {
        await syncSharedFolderCredentials(runtime, context);
        runtime.sharedSessionConfigurationKey = sharedSessionConfigurationKey(context);
      }
      trace("document.session_folders.credentials_done");
      const registry = requireUnlockedRegistry(runtime);
      const settings = await effectiveProfileSettings(runtime);
      trace("document.session_folders.settings_done");
      const shared = context?.result.settings;
      const owned = context && settingsFolderDevices(context.membership.devices)
        .some(id => sameDeviceId(id, remoteDeviceId));
      const selected = new Set(registry.getState()
        .map(folder => [folder.id, folder.storageBackend,
          settings.folders[folder.id] ?? defaultFolderSettings()] as const)
        .filter(([folderId, storageBackend, folder]) => !folder.paused &&
          folderSyncSelection(folderId, folder, storageBackend).some(favorite => favorite.kind === "folder" && favorite.path === ""))
        .filter(([folderId]) => !context || shared && resolveFolderShareDevices(
          shared.folders[folderId]?.shareTargets ?? [{ kind: "personal-space" }],
          context.membership.devices).some(id => sameDeviceId(id, remoteDeviceId)))
        .map(([folderId]) => folderId));
      const sharedDocuments = registry.getState().filter(folder => folder.downloads && selected.has(folder.id));
      for (const folder of sharedDocuments) await ensureFolderOpen(runtime, folder.id);
      const documents = await Promise.all(sharedDocuments.map(async folder => {
        const replica = registry.getReplica(folder.id);
        if (!replica) throw new Error("Document folder is not open.");
        const password = await runtime.vault.folderPassword(folder.id);
        if (!password) throw new Error("Registered folder credentials are unavailable.");
        return {
          id: folder.id, label: folder.label, replica,
          encryption: { mode: "encrypted" as const, password },
        };
      }));
      const result = [...(personalSpaceFolder && owned ? [{ id: personalSpaceFolder.id,
        label: "Syncpeer personal-space settings", replica: runtime.settingsFolder!.replica,
        internal: true, encryption: { mode: "encrypted" as const,
          password: personalSpaceFolder.password } }] : []), ...documents];
      trace("document.session_folders.done", { folderCount: result.length });
      return result;
    }, "sessionSharedFolders");
  },
  favoriteSyncState: (folderId: string) => runQueued(runtime, async () => {
    const { bytes, key } = await favoriteStateTarget(runtime, folderId);
    return loadFavoriteSyncState(bytes, key);
  }, "favoriteSyncState"),
  saveFavoriteSyncEntries: (folderId: string, entries: Record<string, FavoriteSyncEntry>) =>
    runQueued(runtime, async () => {
      const { bytes, key } = await favoriteStateTarget(runtime, folderId);
      await saveFavoriteSyncEntries(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes }, entries);
    }),
  saveFavoriteSyncSummary: (folderId: string, summary: FavoriteSyncSummary) =>
    runQueued(runtime, async () => {
      const { bytes, key } = await favoriteStateTarget(runtime, folderId);
      await saveFavoriteSyncSummary(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes }, summary);
    }, "saveFavoriteSyncSummary"),
  clearFavoriteRenames: (folderId: string, paths: string[]) => runQueued(runtime, async () => {
    const { bytes, key } = await favoriteStateTarget(runtime, folderId);
    await clearFavoriteRenames(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes }, paths);
  }),
  clearFavoriteSyncEntry: (folderId: string, path: string) => runQueued(runtime, async () => {
    const { bytes, key } = await favoriteStateTarget(runtime, folderId);
    await removeFavoriteSyncEntry(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes }, path);
  }),
  recordFavoriteResolution: (folderId: string, path: string, resolution: "keep-local" | "keep-remote") =>
    runQueued(runtime, async () => {
      const { bytes, key } = await favoriteStateTarget(runtime, folderId);
      const state = await loadFavoriteSyncState(bytes, key);
      const entries = { ...state.entries, [path]: { phase: "conflict" as const, attempts: 0,
        updatedAtMs: Date.now(), nextAttemptMs: 0, resolution } };
      await saveFavoriteSyncEntries(bytes, { folderKey: key, randomBytes: runtime.options.randomBytes }, entries);
    }),
  loadDirectorySnapshot: (folderId: string, sourceDeviceId: string, path: string) =>
    runQueued(runtime, () => loadDirectorySnapshotAction(runtime, folderId, sourceDeviceId, path), "loadDirectorySnapshot"),
  saveDirectorySnapshot: (folderId: string, sourceDeviceId: string, path: string, snapshot: StoredDirectorySnapshot) =>
    runQueued(runtime, () => saveDirectorySnapshotAction(runtime, folderId, sourceDeviceId, path, snapshot), "directorySnapshot"),
});

const createDirectoryActions = (runtime: DocumentRuntime) => ({
  updateCacheFreshness: (folderId: string, observed: readonly {
    path: string; sizeBytes?: number; modifiedMs?: number; remoteFingerprint?: string; deleted?: boolean }[]) =>
    runQueued(runtime, () => updateCacheFreshnessAction(runtime, folderId, observed)),
  cachedFiles: (folderId?: string) => runQueued(runtime, () => cachedFilesAction(runtime, folderId), "cachedFiles"),
  clearDisposableDownloads: () => runQueued(runtime, () => clearDisposableDownloadsAction(runtime)),
  discardCachedFile: (id: string) => runQueued(runtime, () => discardCachedFileAction(runtime, id)),
  digestCachedFiles: (files: readonly { folderId: string; path: string }[]) =>
    runQueued(runtime, () => digestCachedFilesAction(runtime, files), "digestCachedFiles"),
  cachedStatuses: (folderId: string, paths: string[]) => runPublishedRead(runtime, () => cachedStatusesAction(runtime, folderId, paths)),
  remove: (id: string) => runQueued(runtime, () => removeDocumentAction(runtime, id)),
  removeSyncedFile: (id: string, version: string) => runQueued(runtime, async () => {
    if ([...runtime.handles.values()].some(handle => handle.documentId === id)) return false;
    const file = await resolveDocument(runtime, id);
    const current = (await file.replica.scan()).find(info => info.name === file.path && !info.deleted && !info.invalid);
    if (!current || Number(current.type ?? 0) !== 0 || versionVectorKey(current.version ?? {}) !== version) return false;
    await file.replica.edit!({ method: "delete", folderId: file.folder.id, path: file.path,
      modifiedMs: Date.now(), expectedVersion: current.version ?? {} });
    return true;
  }),
  rename: (id: string, name: string) => runQueued(runtime, () => renameDocumentAction(runtime, id, name)),
  stat: (id: string) => runPublishedRead(runtime, () => statById(runtime, id)),
  list: (id: string) => runPublishedRead(runtime, () => listEntriesAction(runtime, id)),
  grantStalePreview: (id: string) => runQueued(runtime, () => grantStalePreviewAction(runtime, id)),
  providerRoots: () => providerRootsAction(),
  providerIsChild: (parent: string, child: string) => providerIsChildAction(parent, child),
  providerStat: (id: string) => runPublishedRead(runtime, () => providerStatAction(runtime, id)),
  providerList: (id: string) => runPublishedRead(runtime, () => providerListAction(runtime, id)),
  providerOpen: (id: string, mode: string) => runQueued(runtime, () => providerOpenAction(runtime, id, mode)),
  create: (parentId: string, name: string, directory: boolean) =>
    runQueued(runtime, () => createEntryAction(runtime, parentId, name, directory)),
});

const createHandleActions = (runtime: DocumentRuntime) => ({
  beginDownload: (folderId: string, path: string, size: number, modifiedMs: number,
    expectedLocalHash?: string | null, metadata: DownloadMetadata = { encrypted: false }) =>
    runQueued(runtime, () => beginDownloadAction(runtime, folderId, path, size, modifiedMs, expectedLocalHash, metadata), "beginDownload"),
  downloadRanges: (id: number) => runQueued(runtime, () => downloadRangesAction(runtime, id)),
  suspendDownload: (id: number) => runQueued(runtime, () => suspendDownloadAction(runtime, id)),
  finishDownload: (id: number) => runQueued(runtime, () => finishDownloadAction(runtime, id), "downloadCommit"),
  setSyncBaseline: (id: string, baseline: NonNullable<CachedFileRecord["syncBaseline"]>) =>
    runQueued(runtime, () => setSyncBaselineAction(runtime, id, baseline)),
  clearSyncBaseline: (id: string) => runQueued(runtime, () => clearSyncBaselineAction(runtime, id)),
  syncBaseline: (id: string) => runQueued(runtime, () => loadSyncBaselineAction(runtime, id), "syncBaseline"),
  digest: (id: number) => runQueued(runtime, () => digestHandleAction(runtime, id)),
  digestRanges: (id: number, source: "cached" | "partial", ranges: readonly { offset: number; size: number }[]) =>
    runQueued(runtime, () => digestRangesAction(runtime, id, source, ranges)),
  copyRanges: (id: number, ranges: readonly { offset: number; size: number }[]) =>
    runQueued(runtime, () => copyRangesAction(runtime, id, ranges)),
  open: (id: string, mode: string) => (mode === "r" ? runPublishedRead : runQueued)(runtime, () => openHandleAction(runtime, id, mode)),
  size: (id: number) => (runtime.handles.get(id)?.writer ? runQueued : runPublishedRead)(runtime, async () => {
    const value = requireHandle(runtime, id);
    return value.writer ? value.writer.size() : value.reader!.size;
  }),
  read: (id: number, offset: number, size: number) =>
    (runtime.handles.get(id)?.writer ? runQueued : runPublishedRead)(runtime, async () => {
      const value = requireHandle(runtime, id);
      return (value.writer ?? value.reader!).readRange(offset, size);
    }),
  write: (id: number, offset: number, bytes: Uint8Array) =>
    runQueued(runtime, () => writeToHandle(runtime, id, offset, bytes), runtime.handles.get(id)?.download ? "downloadWrite" : "other"),
  writeBatch: (id: number, writes: readonly { offset: number; bytes: Uint8Array }[]) =>
    runQueued(runtime, () => writeBatchToHandle(runtime, id, writes), runtime.handles.get(id)?.download ? "downloadWrite" : "other"),
  flush: (id: number) => runQueued(runtime, () => flushHandleAction(runtime, id)),
  release: (id: number, abort = false) =>
    (runtime.handles.get(id)?.writer ? runQueued : runPublishedRead)(runtime, () => releaseHandleAction(runtime, id, abort)),
});

const createVersionActions = (runtime: DocumentRuntime) => ({
  versions: (id: string) => runQueued(runtime, () => listVersionsAction(runtime, id)),
  restoreVersion: (id: string, versionId: string) => runQueued(runtime, () => restoreVersionAction(runtime, id, versionId)),
});

const createCacheActions = (runtime: DocumentRuntime) => ({
  enforceCacheQuota: (preserve?: { folderId: string; path: string }) =>
    runQueued(runtime, () => enforceCacheQuotaAction(runtime, preserve)),
});

export const createDocumentFilesystem = (options: DocumentFilesystemOptions) => {
  const runtime: DocumentRuntime = {
    options,
    configs: undefined as unknown as ReturnType<typeof createFolderRegistryStorage>,
    storage: new Map(),
    content: new Map(),
    caseSensitivity: new Map(),
    folderKeys: new Map(),
    handles: new Map(),
    recoveryIssues: new Map(),
    bulkLossConfirmations: new Set(),
    initialMergeConfirmations: new Set(),
    vault: undefined as unknown as Vault,
    registry: undefined,
    settingsRevision: 0,
    refreshedSettingsRevision: -1,
    pendingReceivedSettingsRevision: -1,
    settingsRefreshQueued: false,
    nextHandle: 0,
    stalePreviewGrants: new Map(),
    visibleFolderIds: new Set(),
    closed: false,
    syncMutationRevision: 0,
    queue: Promise.resolve(),
    concurrentReads: new Set(),
    lastQueueWaitDiagnosticAtMs: 0,
    closeTask: undefined,
  };
  runtime.vault = createCredentialVault({
    profileId: options.profileId,
    randomBytes: options.randomBytes,
    storage: createCredentialVaultStorage(options.profile, options.profile),
    rememberedSecret: options.rememberedSecret,
    bootstrapStorage: createPersonalSpaceBootstrapStorage(options.profile, options.profile),
    ...(options.kdf ? { kdf: options.kdf } : {}),
    revokeAccess: () => revokeAccess(runtime),
  });
  runtime.configs = createFolderRegistryStorage(options.profile, runtime.vault);
  return {
    favoriteSyncRevision: () => runtime.syncMutationRevision,
    /** Diagnostic-only view of the queued document operation currently running. */
    activeQueueOperation: () => runtime.activeQueueOperation ?? "none",
    ...createLifecycleActions(runtime),
    ...createSettingsActions(runtime),
    ...createFolderActions(runtime),
    ...createDirectoryActions(runtime),
    ...createHandleActions(runtime),
    ...createVersionActions(runtime),
    ...createCacheActions(runtime),
  };
};

export type DocumentFilesystem = ReturnType<typeof createDocumentFilesystem>;

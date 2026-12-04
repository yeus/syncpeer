import { certificateDerFromPem, createSyncpeerCoreClient, deviceIdFromCertificate, connectRelayWithRetry,
  type SyncpeerConnectOptions, type SyncpeerHostAdapter, type SyncpeerSessionHandle,
  type SyncpeerTlsSocket,
  withMetadataSession } from "../client.js";
import { createServiceOwnedSession } from "../sync/serviceRemoteFs.js";
import { runPeerConnectivityProbes,
  type PeerConnectivityReport, type PeerConnectivityTarget } from "./peerConnectivityDiagnostics.js";
import { parseServiceSessionStatusEvent,
  type ServiceSessionStatusEvent } from "../sync/serviceSessionStatus.js";
import { parseServiceResponse, withServiceProtocol } from "../sync/serviceProtocol.js";
import { stageServiceUpload as stageNativeUpload } from "../sync/serviceUploadStaging.js";
import { startIncomingPeerService } from "../sync/incomingPeerService.js";
import { preferredPeerDirection } from "../sync/peerSessionManager.js";
import { createConnectionLifecycle, type ConnectionLifecycle,
  type ConnectionLifecycleState } from "./connectionLifecycle.js";
import { createRecoveringRemoteFs } from "./recoveringRemoteFs.js";
import type { ConnectionScope } from "../client.js";
import type { SharedFolder } from "../client.js";
import { normalizeDiscoveryServer } from "./discoveryServer.js";
import { serializeConnectionKey } from "./connectionKey.js";
export { getDefaultDiscoveryServer, normalizeDiscoveryServer } from "./discoveryServer.js";
import type {
  FileDownloadProgress,
  FileEntry,
  FileDeleteOptions,
  FileUploadOptions,
  FolderInfo,
  FolderSyncState,
  RemoteDeviceInfo,
} from "../core/model/remoteFs.js";
import type { FileDownloadResult, FileDownloadSink, FileUploadSource } from "../transfer/stream.js";
import type { SyncpeerProfileSettings } from "../sync/profileSettings.js";
import type { FavoriteSyncSummary } from "../sync/documentFavoriteState.js";
import { acceptPairingTransfer, joinPersonalSpace } from "../sync/personalSpacePairingTransport.js";
import { createPairingInvitation, type PairingInvitation,
  type PersonalSpacePairingTransfer } from "../sync/personalSpacePairing.js";
import { resolveApprovedPeerDeviceIds, resolveIncomingPeerDeviceIds,
  type OwnedDeviceIdentity, type OwnedSpaceDevice } from "../sync/personalSpaceSharing.js";
import { sameDeviceId } from "./helpers.js";

import { automaticRelayConfiguration } from "../sync/automaticRelayPresence.js";

export interface ConnectOptions {
  host: string;
  port: number;
  /** Local port advertised by the incoming mutual-TLS listener. */
  listenPort?: number;
  discoveryMode?: "automatic" | "global" | "lan" | "direct";
  discoveryServer?: string;
  relayPoolUrl?: string;
  cert?: string;
  key?: string;
  remoteId?: string;
  /** Explicitly user-configured external peers, never unauthenticated discovery candidates. */
  configuredPeerIds?: string[];
  /** Explicitly approved offered folder IDs for local registration; undefined permits ordinary peers. */
  consentedFolderIds?: string[];
  deviceName: string;
  timeoutMs?: number;
  enableRelayFallback?: boolean;
  relayOnly?: boolean;
  quicOnly?: boolean;
  folderPasswords?: Record<string, string>;
  sharedFolders?: SharedFolder[];
}

export interface LocalDiscoveredDevice {
  deviceId: string;
  addresses: string[];
  anonymous?: boolean;
}

/** State of the always-on incoming TLS listener. */
export interface BackgroundListenerStatus {
  active: boolean;
  port: number | null;
  /** True when the configured port was busy and an OS-assigned port is in use. */
  ephemeral: boolean;
  error: string | null;
}

/** Emitted when an approved peer opens an incoming session while idle. */
export interface IncomingSessionEvent {
  remoteDeviceId: string;
  options: ConnectOptions;
  session: SyncpeerSessionHandle;
}

export interface RemoteFsLike {
  listFolders: () => Promise<FolderInfo[]>;
  requestFolderIndex: (folderId: string) => Promise<void>;
  setFocusedFolder: (folderId: string | null) => void;
  waitForFolderIndex: (folderId: string, timeoutMs?: number, pollMs?: number) => Promise<boolean>;
  readDir: (folderId: string, path: string) => Promise<FileEntry[]>;
  readFileFully: (
    folderId: string,
    path: string,
    onProgress?: (progress: FileDownloadProgress) => void,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  readFileToSink?: (
    folderId: string,
    path: string,
    sink: FileDownloadSink,
    onProgress?: (progress: FileDownloadProgress) => void,
    signal?: AbortSignal,
  ) => Promise<FileDownloadResult>;
  listFiles?: (folderId: string) => Promise<FileEntry[]>;
  writeFileFully: (
    folderId: string,
    path: string,
    bytes: Uint8Array,
    options?: FileUploadOptions,
  ) => Promise<void>;
  writeFileStream: (
    folderId: string,
    path: string,
    source: FileUploadSource,
    options?: FileUploadOptions,
  ) => Promise<void>;
  deleteFile?: (
    folderId: string,
    path: string,
    options?: FileDeleteOptions,
  ) => Promise<void>;
}

export interface ConnectionOverview {
  folders: FolderInfo[];
  device: RemoteDeviceInfo | null;
  folderSyncStates: FolderSyncState[];
  /** Authenticated primary ClusterConfig: even an empty list is authoritative. */
  authoritativeFolderList?: boolean;
  connectedVia: string;
  transportKind: "direct-tcp" | "direct-quic" | "relay";
  connectionScope?: ConnectionScope;
}

export interface UiLogEntry {
  timestampMs: number;
  level: "info" | "error";
  event: string;
  details?: unknown;
}

export interface SyncpeerIdentityRecord {
  certPath?: string;
  keyPath?: string;
  certPem: string;
  keyPem: string;
}

export interface IdentityRecoveryExportResponse {
  deviceId: string;
  recoverySecret: string;
}

export interface FavoriteRecord {
  key: string;
  folderId: string;
  path: string;
  name: string;
  kind: "folder" | "file";
}

export interface CachedFileStatus {
  path: string;
  available: boolean;
  /** Cached bytes retained but the remote version is newer. */
  stale?: boolean;
  localPath?: string;
  cachedAtMs?: number;
}

export interface CachedFileDigest {
  folderId: string;
  path: string;
  hash?: string;
}

export interface CachedFileRecord {
  key: string;
  folderId: string;
  path: string;
  name: string;
  localPath?: string;
  safRelativePath?: string;
  sizeBytes: number;
  cachedAtMs: number;
  modifiedMs?: number;
  /** Version of the current authenticated local replica entry, when available. */
  localVersionKey?: string;
  /** A writer has not yet finished publishing this document. */
  localWriteOpen?: boolean;
  syncBaseline?: { hash: string; sizeBytes: number; modifiedMs: number; versionKey?: string; remoteFingerprint?: string; localDeletion?: true };
  /** Stale bytes are kept for block reuse, not offered as a current download. */
  stale?: boolean;
  /** Writable providers cannot safely infer a remote baseline from local timestamps. */
  syncBaselineRequired?: boolean;
}
export interface DocumentVersionRecord {
  id: string;
  modifiedMs: number;
  sizeBytes: number;
}

/** Service-owned favorite sync state, reported without filenames in logs. */
export interface FavoriteSyncStateRecord {
  path: string;
  phase: "synced" | "downloading" | "uploading" | "deleting-remote" | "deleting-local" | "conflict" | "error";
  message?: string;
  attempts: number;
  updatedAtMs: number;
  nextAttemptMs: number;
}

export interface FavoriteSyncStateSnapshot {
  folderId: string;
  entries: FavoriteSyncStateRecord[];
  summary?: FavoriteSyncSummary;
}

export interface AndroidContactRecord {
  contactId: string;
  displayName: string;
  lookupKey: string;
  phones: string[];
  emails: string[];
}

export interface AndroidCalendarEventRecord {
  eventId: string;
  calendarId: string;
  title: string;
  description?: string | null;
  location?: string | null;
  startMs: number;
  endMs: number;
  allDay: boolean;
}

export interface SyncpeerPlatformAdapter {
  releaseLocalCopy?: (folderId: string, mode: "safe" | "dangerous", confirmedText: string,
    sessions: readonly Pick<SyncpeerSessionHandle, "remoteDeviceId" | "remoteFs" | "isClosed">[]) => Promise<void>;
  prepareBackgroundSession?: (options: Omit<ConnectOptions, "sharedFolders">) => Promise<void>;
  startBackgroundSession?: (options: Omit<ConnectOptions, "sharedFolders">) => Promise<void>;
  stopBackgroundSession?: () => Promise<void>;
  /** Private typed RPC transport to the Android service-owned TypeScript peer runtime. */
  serviceSessionCommand?: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  /** Push subscription for service-owned peer status; replay must start at the latest revision. */
  subscribeServiceSessionEvents?: (listener: (event: unknown) => void) => Promise<() => void>;
  acknowledgeCachedSync?: (folderId: string, path: string, baseline: NonNullable<CachedFileRecord["syncBaseline"]>) => Promise<boolean>;
  readTextFile?: (path: string) => Promise<string>;
  readBinaryFile?: (path: string) => Promise<Uint8Array>;
  readCachedFile?: (folderId: string, path: string) => Promise<Uint8Array>;
  pickUploadFile?: () => Promise<string | null | undefined>;
  readDefaultIdentity?: () => Promise<SyncpeerIdentityRecord>;
  listFavorites?: () => Promise<FavoriteRecord[]>;
  upsertFavorite?: (favorite: FavoriteRecord) => Promise<FavoriteRecord[]>;
  removeFavorite?: (key: string) => Promise<FavoriteRecord[]>;
  loadProfileSettings?: () => Promise<SyncpeerProfileSettings>;
  saveProfileSettings?: (settings: SyncpeerProfileSettings) => Promise<void>;
  exportPairingTransfer?: (localDeviceId: string, joiningDevice: OwnedSpaceDevice) => Promise<PersonalSpacePairingTransfer>;
  importPairingTransfer?: (transfer: PersonalSpacePairingTransfer, identity: OwnedDeviceIdentity,
    password: string, remember: boolean) => Promise<void>;
  ownedDevices?: () => Promise<OwnedSpaceDevice[]>;
  revokeOwnedDevice?: (deviceId: string) => Promise<void>;
  /** Folders currently owned by the encrypted document store and safe to advertise over BEP. */
  sessionSharedFolders?: (remoteDeviceId: string) => Promise<SharedFolder[]>;
  /** A separate runtime owns incoming sync sessions; this UI may only dial peers. */
  incomingSessionOwnedByService?: boolean;
  /** Synchronous invalidation guards prepared listener state against vault and sharing changes. */
  sessionConfigurationRevision?: () => number;
  onSessionConfigurationChange?: (listener: () => void) => void;
  loadDirectorySnapshot?: (folderId: string, sourceDeviceId: string, path: string) => Promise<{
    entries: FileEntry[]; versionKey: string; loadedAtMs: number;
  } | null>;
  saveDirectorySnapshot?: (folderId: string, sourceDeviceId: string, path: string, snapshot: {
    entries: FileEntry[]; versionKey: string; loadedAtMs: number;
  }) => Promise<void>;
  enforceCacheQuota?: () => Promise<{ quotaBytes: number; cachedBytes: number; protectedBytes: number; evicted: string[] }>;
  listDocumentVersions?: (folderId: string, path: string) => Promise<DocumentVersionRecord[]>;
  restoreDocumentVersion?: (folderId: string, path: string, versionId: string) => Promise<void>;
  listFavoriteSyncStates?: (folderIds: readonly string[]) => Promise<FavoriteSyncStateSnapshot[]>;
  retryFavoriteSync?: (folderId: string, path: string) => Promise<void>;
  resolveFavoriteConflict?: (folderId: string, path: string, resolution: "keep-local" | "keep-remote") => Promise<void>;
  cacheFile?: (
    folderId: string,
    path: string,
    name: string,
    bytes: Uint8Array,
    modifiedMs?: number,
  ) => Promise<void>;
  createFileDownloadSink?: (args: {
    folderId: string;
    path: string;
    name: string;
    modifiedMs?: number;
    /** Optimistic local guard for automatic updates; null requires an absent file. */
    expectedLocalHash?: string | null;
  }) => Promise<FileDownloadSink>;
  startTransfer?: (label: string) => Promise<void>;
  stopTransfer?: () => Promise<void>;
  updateTransferNotification?: (args: {
    title: string;
    body: string;
    progress?: number;
    ongoing: boolean;
    cancellable: boolean;
  }) => Promise<void>;
  stageServiceUpload?: (folderId: string, path: string, peerId: string, file: Blob, modifiedMs: number,
    options?: { signal?: AbortSignal; onProgress?: (bytes: number, total: number) => void }) =>
    Promise<{ id: string; phase: string }>;
  getCachedStatuses?: (folderId: string, paths: string[]) => Promise<CachedFileStatus[]>;
  refreshCachedFreshness?: (folderId: string, observed: Array<{
    path: string; sizeBytes?: number; modifiedMs?: number; remoteFingerprint?: string; deleted?: boolean;
  }>) => Promise<void>;
  digestCachedFiles?: (files: readonly { folderId: string; path: string }[]) => Promise<CachedFileDigest[]>;
  listCachedFiles?: () => Promise<CachedFileRecord[]>;
  listLocalDirectory?: (folderId: string, path: string) => Promise<FileEntry[] | null>;
  openCachedFile?: (folderId: string, path: string, previewStale?: boolean) => Promise<void>;
  openCachedFileDirectory?: (folderId: string, path: string) => Promise<void>;
  openCachedDirectory?: (folderId: string, path: string) => Promise<void>;
  removeCachedFile?: (folderId: string, path: string) => Promise<boolean>;
  clearCache?: () => Promise<void>;
  getAndroidSafTreeUri?: () => Promise<string | null>;
  pickAndroidSafDirectory?: () => Promise<string>;
  setAndroidSafTreeUri?: (treeUri?: string | null) => Promise<string | null>;
  listAndroidPersistedSafUris?: () => Promise<string[]>;
  listAndroidContacts?: () => Promise<AndroidContactRecord[]>;
  upsertAndroidContact?: (input: {
    contactId?: string | null;
    displayName: string;
    note?: string | null;
    phones: string[];
    emails: string[];
  }) => Promise<{ contactId: string }>;
  deleteAndroidContact?: (contactId: string) => Promise<{ deleted: boolean }>;
  listAndroidCalendarEvents?: (args?: {
    startMs?: number | null;
    endMs?: number | null;
  }) => Promise<AndroidCalendarEventRecord[]>;
  upsertAndroidCalendarEvent?: (input: {
    eventId?: string | null;
    calendarId?: string | null;
    title: string;
    description?: string | null;
    location?: string | null;
    startMs: number;
    endMs: number;
    allDay: boolean;
  }) => Promise<{ eventId: string }>;
  deleteAndroidCalendarEvent?: (eventId: string) => Promise<{ deleted: boolean }>;
  exportIdentityRecovery?: () => Promise<IdentityRecoveryExportResponse>;
  restoreIdentityRecovery?: (recoverySecret: string) => Promise<void>;
  getDefaultDeviceId?: () => Promise<string>;
  regenerateDefaultIdentity?: () => Promise<string>;
  logError?: (event: string, details: Record<string, unknown>) => Promise<void>;
}

export interface CreateSyncpeerBrowserClientOptions {
  hostAdapter: SyncpeerHostAdapter;
  platformAdapter?: SyncpeerPlatformAdapter;
  onLog?: (entry: UiLogEntry) => void;
  /** An approved peer connected while no connect attempt was active. */
  onIncomingSession?: (event: IncomingSessionEvent) => void;
}

export type ServiceTransferJobStatus = {
  id: string;
  direction: "download" | "upload";
  folderId: string;
  path: string;
  phase: "queued" | "running" | "completed" | "failed" | "cancelled";
  transferredBytes: number;
  totalBytes: number;
  reason?: string;
  attempts?: number;
  nextAttemptMs?: number;
  updatedAtMs: number;
};

export interface SyncpeerBrowserClient {
  releaseLocalCopy: (folderId: string, mode: "safe" | "dangerous", confirmedText?: string) => Promise<void>;
  acknowledgeCachedSync?: SyncpeerPlatformAdapter["acknowledgeCachedSync"];
  connectAndSync: (options: ConnectOptions) => Promise<RemoteFsLike>;
  connectAndGetOverview: (options: ConnectOptions) => Promise<ConnectionOverview>;
  /** Verify a candidate against the authenticated peer without replacing its socket
   * or altering the persisted/background credentials. Always roll back the trial. */
  verifyFolderPassword: (folderId: string, folderPasswords: Record<string, string>) => Promise<FolderInfo>;
  connectAndGetFolderVersions: (options: ConnectOptions) => Promise<FolderSyncState[]>;
  discoverLocalDevices: (options?: { timeoutMs?: number }) => Promise<LocalDiscoveredDevice[]>;
  /** Independent TLS/QUIC identity checks; never changes the live BEP session. */
  probeSavedPeerConnectivity: (targets: readonly PeerConnectivityTarget[],
    discoveryServer?: string, onProgress?: (peerNumber: number, stage: string) => void) => Promise<PeerConnectivityReport>;
  /**
   * Keep the incoming TLS listener open independently of any connect attempt,
   * so approved peers can dial this device while it is idle.
   */
  startBackgroundListener: (options?: { listenPort?: number }) => Promise<BackgroundListenerStatus>;
  stopBackgroundListener: () => Promise<void>;
  backgroundListenerStatus: () => BackgroundListenerStatus;
  disconnect: () => Promise<void>;
  startPairingInvitation: (options: { advertisedHost: string; port?: number; expiresInMs?: number;
    confirm: (code: string) => boolean | Promise<boolean> }) => Promise<{
      invitation: PairingInvitation; completed: Promise<{ remoteDeviceId: string }>; cancel: () => Promise<void> }>;
  joinPairingInvitation: (options: { invitation: PairingInvitation; password: string; remember: boolean;
    confirm: (code: string) => boolean | Promise<boolean> }) => Promise<{ remoteDeviceId: string }>;
  subscribeLifecycle: (listener: (state: ConnectionLifecycleState) => void) => () => void;
  /** Android service-owned peer status push; no-op on platforms without it. */
  subscribePeerStatus: (listener: (event: ServiceSessionStatusEvent) => void) => () => void;
  setOnline: (online: boolean) => Promise<void>;
  setForeground: (foreground: boolean) => Promise<void>;
  setTransferActive: (active: boolean) => Promise<void>;
  listFavorites: () => Promise<FavoriteRecord[]>;
  upsertFavorite: (favorite: FavoriteRecord) => Promise<FavoriteRecord[]>;
  removeFavorite: (key: string) => Promise<FavoriteRecord[]>;
  loadProfileSettings: () => Promise<SyncpeerProfileSettings>;
  saveProfileSettings: (settings: SyncpeerProfileSettings) => Promise<void>;
  loadDirectorySnapshot: NonNullable<SyncpeerPlatformAdapter["loadDirectorySnapshot"]>;
  saveDirectorySnapshot: NonNullable<SyncpeerPlatformAdapter["saveDirectorySnapshot"]>;
  enforceCacheQuota: NonNullable<SyncpeerPlatformAdapter["enforceCacheQuota"]>;
  listDocumentVersions: (folderId: string, path: string) => Promise<DocumentVersionRecord[]>;
  restoreDocumentVersion: (folderId: string, path: string, versionId: string) => Promise<void>;
  listFavoriteSyncStates: (folderIds: readonly string[]) => Promise<FavoriteSyncStateSnapshot[]>;
  retryFavoriteSync: (folderId: string, path: string) => Promise<void>;
  resolveFavoriteConflict: (folderId: string, path: string, resolution: "keep-local" | "keep-remote") => Promise<void>;
  cacheFile: (
    folderId: string,
    path: string,
    name: string,
    bytes: Uint8Array,
    modifiedMs?: number,
  ) => Promise<void>;
  createFileDownloadSink?: SyncpeerPlatformAdapter["createFileDownloadSink"];
  startTransfer?: (label: string) => Promise<void>;
  stopTransfer?: () => Promise<void>;
  updateTransferNotification?: SyncpeerPlatformAdapter["updateTransferNotification"];
  startServiceTransferJob?: (direction: "download" | "upload", folderId: string, path: string, peerId: string) =>
    Promise<{ id: string; phase: string }>;
  stageServiceUpload?: SyncpeerPlatformAdapter["stageServiceUpload"];
  serviceTransferJobStatus?: (id: string) => Promise<ServiceTransferJobStatus>;
  listServiceTransferJobs?: () => Promise<ServiceTransferJobStatus[]>;
  cancelServiceTransferJob?: (id: string) => Promise<void>;
  getCachedStatuses: (folderId: string, paths: string[]) => Promise<CachedFileStatus[]>;
  refreshCachedFreshness?: NonNullable<SyncpeerPlatformAdapter["refreshCachedFreshness"]>;
  digestCachedFiles?: (files: readonly { folderId: string; path: string }[]) => Promise<CachedFileDigest[]>;
  listCachedFiles: () => Promise<CachedFileRecord[]>;
  listLocalDirectory: (folderId: string, path: string) => Promise<FileEntry[] | null>;
  openCachedFile: (folderId: string, path: string, previewStale?: boolean) => Promise<void>;
  openCachedFileDirectory: (folderId: string, path: string) => Promise<void>;
  openCachedDirectory: (folderId: string, path: string) => Promise<void>;
  removeCachedFile: (folderId: string, path: string) => Promise<boolean>;
  clearCache: () => Promise<void>;
  getAndroidSafTreeUri: () => Promise<string | null>;
  pickAndroidSafDirectory: () => Promise<string>;
  setAndroidSafTreeUri: (treeUri?: string | null) => Promise<string | null>;
  listAndroidPersistedSafUris: () => Promise<string[]>;
  listAndroidContacts: () => Promise<AndroidContactRecord[]>;
  upsertAndroidContact: (input: {
    contactId?: string | null;
    displayName: string;
    note?: string | null;
    phones: string[];
    emails: string[];
  }) => Promise<{ contactId: string }>;
  deleteAndroidContact: (contactId: string) => Promise<{ deleted: boolean }>;
  listAndroidCalendarEvents: (args?: {
    startMs?: number | null;
    endMs?: number | null;
  }) => Promise<AndroidCalendarEventRecord[]>;
  upsertAndroidCalendarEvent: (input: {
    eventId?: string | null;
    calendarId?: string | null;
    title: string;
    description?: string | null;
    location?: string | null;
    startMs: number;
    endMs: number;
    allDay: boolean;
  }) => Promise<{ eventId: string }>;
  deleteAndroidCalendarEvent: (eventId: string) => Promise<{ deleted: boolean }>;
  exportIdentityRecovery: () => Promise<IdentityRecoveryExportResponse>;
  restoreIdentityRecovery: (recoverySecret: string) => Promise<void>;
  getDefaultDeviceId: () => Promise<string>;
  regenerateDefaultIdentity: () => Promise<string>;
  readBinaryFile: (path: string) => Promise<Uint8Array>;
  readCachedFile?: (folderId: string, path: string) => Promise<Uint8Array>;
  pickUploadFile: () => Promise<string | null | undefined>;
}

const emitLog = (
  onLog: CreateSyncpeerBrowserClientOptions["onLog"],
  level: "info" | "error",
  event: string,
  details?: unknown,
) => {
  onLog?.({
    timestampMs: Date.now(),
    level,
    event,
    details,
  });
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
};

const logClient = (
  onLog: CreateSyncpeerBrowserClientOptions["onLog"],
  event: string,
  details?: unknown,
) => {
  emitLog(onLog, "info", event, details);
  console.log(`[syncpeer-core-ui] ${event}`);
};

const sharedFolderCounts = (folders: readonly SharedFolder[]) => ({
  count: folders.length,
  internalCount: folders.filter(folder => folder.internal === true).length,
});

const localListenPort = (value?: number) => {
  const port = value ?? 22000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Incoming TCP port must be between 1 and 65535.");
  }
  return port;
};

const normalizeConnectOptions = (options: ConnectOptions): ConnectOptions => ({
  host: options.host,
  port: options.port,
  listenPort: localListenPort(options.listenPort),
  discoveryMode: options.discoveryMode ?? "automatic",
  discoveryServer: normalizeDiscoveryServer(options.discoveryServer),
  relayPoolUrl: options.relayPoolUrl,
  cert: options.cert && options.cert.trim() !== "" ? options.cert.trim() : undefined,
  key: options.key && options.key.trim() !== "" ? options.key.trim() : undefined,
  remoteId: options.remoteId && options.remoteId.trim() !== "" ? options.remoteId.trim() : undefined,
  deviceName: options.deviceName,
  configuredPeerIds: [...new Set((options.configuredPeerIds ?? []).filter((id): id is string =>
    typeof id === "string").map(id => id.replace(/[^A-Z2-7]/gi, "").toUpperCase())
    .filter(id => id.length === 52))].sort(),
  consentedFolderIds: options.consentedFolderIds?.filter(id => typeof id === "string" && id.trim() !== ""),
  timeoutMs: options.timeoutMs,
  enableRelayFallback: options.enableRelayFallback ?? true,
  relayOnly: options.relayOnly === true,
  quicOnly: options.quicOnly === true,
  folderPasswords: Object.fromEntries(
    Object.entries(options.folderPasswords ?? {})
      .map(([folderId, password]) => [folderId.trim(), password])
      .filter(([folderId, password]) => folderId !== "" && password.length > 0),
  ),
  sharedFolders: options.sharedFolders?.map((folder) => folder.ciphertextReplica ? {
    ...folder,
    encryption: { ...folder.encryption, passwordToken: folder.encryption.passwordToken.slice() },
  } : ({
    ...folder,
    encryption: { ...folder.encryption },
  })),
});

const maybeInlinePem = (value: string | undefined): string | null => {
  if (!value) return null;
  if (
    value.includes("-----BEGIN CERTIFICATE-----") ||
    value.includes("-----BEGIN PRIVATE KEY-----") ||
    value.includes("-----BEGIN RSA PRIVATE KEY-----")
  ) {
    return value;
  }
  return null;
};

const resolvePemValue = async (
  platformAdapter: SyncpeerPlatformAdapter,
  label: "cert" | "key",
  value: string | undefined,
): Promise<string> => {
  if (!value) {
    throw new Error(`Missing ${label}. Provide PEM text or a readable file path.`);
  }
  const inline = maybeInlinePem(value);
  if (inline) return inline;
  if (!platformAdapter.readTextFile) {
    throw new Error(`Missing ${label}. No readTextFile adapter is configured.`);
  }
  return platformAdapter.readTextFile(value);
};


const toConnectionOverview = async (
  session: SyncpeerSessionHandle,
): Promise<ConnectionOverview> => {
  const remoteFs = session.remoteFs;
  const [folders, device, folderSyncStates] = await Promise.all([
    remoteFs.listFolders(),
    Promise.resolve(remoteFs.getRemoteDeviceInfo?.() ?? null),
    Promise.resolve(remoteFs.listFolderSyncStates?.() ?? []),
  ]);
  return {
    folders,
    device,
    folderSyncStates,
    connectedVia: session.connectedVia,
    transportKind: session.transportKind,
    authoritativeFolderList: session.authoritativeFolderList === true,
    connectionScope: session.connectionScope,
  };
};

const throwMissingAdapter = (name: string): never => {
  throw new Error(`Missing platform adapter implementation: ${name}`);
};

export const reportClientError = async (
  platformAdapter: SyncpeerPlatformAdapter | undefined,
  event: string,
  error: unknown,
  context?: unknown,
): Promise<void> => {
  void error;
  void context;
  console.error(`[syncpeer-core-ui] ${event}`);
  if (!platformAdapter?.logError) return;
  try {
    await platformAdapter.logError(event, { category: "operation-failed" });
  } catch {
    // Ignore logging forwarding failures.
  }
};

type BrowserClientState = {
  cachedDefaultIdentity: SyncpeerIdentityRecord | null;
  activeConnectOptions: ConnectOptions | null;
  activeResolvedConnectOptions: ConnectOptions | null;
  focusedFolderId: string | null;
  incomingService: IncomingService | null;
  incomingServiceKey: string;
  incomingServiceClosing: Promise<void>;
  incomingServiceUpdate: Promise<unknown>;
  incomingServicePort: number | null;
  incomingListenerEphemeral: boolean;
  incomingListenerError: string | null;
  backgroundListenerActive: boolean;
  backgroundListenerListenPort: number;
  /** Only a service session this client started has to be stopped again. */
  backgroundSessionStarted: boolean;
  sessionConfigurationRefresh: Promise<void>;
};

type IncomingService = Awaited<ReturnType<typeof startIncomingPeerService>>;

type BrowserClientBase = {
  options: CreateSyncpeerBrowserClientOptions;
  platformAdapter: SyncpeerPlatformAdapter;
  coreAdapter: SyncpeerHostAdapter;
  coreClient: ReturnType<typeof createSyncpeerCoreClient>;
  state: BrowserClientState;
};

type IncomingContext = BrowserClientBase & {
  resolveDefaultIdentity: () => Promise<SyncpeerIdentityRecord>;
  getLifecycle: () => ConnectionLifecycle<ConnectOptions>;
};

type IncomingRuntime = {
  ensureIncomingService: (
    connectOptions: ConnectOptions,
    coreOptions: SyncpeerConnectOptions,
    background?: boolean,
  ) => Promise<IncomingService | null>;
  stopIncomingService: () => Promise<void>;
  startBackgroundListener: (options?: { listenPort?: number }) => Promise<BackgroundListenerStatus>;
  stopBackgroundListener: () => Promise<void>;
  backgroundListenerStatus: () => BackgroundListenerStatus;
  api: Pick<SyncpeerBrowserClient,
    "startBackgroundListener" | "stopBackgroundListener" | "backgroundListenerStatus">;
};

type SessionContext = BrowserClientBase & {
  resolveDefaultIdentity: () => Promise<SyncpeerIdentityRecord>;
  incoming: IncomingRuntime;
};

type SessionRuntime = {
  lifecycle: ConnectionLifecycle<ConnectOptions>;
  api: Pick<SyncpeerBrowserClient,
    | "connectAndSync"
    | "connectAndGetOverview"
    | "connectAndGetFolderVersions"
    | "verifyFolderPassword"
    | "disconnect"
    | "releaseLocalCopy"
    | "setForeground"
    | "subscribeLifecycle"
    | "subscribePeerStatus"
    | "setOnline"
    | "setTransferActive"
    | "acknowledgeCachedSync">;
};

type PairingContext = BrowserClientBase & {
  identityForPairing: () => Promise<SyncpeerIdentityRecord & { deviceId: string }>;
  lifecycle: ConnectionLifecycle<ConnectOptions>;
  incoming: IncomingRuntime;
};

type InvitationRecord = Awaited<ReturnType<typeof createPairingInvitation>>;
type PairingInvitationOptions = Parameters<SyncpeerBrowserClient["startPairingInvitation"]>[0];
type PairingJoinOptions = Parameters<SyncpeerBrowserClient["joinPairingInvitation"]>[0];
type PairingSocketHandler = NonNullable<
  Parameters<typeof startIncomingPeerService>[1]["onPairingSocket"]
>;

type PairingSession = {
  settled: boolean;
  completion: Deferred<{ remoteDeviceId: string }>;
  invitationReady: Deferred<InvitationRecord>;
  timer?: ReturnType<typeof setTimeout>;
};

const backgroundSessionOptions = (connectOptions: ConnectOptions | null) => connectOptions
  ? Object.fromEntries(Object.entries(connectOptions).filter(([key]) => key !== "sharedFolders")) as Omit<ConnectOptions, "sharedFolders">
  : null;

const sameFolderPasswords = (left?: Record<string, string>, right?: Record<string, string>) =>
  Object.keys(left ?? {}).length === Object.keys(right ?? {}).length &&
  Object.entries(left ?? {}).every(([folderId, password]) => right?.[folderId] === password);

/**
 * Folder passwords are local decryption secrets, not transport identity. A
 * refresh can carry credentials loaded after the session opened; keep the next
 * background handoff in step even when that refresh cannot open a session.
 */
function rememberLocalFolderPasswords(ctx: SessionContext, connectOptions: ConnectOptions) {
  const resolved = ctx.state.activeResolvedConnectOptions;
  if (!resolved || sameFolderPasswords(resolved.folderPasswords, connectOptions.folderPasswords)) return;
  const next = { ...resolved, folderPasswords: connectOptions.folderPasswords ?? {} };
  ctx.state.activeResolvedConnectOptions = next;
  void prepareBackgroundHandoff(ctx.platformAdapter, next).catch((error) => {
    ctx.coreAdapter.log?.("core.background.prepare.failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

async function prepareBackgroundHandoff(
  platformAdapter: SyncpeerPlatformAdapter,
  connectOptions: ConnectOptions | null,
) {
  const backgroundOptions = backgroundSessionOptions(connectOptions);
  if (backgroundOptions && platformAdapter.prepareBackgroundSession) {
    await platformAdapter.prepareBackgroundSession(backgroundOptions);
  }
}

function parseTcpAddress(value: string, errorMessage: string) {
  // WebView URL implementations disagree on the authority/port semantics of
  // unknown schemes like tcp://. Parse as HTTP (a well-defined authority)
  // without ever accepting HTTP or HTTPS as a pairing endpoint.
  const address = value.startsWith("tcp://") ? value.slice("tcp://".length) : value;
  if ((value.includes("://") && !value.startsWith("tcp://")) || address.endsWith(":")) {
    throw new Error(errorMessage);
  }
  let endpoint: URL;
  try {
    endpoint = new URL(`http://${address}`);
  } catch {
    throw new Error(errorMessage);
  }
  if (!endpoint.hostname || endpoint.username || endpoint.password ||
      endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error(errorMessage);
  }
  // URL removes an explicit default HTTP port (80). Read the original
  // validated authority so TCP port 80 is never mistaken for an omitted port.
  const explicitPort = /:(\d{1,5})$/.exec(address);
  const port = explicitPort ? Number(explicitPort[1]) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(errorMessage);
  }
  const normalizedHost = endpoint.hostname;
  const host = normalizedHost.includes(":") && !normalizedHost.startsWith("[")
    ? `[${normalizedHost}]` : normalizedHost;
  return { host, port };
}

function tcpEndpoint(value: string, errorMessage: string) {
  const { host, port } = parseTcpAddress(value, errorMessage);
  if (port === undefined) throw new Error(errorMessage);
  return { host, port };
}

const pairingEndpoint = (value: string) =>
  tcpEndpoint(value, "Invalid pairing invitation endpoint.");

function advertisedPairingEndpoint(value: string, fallbackPort: number) {
  const { host, port: explicitPort } = parseTcpAddress(
    value, "Invalid advertised pairing address.");
  const port = explicitPort ?? fallbackPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid advertised pairing address.");
  }
  return `${host}:${port}`;
}

function relayPairingEndpoint(value: string) {
  // Chromium WebView may parse unknown schemes (relay://) as opaque URLs with
  // no hostname. Validate the authority using HTTP's well-defined URL syntax,
  // then return the original relay scheme, query token and explicit TCP port.
  if (!value.startsWith("relay://") || value.includes("\\") ||
      [...value].some(char => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f)) {
    throw new Error("Invalid advertised relay pairing address.");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(`http://${value.slice("relay://".length)}`);
  } catch {
    throw new Error("Invalid advertised relay pairing address.");
  }
  if (!endpoint.hostname || endpoint.username || endpoint.password ||
      endpoint.hash || (endpoint.pathname !== "" && endpoint.pathname !== "/")) {
    throw new Error("Invalid advertised relay pairing address.");
  }
  return value;
}

type LocalCandidate = Awaited<
  ReturnType<NonNullable<SyncpeerHostAdapter["discoverLocalCandidates"]>>
>[number];

function collectDiscoveredDevices(candidates: readonly LocalCandidate[]): LocalDiscoveredDevice[] {
  const devices = new Map<string, Set<string>>();
  const anonymousAddresses = new Set<string>();
  for (const candidate of candidates) {
    const normalizedId = (candidate.deviceId ?? "")
      .replace(/[^A-Z2-7]/gi, "")
      .toUpperCase();
    const normalizedAddress = candidate.address.trim();
    if (!normalizedId) {
      if (normalizedAddress) anonymousAddresses.add(normalizedAddress);
      continue;
    }
    if (!devices.has(normalizedId)) devices.set(normalizedId, new Set<string>());
    if (normalizedAddress) devices.get(normalizedId)?.add(normalizedAddress);
  }
  const known = [...devices.entries()]
    .map(([deviceId, addresses]) => ({
      deviceId,
      addresses: [...addresses].sort(),
      anonymous: false,
    }))
    .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
  const anonymous = [...anonymousAddresses]
    .sort()
    .map((address, index) => ({
      deviceId: `LAN-UNKNOWN-${index + 1}`,
      addresses: [address],
      anonymous: true,
    }));
  return [...known, ...anonymous];
}

function createBrowserClientState(): BrowserClientState {
  return {
    cachedDefaultIdentity: null,
    activeConnectOptions: null,
    activeResolvedConnectOptions: null,
    focusedFolderId: null,
    incomingService: null,
    incomingServiceKey: "",
    incomingServiceClosing: Promise.resolve(),
    incomingServiceUpdate: Promise.resolve(),
    incomingServicePort: null,
    incomingListenerEphemeral: false,
    incomingListenerError: null,
    backgroundListenerActive: false,
    backgroundListenerListenPort: 22000,
    backgroundSessionStarted: false,
    sessionConfigurationRefresh: Promise.resolve(),
  };
}

function createBrowserClientBase(options: CreateSyncpeerBrowserClientOptions): BrowserClientBase {
  const platformAdapter = options.platformAdapter ?? {};
  const coreAdapter: SyncpeerHostAdapter = {
    ...options.hostAdapter,
    log: (event, details) => {
      if (options.hostAdapter.log) {
        options.hostAdapter.log(event, details);
        return;
      }
      logClient(options.onLog, event, details);
    },
  };
  return {
    options,
    platformAdapter,
    coreAdapter,
    coreClient: createSyncpeerCoreClient(coreAdapter),
    state: createBrowserClientState(),
  };
}

function createIdentityRecoveryApi(
  platformAdapter: SyncpeerPlatformAdapter,
  clearDefaultIdentity: () => void,
) {
  return {
    exportIdentityRecovery: async () => platformAdapter.exportIdentityRecovery
      ? platformAdapter.exportIdentityRecovery()
      : throwMissingAdapter("exportIdentityRecovery"),
    restoreIdentityRecovery: async (recoverySecret: string) => {
      if (!platformAdapter.restoreIdentityRecovery)
        return throwMissingAdapter("restoreIdentityRecovery");
      await platformAdapter.restoreIdentityRecovery(recoverySecret);
      clearDefaultIdentity();
    },
    getDefaultDeviceId: async () => platformAdapter.getDefaultDeviceId
      ? platformAdapter.getDefaultDeviceId()
      : throwMissingAdapter("getDefaultDeviceId"),
    regenerateDefaultIdentity: async () => {
      if (!platformAdapter.regenerateDefaultIdentity)
        return throwMissingAdapter("regenerateDefaultIdentity");
      const deviceId = await platformAdapter.regenerateDefaultIdentity();
      clearDefaultIdentity();
      return deviceId;
    },
  };
}

function createIdentityFileApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    readBinaryFile: async (path: string) => platformAdapter.readBinaryFile
      ? platformAdapter.readBinaryFile(path)
      : throwMissingAdapter("readBinaryFile"),
    readCachedFile: platformAdapter.readCachedFile
      ? (folderId: string, path: string) => platformAdapter.readCachedFile!(folderId, path)
      : undefined,
    pickUploadFile: async () => platformAdapter.pickUploadFile
      ? platformAdapter.pickUploadFile()
      : undefined,
  };
}

function createIdentityApi(
  platformAdapter: SyncpeerPlatformAdapter,
  clearDefaultIdentity: () => void,
) {
  return {
    ...createIdentityRecoveryApi(platformAdapter, clearDefaultIdentity),
    ...createIdentityFileApi(platformAdapter),
  };
}

function createIdentityController({ platformAdapter, coreAdapter, state }: BrowserClientBase) {
  const resolveDefaultIdentity = async (): Promise<SyncpeerIdentityRecord> => {
    if (state.cachedDefaultIdentity) return state.cachedDefaultIdentity;
    if (!platformAdapter.readDefaultIdentity)
      throw new Error("No readDefaultIdentity adapter is configured.");
    state.cachedDefaultIdentity = await platformAdapter.readDefaultIdentity();
    return state.cachedDefaultIdentity;
  };
  const identityForPairing = async () => {
    const identity = await resolveDefaultIdentity();
    return {
      ...identity,
      deviceId: await deviceIdFromCertificate(
        coreAdapter,
        certificateDerFromPem(identity.certPem),
      ),
    };
  };
  const clearDefaultIdentity = () => {
    state.cachedDefaultIdentity = null;
  };
  return {
    resolveDefaultIdentity,
    identityForPairing,
    api: createIdentityApi(platformAdapter, clearDefaultIdentity),
  };
}

function stopIncomingService(state: BrowserClientState): Promise<void> {
  const service = state.incomingService;
  state.incomingService = null;
  state.incomingServiceKey = "";
  state.incomingServicePort = null;
  state.incomingListenerEphemeral = false;
  const closing = state.incomingServiceClosing.then(async () => service?.close());
  state.incomingServiceClosing = closing.catch(() => undefined);
  return closing;
}

function backgroundListenerStatus(state: BrowserClientState): BackgroundListenerStatus {
  return {
    active: state.backgroundListenerActive && state.incomingService !== null,
    port: state.incomingServicePort,
    ephemeral: state.incomingListenerEphemeral,
    error: state.incomingListenerError,
  };
}

const backgroundListenerConnectOptions = (port: number): ConnectOptions => ({
  host: "",
  port: 0,
  listenPort: port,
  deviceName: "",
  discoveryMode: "automatic",
  enableRelayFallback: false,
});

const backgroundListenerCoreOptions = (
  identity: SyncpeerIdentityRecord,
): SyncpeerConnectOptions => ({
  host: "",
  port: 0,
  certPem: identity.certPem,
  keyPem: identity.keyPem,
  expectedDeviceId: "",
  deviceName: "",
  sharedFolders: [],
});

async function startBackgroundListenerImpl(
  ctx: IncomingContext,
  listenerOptions?: { listenPort?: number },
): Promise<BackgroundListenerStatus> {
  if (ctx.platformAdapter.incomingSessionOwnedByService || !ctx.coreAdapter.listenTls) {
    ctx.state.backgroundListenerActive = true;
    return backgroundListenerStatus(ctx.state);
  }
  const identity = await ctx.resolveDefaultIdentity();
  ctx.state.backgroundListenerListenPort = localListenPort(
    listenerOptions?.listenPort ?? ctx.state.backgroundListenerListenPort,
  );
  ctx.state.backgroundListenerActive = true;
  try {
    await ensureIncomingServiceImpl(
      ctx,
      backgroundListenerConnectOptions(ctx.state.backgroundListenerListenPort),
      backgroundListenerCoreOptions(identity),
      true,
    );
  } catch (error) {
    ctx.state.backgroundListenerActive = false;
    ctx.state.incomingListenerError = error instanceof Error ? error.message : String(error);
    throw error;
  }
  return backgroundListenerStatus(ctx.state);
}

async function stopBackgroundListenerImpl(ctx: IncomingContext): Promise<void> {
  ctx.state.backgroundListenerActive = false;
  if (!ctx.state.activeConnectOptions) await stopIncomingService(ctx.state);
}

async function selectIncomingDevices(
  ctx: IncomingContext,
  coreOptions: SyncpeerConnectOptions,
  background: boolean,
  connectOptions: ConnectOptions,
) {
  const expectedDeviceId = coreOptions.expectedDeviceId ?? "";
  if (!background && !expectedDeviceId) return null;
  ctx.coreAdapter.log?.("core.incoming.prepare.identity_start", {});
  const localDeviceId = await deviceIdFromCertificate(
    ctx.coreAdapter,
    certificateDerFromPem(coreOptions.certPem),
  );
  ctx.coreAdapter.log?.("core.incoming.prepare.trust_start", {});
  const trustedDevices = await readTrustedDeviceRoster(ctx.platformAdapter);
  ctx.coreAdapter.log?.("core.incoming.prepare.trust_done", {
    deviceCount: trustedDevices.length,
  });
  const approvedDeviceIds = background && !expectedDeviceId
    ? trustedDevices
        .filter((device) => device.state === "active")
        .map((device) => device.syncthingId)
        .filter((id) => id && !sameDeviceId(id, localDeviceId))
    : resolveIncomingPeerDeviceIds(expectedDeviceId, localDeviceId, trustedDevices,
      connectOptions.configuredPeerIds ?? []);
  return { expectedDeviceId, localDeviceId, approvedDeviceIds };
}

async function prepareIncomingOptions(
  ctx: IncomingContext,
  connectOptions: ConnectOptions,
  coreOptions: SyncpeerConnectOptions,
  devices: { expectedDeviceId: string; localDeviceId: string; approvedDeviceIds: string[] },
) {
  const listenPort = localListenPort(connectOptions.listenPort);
  const automaticRelay = automaticRelayConfiguration(connectOptions);
  const key = JSON.stringify([
    devices.localDeviceId,
    devices.approvedDeviceIds,
    coreOptions.certPem,
    coreOptions.keyPem,
    listenPort,
    automaticRelay,
  ]);
  const revision = ctx.platformAdapter.sessionConfigurationRevision?.();
  const prepared = new Map<string, SyncpeerConnectOptions>();
  for (const remote of devices.approvedDeviceIds) {
    try {
      const folders = sameDeviceId(remote, devices.expectedDeviceId) && coreOptions.sharedFolders
        ? coreOptions.sharedFolders
        : (await ctx.platformAdapter.sessionSharedFolders?.(remote)) ?? [];
      logClient(ctx.options.onLog, "client.shared_folders.selected", sharedFolderCounts(folders));
      prepared.set(remote.replace(/[^A-Z2-7]/gi, "").toUpperCase(), {
        ...coreOptions,
        expectedDeviceId: remote,
        sharedFolders: folders,
        folderPasswords: sameDeviceId(remote, devices.expectedDeviceId)
          ? coreOptions.folderPasswords
          : {},
      });
    } catch (error) {
      ctx.coreAdapter.log?.("core.incoming.prepare.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { listenPort, automaticRelay, key, revision, prepared };
}

function incomingConnectionOptions(
  prepared: Map<string, SyncpeerConnectOptions>,
  revision: number | undefined,
  platformAdapter: SyncpeerPlatformAdapter,
) {
  return (remote: string, endpoint: { host: string; port: number }) => {
    if (revision !== platformAdapter.sessionConfigurationRevision?.()) {
      throw new Error("Incoming peer folder preparation changed; reconnect to refresh it.");
    }
    const ready = prepared.get(remote.replace(/[^A-Z2-7]/gi, "").toUpperCase());
    if (!ready) throw new Error("Incoming peer folder preparation is unavailable.");
    return { ...ready, ...endpoint };
  };
}

function handlePreferredIncoming(
  ctx: IncomingContext,
  params: {
    connectOptions: ConnectOptions;
    coreOptions: SyncpeerConnectOptions;
    session: SyncpeerSessionHandle;
    connectedRemoteDeviceId: string;
  },
) {
  const resolvedOptions: ConnectOptions = {
    ...params.connectOptions,
    host: params.coreOptions.host,
    port: params.coreOptions.port,
    cert: params.coreOptions.certPem,
    key: params.coreOptions.keyPem,
    remoteId: params.connectedRemoteDeviceId,
  };
  void prepareBackgroundHandoff(ctx.platformAdapter, resolvedOptions)
    .then(() => ctx.getLifecycle().adopt(params.connectOptions, params.session))
    .then((adopted) => {
      if (!adopted) return;
      ctx.state.activeResolvedConnectOptions = resolvedOptions;
      logClient(ctx.options.onLog, "client.session.incoming.ready", {
        transportKind: params.session.transportKind,
        connectionScope: params.session.connectionScope,
      });
    })
    .catch((error) => {
      void params.session.close().catch(() => undefined);
      ctx.coreAdapter.log?.("core.background.prepare.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
}

function handleBackgroundIncoming(
  ctx: IncomingContext,
  params: {
    session: SyncpeerSessionHandle;
    connectedRemoteDeviceId: string;
    prepared: Map<string, SyncpeerConnectOptions>;
  },
) {
  const preparedOptions = params.prepared.get(
    params.connectedRemoteDeviceId.replace(/[^A-Z2-7]/gi, "").toUpperCase(),
  );
  if (!preparedOptions) {
    void params.session.close().catch(() => undefined);
    return;
  }
  void ctx.getLifecycle().adoptIncoming(preparedOptions, params.session)
    .then((adopted) => {
      if (!adopted) return;
      ctx.state.activeResolvedConnectOptions = preparedOptions;
      logClient(ctx.options.onLog, "client.session.incoming.background_ready", {
        transportKind: params.session.transportKind,
        connectionScope: params.session.connectionScope,
      });
      ctx.options.onIncomingSession?.({
        remoteDeviceId: params.connectedRemoteDeviceId,
        options: preparedOptions,
        session: params.session,
      });
    })
    .catch((error) => {
      void params.session.close().catch(() => undefined);
      ctx.coreAdapter.log?.("core.incoming.adopt.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
}

function createIncomingSessionHandlers(
  ctx: IncomingContext,
  params: {
    connectOptions: ConnectOptions;
    coreOptions: SyncpeerConnectOptions;
    expectedDeviceId: string;
    localDeviceId: string;
    prepared: Map<string, SyncpeerConnectOptions>;
    revision: number | undefined;
    background: boolean;
  },
) {
  return {
    connectionOptions: incomingConnectionOptions(
      params.prepared,
      params.revision,
      ctx.platformAdapter,
    ),
    onSession: (session: SyncpeerSessionHandle, connectedRemoteDeviceId: string) => {
      // A handshake may finish after sharing or membership changes. Never
      // adopt a session configured against a retired approval snapshot.
      if (params.revision !== ctx.platformAdapter.sessionConfigurationRevision?.()) {
        void session.close().catch(() => undefined);
        return;
      }
      // The preferred direction chooses between duplicates, not reachability.
      // Accept a reverse socket only until a healthy preferred session exists.
      // Otherwise adopting the reverse socket would evict the stable winner.
      const matchesExpected = sameDeviceId(connectedRemoteDeviceId, params.expectedDeviceId);
      const current = ctx.getLifecycle().getSession();
      const preferIncoming = matchesExpected &&
        preferredPeerDirection(params.localDeviceId, connectedRemoteDeviceId) === "incoming";
      if (matchesExpected && (preferIncoming || !current || current.isClosed())) {
        handlePreferredIncoming(ctx, { ...params, session, connectedRemoteDeviceId });
        return;
      }
      if (matchesExpected) {
        void session.close().catch(() => undefined);
        return;
      }
      if (params.background) {
        handleBackgroundIncoming(ctx, {
          session,
          connectedRemoteDeviceId,
          prepared: params.prepared,
        });
      }
    },
  };
}

type IncomingListenerParams = {
  certPem: string;
  keyPem: string;
  localDeviceId: string;
  approvedDeviceIds: string[];
  automaticRelay: ReturnType<typeof automaticRelayConfiguration>;
  listenPort: number;
  sessionHandlers: ReturnType<typeof createIncomingSessionHandlers>;
};

function startIncomingPeer(
  ctx: IncomingContext,
  params: IncomingListenerParams,
  port: number,
): Promise<IncomingService> {
  return startIncomingPeerService(ctx.coreAdapter, {
    host: "0.0.0.0",
    port,
    certPem: params.certPem,
    keyPem: params.keyPem,
    localDeviceId: params.localDeviceId,
    approvedDeviceIds: params.approvedDeviceIds,
    automaticRelay: params.automaticRelay,
    ...params.sessionHandlers,
    onPairingSocket: async (accepted) => {
      await accepted.socket.close().catch(() => undefined);
    },
    onUnapprovedPeer: (deviceId) => logClient(ctx.options.onLog,
      "client.incoming.pending_device", { deviceId }),
    onError: (error) => ctx.coreAdapter.log?.("core.incoming.failed", {
      message: error instanceof Error ? error.message : String(error),
    }),
  });
}

async function startIncomingWithFallback(
  ctx: IncomingContext,
  params: IncomingListenerParams,
): Promise<IncomingService> {
  try {
    const started = await startIncomingPeer(ctx, params, params.listenPort);
    ctx.state.incomingListenerEphemeral = false;
    return started;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const bindFailure = /could not listen|eaddrinuse|address already in use/i.test(message);
    if (params.listenPort !== 0 && bindFailure) {
      ctx.coreAdapter.log?.("core.incoming.listen.retry_ephemeral", {
        port: params.listenPort,
      });
      const started = await startIncomingPeer(ctx, params, 0);
      ctx.state.incomingListenerEphemeral = true;
      return started;
    }
    ctx.state.incomingListenerError = message;
    throw error;
  }
}

async function replaceIncomingService(
  ctx: IncomingContext,
  params: IncomingListenerParams & { key: string },
): Promise<IncomingService> {
  const update = ctx.state.incomingServiceUpdate.then(async () => {
    if (ctx.state.incomingService && ctx.state.incomingServiceKey === params.key) {
      ctx.state.incomingService.updateSessionHandlers(params.sessionHandlers);
      return ctx.state.incomingService;
    }
    ctx.coreAdapter.log?.("core.incoming.prepare.previous_close_start", {});
    await stopIncomingService(ctx.state);
    ctx.coreAdapter.log?.("core.incoming.prepare.previous_close_done", {});
    const started = await startIncomingWithFallback(ctx, params);
    ctx.state.incomingService = started;
    ctx.state.incomingServiceKey = params.key;
    ctx.state.incomingServicePort = started.port;
    ctx.state.incomingListenerError = null;
    return ctx.state.incomingService;
  });
  ctx.state.incomingServiceUpdate = update.catch(() => undefined);
  return update;
}

async function ensureIncomingServiceImpl(
  ctx: IncomingContext,
  connectOptions: ConnectOptions,
  coreOptions: SyncpeerConnectOptions,
  background = false,
): Promise<IncomingService | null> {
  if (ctx.platformAdapter.incomingSessionOwnedByService || !ctx.coreAdapter.listenTls) {
    return null;
  }
  const devices = await selectIncomingDevices(ctx, coreOptions, background, connectOptions);
  if (!devices) return null;
  if (!background && !devices.approvedDeviceIds.length) {
    await stopIncomingService(ctx.state);
    return null;
  }
  const prepared = await prepareIncomingOptions(ctx, connectOptions, coreOptions, devices);
  const sessionHandlers = createIncomingSessionHandlers(ctx, {
    ...devices,
    ...prepared,
    connectOptions,
    coreOptions,
    background,
  });
  if (prepared.revision !== ctx.platformAdapter.sessionConfigurationRevision?.()) {
    throw new Error("Incoming peer folder preparation changed before the listener started.");
  }
  return replaceIncomingService(ctx, {
    key: prepared.key,
    listenPort: prepared.listenPort,
    certPem: coreOptions.certPem,
    keyPem: coreOptions.keyPem,
    localDeviceId: devices.localDeviceId,
    approvedDeviceIds: devices.approvedDeviceIds,
    automaticRelay: prepared.automaticRelay,
    sessionHandlers,
  });
}

function createIncomingController(ctx: IncomingContext): IncomingRuntime {
  const stop = () => stopIncomingService(ctx.state);
  const status = () => backgroundListenerStatus(ctx.state);
  const start = (options?: { listenPort?: number }) => startBackgroundListenerImpl(ctx, options);
  const stopListener = () => stopBackgroundListenerImpl(ctx);
  const ensure = (
    connectOptions: ConnectOptions,
    coreOptions: SyncpeerConnectOptions,
    background = false,
  ) => ensureIncomingServiceImpl(ctx, connectOptions, coreOptions, background);
  return {
    ensureIncomingService: ensure,
    stopIncomingService: stop,
    startBackgroundListener: start,
    stopBackgroundListener: stopListener,
    backgroundListenerStatus: status,
    api: {
      startBackgroundListener: start,
      stopBackgroundListener: stopListener,
      backgroundListenerStatus: status,
    },
  };
}

/** Unreadable encrypted permissions must never be treated as an empty roster.
 * An actually empty roster can still explicitly admit a newly selected peer. */
async function readTrustedDeviceRoster(adapter: SyncpeerPlatformAdapter): Promise<OwnedSpaceDevice[]> {
  if (!adapter.ownedDevices) return [];
  try {
    return await adapter.ownedDevices();
  } catch {
    const error = new Error(
      "Encrypted peer permissions are unavailable. Restore local storage before connecting.",
    );
    error.name = "ProtectedPeerRosterUnavailableError";
    throw error;
  }
}

function assertTrustedPeer(normalized: ConnectOptions, trustedDevices: OwnedSpaceDevice[]) {
  if (
    normalized.remoteId &&
    !resolveApprovedPeerDeviceIds(normalized.remoteId, trustedDevices)
      .some((id) => sameDeviceId(id, normalized.remoteId!))
  ) {
    throw new Error("Peer identity is revoked, retired, or not authorized for this connection.");
  }
}

function missingCredential(label: "cert" | "key", defaultIdentityError: string | null) {
  const suffix = defaultIdentityError
    ? ` Default identity lookup failed: ${defaultIdentityError}`
    : "";
  return new Error(`Missing ${label}. Provide PEM text or a readable file path.${suffix}`);
}

async function resolveSessionCredentials(
  ctx: SessionContext,
  normalized: ConnectOptions,
): Promise<{ certPem: string; keyPem: string }> {
  let certPem = normalized.cert
    ? await resolvePemValue(ctx.platformAdapter, "cert", normalized.cert)
    : null;
  let keyPem = normalized.key
    ? await resolvePemValue(ctx.platformAdapter, "key", normalized.key)
    : null;
  let defaultIdentityError: string | null = null;
  if (!certPem || !keyPem) {
    try {
      const identity = await ctx.resolveDefaultIdentity();
      certPem ??= identity.certPem;
      keyPem ??= identity.keyPem;
    } catch (error) {
      defaultIdentityError = error instanceof Error ? error.message : String(error);
    }
  }
  if (!certPem) throw missingCredential("cert", defaultIdentityError);
  if (!keyPem) throw missingCredential("key", defaultIdentityError);
  return { certPem, keyPem };
}

async function resolveSessionFolders(ctx: SessionContext, normalized: ConnectOptions) {
  const sharedFolders = normalized.sharedFolders ??
    await ctx.platformAdapter.sessionSharedFolders?.(normalized.remoteId ?? "");
  logClient(ctx.options.onLog, "client.shared_folders.selected", {
    ...sharedFolderCounts(sharedFolders ?? []),
    folderPasswordCount: Object.keys(normalized.folderPasswords ?? {}).length,
  });
  return sharedFolders;
}

function buildCoreConnectOptions(
  normalized: ConnectOptions,
  credentials: { certPem: string; keyPem: string },
  sharedFolders: ConnectOptions["sharedFolders"],
): SyncpeerConnectOptions {
  return {
    host: normalized.host,
    port: normalized.port,
    discoveryMode: normalized.discoveryMode,
    discoveryServer: normalized.discoveryServer,
    certPem: credentials.certPem,
    keyPem: credentials.keyPem,
    expectedDeviceId: normalized.remoteId,
    deviceName: normalized.deviceName,
    timeoutMs: normalized.timeoutMs,
    enableRelayFallback: normalized.enableRelayFallback,
    relayOnly: normalized.relayOnly,
    quicOnly: normalized.quicOnly,
    folderPasswords: normalized.folderPasswords,
    sharedFolders,
  };
}

async function prepareIncomingListener(
  ctx: SessionContext,
  connectOptions: ConnectOptions,
  coreOptions: SyncpeerConnectOptions,
) {
  try {
    return {
      service: await ctx.incoming.ensureIncomingService(connectOptions, coreOptions),
      failure: undefined as unknown,
    };
  } catch (error) {
    ctx.coreAdapter.log?.("core.incoming.listen.failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return { service: null, failure: error };
  }
}

async function waitForPreferredIncoming(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  normalized: ConnectOptions,
  coreOptions: SyncpeerConnectOptions,
  service: IncomingService | null,
  signal: AbortSignal,
) {
  const remoteId = normalized.remoteId;
  if (!service || !remoteId) return undefined;
  const localDeviceId = await deviceIdFromCertificate(
    ctx.coreAdapter,
    certificateDerFromPem(coreOptions.certPem),
  );
  if (preferredPeerDirection(localDeviceId, remoteId) !== "incoming") return undefined;
  // Direction is a duplicate-session preference, not a reachability constraint.
  // A passive peer (including ordinary Syncthing) may never dial us.
  const graceMs = Math.min(750, Math.max(0, (coreOptions.timeoutMs ?? 15000) / 4));
  const deadline = Date.now() + graceMs;
  while (!signal.aborted && Date.now() < deadline) {
    const active = lifecycle.getSession();
    if (active && sameDeviceId(active.remoteDeviceId, remoteId) && !active.isClosed()) {
      return active;
    }
    const services = [...new Set([ctx.state.incomingService, service])];
    const candidate = services.flatMap((value) => value?.activeSessions() ?? []).find((value) =>
      sameDeviceId(value.remoteDeviceId, remoteId) && !value.session.isClosed());
    if (candidate) return candidate.session;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (signal.aborted) {
    const error = new Error("Connection attempt was cancelled.");
    error.name = "AbortError";
    throw error;
  }
  return undefined;
}

async function openCoreSession(
  ctx: SessionContext,
  coreOptions: SyncpeerConnectOptions,
  signal: AbortSignal,
  listenerFailure: unknown,
  listenPort: number,
) {
  try {
    return await ctx.coreClient.openSession(coreOptions, signal);
  } catch (error) {
    if (listenerFailure) {
      throw new AggregateError(
        [error, listenerFailure],
        `Could not connect to the peer or start the incoming LAN listener on TCP port ${listenPort}.`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function admitOutgoingSession(
  session: SyncpeerSessionHandle,
  normalized: ConnectOptions,
  service: IncomingService | null,
) {
  if (!service || !normalized.remoteId) return session;
  const remoteId = normalized.remoteId;
  const admitted = await service.admitOutgoing(remoteId, session.connectedVia, session);
  if (admitted) return session;
  const selected = service.activeSessions().find(candidate => sameDeviceId(candidate.remoteDeviceId, remoteId));
  if (!selected) {
    throw new Error("The authenticated peer session was replaced before it became active.");
  }
  return selected.session;
}

async function prepareSession(ctx: SessionContext, connectOptions: ConnectOptions) {
  const normalized = normalizeConnectOptions(connectOptions);
  ctx.coreAdapter.log?.("core.session.open.trust_start", {});
  const trustedDevices = await readTrustedDeviceRoster(ctx.platformAdapter);
  ctx.coreAdapter.log?.("core.session.open.trust_done", {
    deviceCount: trustedDevices.length,
  });
  assertTrustedPeer(normalized, trustedDevices);
  const credentials = await resolveSessionCredentials(ctx, normalized);
  const sharedFolders = await resolveSessionFolders(ctx, normalized);
  const coreOptions = buildCoreConnectOptions(normalized, credentials, sharedFolders);
  return { normalized, credentials, coreOptions };
}

async function openSessionImpl(
  ctx: SessionContext,
  getLifecycle: () => ConnectionLifecycle<ConnectOptions>,
  connectOptions: ConnectOptions,
  signal: AbortSignal,
): Promise<SyncpeerSessionHandle> {
  const { normalized, credentials, coreOptions } = await prepareSession(ctx, connectOptions);
  if (ctx.platformAdapter.serviceSessionCommand) {
    const resolved = { ...normalized, cert: credentials.certPem, key: credentials.keyPem };
    const session = await createServiceOwnedSession(ctx.platformAdapter.serviceSessionCommand,
      resolved, signal, undefined, ctx.platformAdapter.subscribeServiceSessionEvents);
    ctx.state.activeResolvedConnectOptions = resolved;
    await prepareBackgroundHandoff(ctx.platformAdapter, resolved);
    return session;
  }
  const listener = await prepareIncomingListener(ctx, connectOptions, coreOptions);
  const preferred = await waitForPreferredIncoming(
    ctx,
    getLifecycle(),
    normalized,
    coreOptions,
    listener.service,
    signal,
  );
  if (preferred) return preferred;
  let session: SyncpeerSessionHandle;
  try {
    session = await openCoreSession(
      ctx, coreOptions, signal, listener.failure, connectOptions.listenPort ?? 22000,
    );
  } catch (error) {
    // A reverse-direction incoming session may win while the preferred outbound
    // dial is in flight. Surface that adopted session to the caller rather than
    // reporting an outbound timeout and leaving the UI stuck in "connecting".
    const incoming = getLifecycle().getSession();
    if (!incoming || incoming.isClosed() ||
      !normalized.remoteId || !sameDeviceId(incoming.remoteDeviceId, normalized.remoteId)) {
      throw error;
    }
    logClient(ctx.options.onLog, "client.session.incoming.fallback", {});
    return incoming;
  }
  session = await admitOutgoingSession(session, normalized, listener.service);
  ctx.state.activeResolvedConnectOptions = {
    ...normalized,
    cert: credentials.certPem,
    key: credentials.keyPem,
  };
  await prepareBackgroundHandoff(ctx.platformAdapter, ctx.state.activeResolvedConnectOptions);
  logClient(ctx.options.onLog, "client.session.open.ready", {
    transportKind: session.transportKind,
    connectionScope: session.connectionScope,
  });
  return session;
}

async function refreshSessionConfiguration(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  requestedRevision: number | undefined,
) {
  if (requestedRevision !== ctx.platformAdapter.sessionConfigurationRevision?.()) return;
  // Retire sessions already admitted by the incoming listener even if preparing
  // the replacement configuration fails. The listener itself remains bound;
  // its revision guard rejects stale connections until it is refreshed.
  await Promise.allSettled((ctx.state.incomingService?.activeSessions() ?? [])
    .map(({ session }) => session.close()));
  const currentOptions = ctx.state.activeConnectOptions ?? ctx.state.activeResolvedConnectOptions;
  if (!currentOptions) return;
  try {
    await lifecycle.ensureSession(currentOptions);
  } catch (error) {
    ctx.coreAdapter.log?.("core.session.refresh.failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Stable diagnostics categories avoid copying remote error text, addresses or credentials. */
const classifySessionIssue = (message?: string | null): string | null => {
  if (!message) return null;
  const categories = [
    ["authorization", /not authorized|revoked|not paired|not approved|unknown device|not configured|not in config|access denied|remote peer rejected this device/i],
    ["timeout", /timeout|timed out|deadline/i],
    ["credentials", /password|credential|decrypt/i],
    ["network", /network|offline|unreachable|refused/i],
    ["service", /service|worker|binder|runtime unavailable|webview/i],
    ["closed", /closed|disconnected|stopped|cancelled|suspended/i],
  ] as const;
  return categories.find(([, pattern]) => pattern.test(message))?.[0] ?? "other";
};

function createSessionLifecycle(
  ctx: SessionContext,
  open: (connectOptions: ConnectOptions, signal: AbortSignal) => Promise<SyncpeerSessionHandle>,
) {
  const lifecycle = createConnectionLifecycle<ConnectOptions>({
    serviceOwnsSession: !!ctx.platformAdapter.serviceSessionCommand,
    shouldRetry: error => !(error instanceof Error &&
      error.name === "ProtectedPeerRosterUnavailableError"),
    open,
    keyFor: (connectOptions) => serializeConnectionKey(
      normalizeConnectOptions(connectOptions),
      connectOptions.cert ?? "default-cert",
      connectOptions.key ?? "default-key",
      ctx.platformAdapter.sessionConfigurationRevision?.() ?? 0,
    ),
  });
  let previousPhase: string | undefined;
  lifecycle.subscribe(state => {
    if (state.phase === previousPhase) return;
    ctx.coreAdapter.log?.("core.session.lifecycle.transition", {
      from: previousPhase ?? "initial", to: state.phase,
      attempt: state.attempt, closureCategory: classifySessionIssue(state.closureReason),
    });
    previousPhase = state.phase;
  });
  ctx.platformAdapter.onSessionConfigurationChange?.(() => {
    const requestedRevision = ctx.platformAdapter.sessionConfigurationRevision?.();
    ctx.state.sessionConfigurationRefresh = ctx.state.sessionConfigurationRefresh.then(
      () => refreshSessionConfiguration(ctx, lifecycle, requestedRevision),
    );
  });
  return lifecycle;
}

function createRemoteFsLike(ctx: SessionContext, lifecycle: ConnectionLifecycle<ConnectOptions>) {
  return createRecoveringRemoteFs({
    getOptions: () => ctx.state.activeConnectOptions,
    ensureSession: (options) => lifecycle.ensureSession(options),
    getFocusedFolderId: () => ctx.state.focusedFolderId,
    setFocusedFolderId: (folderId) => { ctx.state.focusedFolderId = folderId; },
    getActiveSession: lifecycle.getSession,
  });
}

function withSessionOperation<TResult>(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  connectOptions: ConnectOptions | null,
  operation: (session: SyncpeerSessionHandle) => Promise<TResult>,
) {
  return withMetadataSession(
    connectOptions,
    async (options) => {
      const session = await lifecycle.ensureSession(options);
      await session.updateFolderPasswords?.(normalizeConnectOptions(options).folderPasswords ?? {});
      return session;
    },
    ctx.state.focusedFolderId,
    operation,
  );
}

/**
 * Stop the service-owned background session before the foreground session resumes.
 * A rejected or stalled native stop must not gate the lifecycle: every later connect
 * would fail immediately with "Connection is suspended or offline."
 */
async function stopBackgroundHandoff(ctx: SessionContext): Promise<void> {
  const stopping = ctx.platformAdapter.stopBackgroundSession?.();
  if (!stopping) return;
  const timeoutMs = 15_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(
      `Background session stop did not finish within ${timeoutMs} ms.`,
    ), timeoutMs);
  });
  const failure = stopping.then(
    () => null,
    (error: unknown) => error instanceof Error ? error.message : String(error),
  );
  const reason = await Promise.race([failure, stalled]);
  if (timer !== undefined) clearTimeout(timer);
  if (reason === null) return;
  ctx.coreAdapter.log?.("core.background.stop.failed", {
    message: reason || "Background session stop failed.",
  });
}

async function setSessionForegroundImpl(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  foreground: boolean,
) {
  ctx.coreAdapter.log?.("core.session.visibility.changed", {
    foreground, lifecyclePhase: lifecycle.getState().phase,
  });
  if (ctx.platformAdapter.serviceSessionCommand) {
    if (foreground) {
      // The service owns the socket throughout Activity visibility changes.
      ctx.state.backgroundSessionStarted = false;
      await ctx.platformAdapter.serviceSessionCommand({ operation: "uiVisible" });
      await lifecycle.setForeground(true);
      await prepareBackgroundHandoff(ctx.platformAdapter, ctx.state.activeResolvedConnectOptions);
      return;
    }
    // Disallow new proxy dials before any asynchronous native handoff. Existing
    // service-owned sockets and in-flight transfers remain attached.
    await lifecycle.setForeground(false);
    await ctx.platformAdapter.serviceSessionCommand({ operation: "uiHidden" });
    const options = backgroundSessionOptions(ctx.state.activeResolvedConnectOptions);
    if (options) await ctx.platformAdapter.startBackgroundSession?.(options);
    return;
  }
  if (foreground) {
    // Resuming must not wait for the native stop: the service worker also runs
    // document I/O, so a busy or stalled stop delayed the lifecycle for seconds
    // and every connect in between failed with "Connection is suspended or offline."
    if (ctx.state.backgroundSessionStarted) {
      ctx.state.backgroundSessionStarted = false;
      void stopBackgroundHandoff(ctx);
    }
    await lifecycle.setForeground(true);
    await prepareBackgroundHandoff(ctx.platformAdapter, ctx.state.activeResolvedConnectOptions);
    return;
  }
  const backgroundOptions = backgroundSessionOptions(ctx.state.activeResolvedConnectOptions);
  const backgroundSession = backgroundOptions && ctx.platformAdapter.startBackgroundSession
    ? ctx.platformAdapter.startBackgroundSession(backgroundOptions)
    : null;
  if (backgroundSession) {
    ctx.state.backgroundSessionStarted = true;
    void backgroundSession.catch(() => {
      ctx.state.backgroundSessionStarted = false;
    });
  }
  if (ctx.platformAdapter.startBackgroundSession) {
    await lifecycle.setTransferActive(false);
  }
  await lifecycle.setForeground(false);
  await ctx.incoming.stopIncomingService();
  if (backgroundSession) await backgroundSession;
}

async function releaseLocalCopyImpl(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  folderId: string,
  mode: "safe" | "dangerous",
  confirmedText = "",
) {
  if (!ctx.platformAdapter.releaseLocalCopy) {
    throw new Error("Local copy release is unavailable on this platform.");
  }
  const handoff = mode === "safe" && !!ctx.platformAdapter.startBackgroundSession && !ctx.platformAdapter.serviceSessionCommand;
  if (handoff && !ctx.state.activeResolvedConnectOptions) {
    throw new Error("Connect to a peer before verifying online copies.");
  }
  try {
    if (handoff) await setSessionForegroundImpl(ctx, lifecycle, false);
    const sessions = [
      ...(ctx.state.incomingService?.activeSessions().map((value) => value.session) ?? []),
      ...(lifecycle.getSession() ? [lifecycle.getSession()!] : []),
    ].filter((session) => !session.isClosed());
    await ctx.platformAdapter.releaseLocalCopy(folderId, mode, confirmedText, sessions);
    if (!handoff) {
      await lifecycle.disconnect();
      await ctx.incoming.stopIncomingService();
    }
  } finally {
    if (handoff) await setSessionForegroundImpl(ctx, lifecycle, true);
  }
}

async function connectAndSyncImpl(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  remoteFsLike: ReturnType<typeof createRemoteFsLike>,
  connectOptions: ConnectOptions,
) {
  ctx.state.activeConnectOptions = connectOptions;
  await lifecycle.connect(connectOptions);
  return remoteFsLike;
}

async function connectAndGetOverviewImpl(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  connectOptions: ConnectOptions,
) {
  rememberLocalFolderPasswords(ctx, connectOptions);
  const overview = await withSessionOperation(
    ctx,
    lifecycle,
    connectOptions,
    (session) => toConnectionOverview(session),
  );
  ctx.state.activeConnectOptions = connectOptions;
  return overview;
}

async function connectAndGetFolderVersionsImpl(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
  connectOptions: ConnectOptions,
) {
  rememberLocalFolderPasswords(ctx, connectOptions);
  const versions = await withSessionOperation(
    ctx,
    lifecycle,
    connectOptions,
    (session) => Promise.resolve(session.remoteFs.listFolderSyncStates?.() ?? []),
  );
  ctx.state.activeConnectOptions = connectOptions;
  return versions;
}

async function disconnectSessionImpl(
  ctx: SessionContext,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
) {
  ctx.coreAdapter.log?.("core.session.disconnect.requested", {
    lifecyclePhase: lifecycle.getState().phase,
  });
  ctx.state.activeConnectOptions = null;
  ctx.state.activeResolvedConnectOptions = null;
  ctx.state.focusedFolderId = null;
  // The native stop both clears the prepared Android background request and
  // closes its one peer socket. Never race a separate RPC disconnect against it.
  if (!ctx.state.backgroundListenerActive) {
    ctx.state.backgroundSessionStarted = false;
    if (ctx.platformAdapter.serviceSessionCommand) {
      await ctx.platformAdapter.stopBackgroundSession?.();
    } else {
      await stopBackgroundHandoff(ctx);
    }
  }
  await lifecycle.disconnect();
  if (ctx.state.backgroundListenerActive) {
    await ctx.incoming.startBackgroundListener({
      listenPort: ctx.state.backgroundListenerListenPort,
    });
  } else {
    await ctx.incoming.stopIncomingService();
  }
}

function subscribePeerStatusImpl(
  ctx: SessionContext,
  listener: (event: ServiceSessionStatusEvent) => void,
): () => void {
  const subscribe = ctx.platformAdapter.subscribeServiceSessionEvents;
  if (!subscribe) return () => undefined;
  let active = true;
  let unsubscribe: () => void = () => undefined;
  let previousStatus = "";
  let previousRevision = -1;
  let previousUpdatedAtMs: number | undefined;
  let previousSyncStatus = "";
  void subscribe(value => {
    if (!active) return;
    const event = parseServiceSessionStatusEvent(value);
    if (!event) return;
    // Native notifications cross a queued bridge and can arrive out of
    // order (observed revision 6 before 5 on Android). A stale waiting/error
    // snapshot must not regress the current connected state. A later process
    // restart may reset the revision counter, so use native timestamps first.
    const stale = event.updatedAtMs !== undefined && previousUpdatedAtMs !== undefined
      ? event.updatedAtMs < previousUpdatedAtMs ||
        (event.updatedAtMs === previousUpdatedAtMs && event.revision <= previousRevision)
      : event.revision <= previousRevision;
    if (stale) return;
    previousRevision = event.revision;
    previousUpdatedAtMs = event.updatedAtMs;
    const errorCategory = classifySessionIssue(event.error);
    const peerErrorCategory = classifySessionIssue(event.peerError);
    // Native service errors may contain peer addresses or secret-bearing context.
    // Only the classified categories are safe to record in diagnostic events.
    const status = [event.phase, event.active, event.foreground,
      event.peerPhase, errorCategory, peerErrorCategory].join(":");
    if (status !== previousStatus) {
      ctx.coreAdapter.log?.("core.android.service.status", {
        phase: event.phase, active: event.active, foreground: event.foreground,
        peerPhase: event.peerPhase ?? null,
        errorCategory, peerErrorCategory, revision: event.revision,
      });
      previousStatus = status;
    }
    if (event.sync) {
      const syncState = [event.sync.runId, event.sync.stage, event.sync.folderOrdinal,
        event.sync.itemOrdinal, event.sync.stalled, event.sync.resultCount,
        event.sync.problemCount, event.sync.waitingCount,
        event.sync.stalled ? Math.floor(event.sync.idleMs / 60000) : 0,
        Math.floor(event.sync.transferredBytes / (256 * 1024))].join(":");
      if (syncState !== previousSyncStatus) {
        ctx.coreAdapter.log?.("core.android.service.sync", event.sync);
        previousSyncStatus = syncState;
      }
    }
    listener(event);
  }).then(cleanup => {
    if (active) unsubscribe = cleanup;
    else cleanup();
  }, () => undefined);
  return () => {
    active = false;
    unsubscribe();
    unsubscribe = () => undefined;
  };
}

async function verifyFolderPasswordInSession(
  ctx: SessionContext, lifecycle: ConnectionLifecycle<ConnectOptions>,
  folderId: string, folderPasswords: Record<string, string>,
): Promise<FolderInfo> {
  const session = lifecycle.getSession();
  if (!session || session.isClosed() || !session.verifyFolderPassword) {
    throw new Error("Connect to the authenticated peer before verifying a folder password.");
  }
  const folder = (await session.remoteFs.listFolders()).find(item => item.id === folderId);
  if (!folder || !folder.encrypted) throw new Error("Connected peer does not offer this encrypted folder.");
  await session.verifyFolderPassword(folderId, folderPasswords[folderId] ?? "");
  if (session.isClosed()) throw new Error("Peer disconnected during folder-password verification.");
  return folder;
}

function createSessionController(ctx: SessionContext): SessionRuntime {
  const lifecycle = createSessionLifecycle(ctx, (connectOptions, signal) =>
    openSessionImpl(ctx, () => lifecycle, connectOptions, signal));
  const remoteFsLike = createRemoteFsLike(ctx, lifecycle);
  return {
    lifecycle,
    api: {
      connectAndSync: (connectOptions) =>
        connectAndSyncImpl(ctx, lifecycle, remoteFsLike, connectOptions),
      connectAndGetOverview: (connectOptions) =>
        connectAndGetOverviewImpl(ctx, lifecycle, connectOptions),
      connectAndGetFolderVersions: (connectOptions) =>
        connectAndGetFolderVersionsImpl(ctx, lifecycle, connectOptions),
      verifyFolderPassword: (folderId, passwords) =>
        verifyFolderPasswordInSession(ctx, lifecycle, folderId, passwords),
      disconnect: () => disconnectSessionImpl(ctx, lifecycle),
      releaseLocalCopy: (folderId, mode, confirmedText) =>
        releaseLocalCopyImpl(ctx, lifecycle, folderId, mode, confirmedText),
      setForeground: (foreground) => setSessionForegroundImpl(ctx, lifecycle, foreground),
      subscribeLifecycle: lifecycle.subscribe,
      subscribePeerStatus: listener => subscribePeerStatusImpl(ctx, listener),
      setOnline: lifecycle.setOnline,
      setTransferActive: lifecycle.setTransferActive,
      acknowledgeCachedSync: ctx.platformAdapter.acknowledgeCachedSync,
    },
  };
}

function pairingRelayAddress(ctx: PairingContext, pairingOptions: PairingInvitationOptions) {
  const relayAddress = pairingOptions.advertisedHost.startsWith("relay://")
    ? relayPairingEndpoint(pairingOptions.advertisedHost)
    : null;
  if (relayAddress ? !ctx.coreAdapter.listenRelay : !ctx.coreAdapter.listenTls) {
    throw new Error(relayAddress
      ? "This platform cannot accept relay pairing connections."
      : "This platform cannot accept LAN pairing connections.");
  }
  if (!relayAddress) {
    advertisedPairingEndpoint(pairingOptions.advertisedHost, pairingOptions.port || 22000);
  }
  return relayAddress;
}

async function resetForPairing(ctx: PairingContext) {
  await ctx.platformAdapter.stopBackgroundSession?.();
  ctx.state.activeConnectOptions = null;
  ctx.state.activeResolvedConnectOptions = null;
  ctx.state.focusedFolderId = null;
  await ctx.lifecycle.disconnect();
  await ctx.incoming.stopIncomingService();
}

function createPairingAcceptHandler(
  ctx: PairingContext,
  identity: SyncpeerIdentityRecord & { deviceId: string },
  pairingOptions: PairingInvitationOptions,
  session: PairingSession,
): PairingSocketHandler {
  return async (accepted, remoteDeviceId) => {
    if (session.settled) {
      throw new Error("Pairing invitation is unavailable or already used.");
    }
    logClient(ctx.options.onLog, "client.pairing.accept.socket", {});
    try {
      const invitationRecord = await session.invitationReady.promise;
      logClient(ctx.options.onLog, "client.pairing.accept.transfer_start", {});
      const result = await acceptPairingTransfer({
        subtle: crypto.subtle,
        socket: accepted.socket,
        invitation: invitationRecord,
        verifiedRemoteId: remoteDeviceId,
        createTransfer: (joiningDevice) =>
          ctx.platformAdapter.exportPairingTransfer!(identity.deviceId, joiningDevice),
        randomBytes: ctx.coreAdapter.randomBytes,
        confirm: pairingOptions.confirm,
      });
      logClient(ctx.options.onLog, "client.pairing.accept.transfer_done", {});
      session.settled = true;
      session.completion.resolve({ remoteDeviceId: result.remoteDeviceId });
      setTimeout(() => { void ctx.incoming.stopIncomingService(); }, 0);
    } catch (error) {
      logClient(ctx.options.onLog, "client.pairing.accept.failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      session.settled = true;
      session.completion.reject(error);
      throw error;
    }
  };
}

async function startPairingListener(
  ctx: PairingContext,
  relayAddress: string | null,
  pairingOptions: PairingInvitationOptions,
  identity: SyncpeerIdentityRecord & { deviceId: string },
  onPairingSocket: PairingSocketHandler,
) {
  ctx.state.incomingService = await startIncomingPeerService(ctx.coreAdapter, {
    mode: relayAddress ? "relay" : "direct",
    ...(relayAddress ? { relayAddress } : {}),
    host: "0.0.0.0",
    port: pairingOptions.port ?? 22000,
    certPem: identity.certPem,
    keyPem: identity.keyPem,
    localDeviceId: identity.deviceId,
    approvedDeviceIds: [],
    connectionOptions: () => {
      throw new Error("A pairing invitation does not approve BEP access.");
    },
    onSession: (session) => { void session.close(); },
    onPairingSocket,
  });
  ctx.state.incomingServiceKey = "pairing";
}

async function publishPairingInvitation(
  ctx: PairingContext,
  identity: SyncpeerIdentityRecord & { deviceId: string },
  relayAddress: string | null,
  pairingOptions: PairingInvitationOptions,
  session: PairingSession,
) {
  try {
    const advertisedEndpoint = relayAddress ?? advertisedPairingEndpoint(
      pairingOptions.advertisedHost,
      ctx.state.incomingService!.port,
    );
    const invitation = await createPairingInvitation(
      crypto.subtle,
      ctx.coreAdapter.randomBytes,
      identity.deviceId,
      advertisedEndpoint,
      Date.now() + (pairingOptions.expiresInMs ?? 5 * 60_000),
    );
    session.invitationReady.resolve(invitation);
    return invitation;
  } catch (error) {
    session.settled = true;
    session.invitationReady.reject(error);
    void session.completion.promise.catch(() => undefined);
    await ctx.incoming.stopIncomingService();
    throw error;
  }
}

async function startPairingInvitationImpl(
  ctx: PairingContext,
  pairingOptions: PairingInvitationOptions,
) {
  const relayAddress = pairingRelayAddress(ctx, pairingOptions);
  if (!ctx.platformAdapter.exportPairingTransfer) {
    throw new Error("Personal-space pairing storage is unavailable.");
  }
  const identity = await ctx.identityForPairing();
  await resetForPairing(ctx);
  const completion = deferred<{ remoteDeviceId: string }>();
  const invitationReady = deferred<InvitationRecord>();
  void invitationReady.promise.catch(() => undefined);
  const session: PairingSession = { settled: false, completion, invitationReady };
  await startPairingListener(
    ctx,
    relayAddress,
    pairingOptions,
    identity,
    createPairingAcceptHandler(ctx, identity, pairingOptions, session),
  );
  const invitation = await publishPairingInvitation(
    ctx,
    identity,
    relayAddress,
    pairingOptions,
    session,
  );
  return finishPairingInvitation(ctx, session, invitation);
}

function finishPairingInvitation(
  ctx: PairingContext,
  session: PairingSession,
  invitation: InvitationRecord,
) {
  session.timer = setTimeout(() => {
    if (!session.settled) {
      session.settled = true;
      session.completion.reject(new Error("Pairing invitation expired."));
    }
    void ctx.incoming.stopIncomingService();
  }, Math.max(0, invitation.invitation.expiresAt - Date.now()));
  void session.completion.promise
    .finally(() => { if (session.timer) clearTimeout(session.timer); })
    .catch(() => undefined);
  return {
    invitation: invitation.invitation,
    completed: session.completion.promise,
    cancel: async () => {
      if (!session.settled) {
        session.settled = true;
        session.completion.reject(new Error("Pairing invitation cancelled."));
      }
      await ctx.incoming.stopIncomingService();
    },
  };
}

async function connectPairingSocket(
  ctx: PairingContext,
  pairingOptions: PairingJoinOptions,
  identity: SyncpeerIdentityRecord & { deviceId: string },
  relayAddress: string | null,
) {
  if (relayAddress) {
    if (!ctx.coreAdapter.connectRelay) {
      throw new Error("This platform cannot join relay pairing connections.");
    }
    return (await connectRelayWithRetry(ctx.coreAdapter, {
      relayAddress,
      expectedDeviceId: pairingOptions.invitation.deviceId,
      certPem: identity.certPem,
      keyPem: identity.keyPem,
      alpnProtocols: ["syncpeer-pairing/1"],
    })).socket;
  }
  return ctx.coreAdapter.connectTls({
    ...pairingEndpoint(pairingOptions.invitation.endpoint),
    certPem: identity.certPem,
    keyPem: identity.keyPem,
    alpnProtocols: ["syncpeer-pairing/1"],
  });
}

async function completePairingJoin(
  ctx: PairingContext,
  socket: SyncpeerTlsSocket,
  pairingOptions: PairingJoinOptions,
  identity: SyncpeerIdentityRecord & { deviceId: string },
) {
  try {
    const verifiedRemoteId = await deviceIdFromCertificate(
      ctx.coreAdapter,
      await socket.peerCertificateDer(),
    );
    logClient(ctx.options.onLog, "client.pairing.join.transfer_start", {});
    const joined = await joinPersonalSpace({
      subtle: crypto.subtle,
      socket,
      invitation: pairingOptions.invitation,
      localDeviceId: identity.deviceId,
      verifiedRemoteId,
      randomBytes: ctx.coreAdapter.randomBytes,
      confirm: pairingOptions.confirm,
    });
    logClient(ctx.options.onLog, "client.pairing.join.transfer_done", {});
    logClient(ctx.options.onLog, "client.pairing.join.import_start", {});
    await ctx.platformAdapter.importPairingTransfer!(
      joined.transfer,
      joined.deviceIdentity,
      pairingOptions.password,
      pairingOptions.remember,
    );
    logClient(ctx.options.onLog, "client.pairing.join.import_done", {});
    return { remoteDeviceId: verifiedRemoteId };
  } catch (error) {
    logClient(ctx.options.onLog, "client.pairing.join.failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await socket.close().catch(() => undefined);
  }
}

async function joinPairingInvitationImpl(
  ctx: PairingContext,
  pairingOptions: PairingJoinOptions,
) {
  if (!ctx.platformAdapter.importPairingTransfer) {
    throw new Error("Personal-space pairing storage is unavailable.");
  }
  logClient(ctx.options.onLog, "client.pairing.join.started", {});
  const identity = await ctx.identityForPairing();
  const relayAddress = pairingOptions.invitation.endpoint.startsWith("relay://")
    ? relayPairingEndpoint(pairingOptions.invitation.endpoint)
    : null;
  const socket = await connectPairingSocket(ctx, pairingOptions, identity, relayAddress);
  logClient(ctx.options.onLog, "client.pairing.join.connected", {});
  return completePairingJoin(ctx, socket, pairingOptions, identity);
}

function createPairingController(ctx: PairingContext) {
  return {
    api: {
      startPairingInvitation: (pairingOptions: PairingInvitationOptions) =>
        startPairingInvitationImpl(ctx, pairingOptions),
      joinPairingInvitation: (pairingOptions: PairingJoinOptions) =>
        joinPairingInvitationImpl(ctx, pairingOptions),
    },
  };
}

function createFavoriteProfileApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    listFavorites: async (): Promise<FavoriteRecord[]> => platformAdapter.listFavorites
      ? platformAdapter.listFavorites()
      : throwMissingAdapter("listFavorites"),
    upsertFavorite: async (favorite: FavoriteRecord): Promise<FavoriteRecord[]> =>
      platformAdapter.upsertFavorite
        ? platformAdapter.upsertFavorite(favorite)
        : throwMissingAdapter("upsertFavorite"),
    removeFavorite: async (key: string): Promise<FavoriteRecord[]> =>
      platformAdapter.removeFavorite
        ? platformAdapter.removeFavorite(key)
        : throwMissingAdapter("removeFavorite"),
    loadProfileSettings: async () => platformAdapter.loadProfileSettings
      ? platformAdapter.loadProfileSettings()
      : throwMissingAdapter("loadProfileSettings"),
    saveProfileSettings: async (settings: Parameters<NonNullable<SyncpeerPlatformAdapter["saveProfileSettings"]>>[0]) =>
      platformAdapter.saveProfileSettings
        ? platformAdapter.saveProfileSettings(settings)
        : throwMissingAdapter("saveProfileSettings"),
    loadDirectorySnapshot: async (folderId: string, sourceDeviceId: string, path: string) =>
      platformAdapter.loadDirectorySnapshot
        ? platformAdapter.loadDirectorySnapshot(folderId, sourceDeviceId, path)
        : null,
    saveDirectorySnapshot: async (
      folderId: string,
      sourceDeviceId: string,
      path: string,
      snapshot: Parameters<NonNullable<SyncpeerPlatformAdapter["saveDirectorySnapshot"]>>[3],
    ) => {
      await platformAdapter.saveDirectorySnapshot?.(folderId, sourceDeviceId, path, snapshot);
    },
  };
}

function createCacheQueryApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    enforceCacheQuota: async () => platformAdapter.enforceCacheQuota
      ? platformAdapter.enforceCacheQuota()
      : ({ quotaBytes: 0, cachedBytes: 0, protectedBytes: 0, evicted: [] }),
    listDocumentVersions: async (folderId: string, path: string) =>
      platformAdapter.listDocumentVersions
        ? platformAdapter.listDocumentVersions(folderId, path)
        : throwMissingAdapter("listDocumentVersions"),
    restoreDocumentVersion: async (folderId: string, path: string, versionId: string) =>
      platformAdapter.restoreDocumentVersion
        ? platformAdapter.restoreDocumentVersion(folderId, path, versionId)
        : throwMissingAdapter("restoreDocumentVersion"),
    listFavoriteSyncStates: async (folderIds: readonly string[]) =>
      platformAdapter.listFavoriteSyncStates
        ? platformAdapter.listFavoriteSyncStates(folderIds)
        : [],
    retryFavoriteSync: async (folderId: string, path: string) =>
      platformAdapter.retryFavoriteSync
        ? platformAdapter.retryFavoriteSync(folderId, path)
        : throwMissingAdapter("retryFavoriteSync"),
    resolveFavoriteConflict: async (
      folderId: string,
      path: string,
      resolution: "keep-local" | "keep-remote",
    ) => platformAdapter.resolveFavoriteConflict
      ? platformAdapter.resolveFavoriteConflict(folderId, path, resolution)
      : throwMissingAdapter("resolveFavoriteConflict"),
  };
}

function createCacheDataApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    cacheFile: async (
      folderId: string,
      path: string,
      name: string,
      bytes: Uint8Array,
      modifiedMs?: number,
    ) => {
      if (!platformAdapter.cacheFile) return throwMissingAdapter("cacheFile");
      return platformAdapter.cacheFile(folderId, path, name, bytes, modifiedMs);
    },
    getCachedStatuses: async (folderId: string, paths: string[]) =>
      platformAdapter.getCachedStatuses
        ? platformAdapter.getCachedStatuses(folderId, paths)
        : throwMissingAdapter("getCachedStatuses"),
    refreshCachedFreshness: platformAdapter.refreshCachedFreshness
      ? (folderId: string, observed: Parameters<NonNullable<SyncpeerPlatformAdapter["refreshCachedFreshness"]>>[1]) =>
          platformAdapter.refreshCachedFreshness!(folderId, observed)
      : undefined,
    digestCachedFiles: platformAdapter.digestCachedFiles
      ? (files: Parameters<NonNullable<SyncpeerPlatformAdapter["digestCachedFiles"]>>[0]) =>
          platformAdapter.digestCachedFiles!(files)
      : undefined,
    listLocalDirectory: async (folderId: string, path: string) =>
      platformAdapter.listLocalDirectory?.(folderId, path) ?? null,
    listCachedFiles: async (): Promise<CachedFileRecord[]> =>
      platformAdapter.listCachedFiles
        ? platformAdapter.listCachedFiles()
        : throwMissingAdapter("listCachedFiles"),
  };
}

function createCachedFileApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    openCachedFile: async (folderId: string, path: string, previewStale = false): Promise<void> =>
      platformAdapter.openCachedFile
        ? platformAdapter.openCachedFile(folderId, path, previewStale)
        : throwMissingAdapter("openCachedFile"),
    openCachedFileDirectory: async (folderId: string, path: string): Promise<void> =>
      platformAdapter.openCachedFileDirectory
        ? platformAdapter.openCachedFileDirectory(folderId, path)
        : throwMissingAdapter("openCachedFileDirectory"),
    openCachedDirectory: async (folderId: string, path: string): Promise<void> =>
      platformAdapter.openCachedDirectory
        ? platformAdapter.openCachedDirectory(folderId, path)
        : throwMissingAdapter("openCachedDirectory"),
    removeCachedFile: async (folderId: string, path: string): Promise<boolean> =>
      platformAdapter.removeCachedFile
        ? platformAdapter.removeCachedFile(folderId, path)
        : throwMissingAdapter("removeCachedFile"),
    clearCache: async (): Promise<void> => platformAdapter.clearCache
      ? platformAdapter.clearCache()
      : throwMissingAdapter("clearCache"),
  };
}

function createTransferApi(
  platformAdapter: SyncpeerPlatformAdapter,
  lifecycle: ConnectionLifecycle<ConnectOptions>,
) {
  return {
    createFileDownloadSink: platformAdapter.createFileDownloadSink
      ? (args: Parameters<NonNullable<SyncpeerPlatformAdapter["createFileDownloadSink"]>>[0]) =>
          platformAdapter.createFileDownloadSink!(args)
      : undefined,
    stageServiceUpload: platformAdapter.serviceSessionCommand
      ? (folderId: string, path: string, peerId: string, file: Blob, modifiedMs: number,
          options?: { signal?: AbortSignal; onProgress?: (bytes: number, total: number) => void }) =>
          stageNativeUpload({ command: value => platformAdapter.serviceSessionCommand!(value),
            folderId, path, peerId, file, modifiedMs, ...options })
      : undefined,
    startServiceTransferJob: platformAdapter.serviceSessionCommand
      ? async (direction: "download" | "upload", folderId: string, path: string, peerId: string) =>
          parseServiceResponse("transferJobStart", await platformAdapter.serviceSessionCommand!(
            withServiceProtocol({ operation: "transferJobStart", direction, folderId, path, peerId }))) as { id: string; phase: string }
      : undefined,
    serviceTransferJobStatus: platformAdapter.serviceSessionCommand
      ? async (id: string) => parseServiceResponse("transferJobStatus",
          await platformAdapter.serviceSessionCommand!(withServiceProtocol({ operation: "transferJobStatus", id }))) as ServiceTransferJobStatus
      : undefined,
    listServiceTransferJobs: platformAdapter.serviceSessionCommand
      ? async () => (parseServiceResponse("transferJobList",
          await platformAdapter.serviceSessionCommand!(withServiceProtocol({ operation: "transferJobList" }))) as
            { jobs: ServiceTransferJobStatus[] }).jobs
      : undefined,
    cancelServiceTransferJob: platformAdapter.serviceSessionCommand
      ? async (id: string) => { await platformAdapter.serviceSessionCommand!(
          withServiceProtocol({ operation: "transferJobCancel", id })); }
      : undefined,
    startTransfer: async (label: string) => {
      await lifecycle.setTransferActive(true);
      try {
        await platformAdapter.startTransfer?.(label);
      } catch (error) {
        await lifecycle.setTransferActive(false);
        throw error;
      }
    },
    stopTransfer: async () => {
      try {
        await platformAdapter.stopTransfer?.();
      } finally {
        await lifecycle.setTransferActive(false);
      }
    },
    updateTransferNotification: platformAdapter.updateTransferNotification
      ? (args: Parameters<NonNullable<SyncpeerPlatformAdapter["updateTransferNotification"]>>[0]) =>
          platformAdapter.updateTransferNotification!(args)
      : undefined,
  };
}

function createAndroidSafApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    getAndroidSafTreeUri: async (): Promise<string | null> =>
      platformAdapter.getAndroidSafTreeUri
        ? platformAdapter.getAndroidSafTreeUri()
        : throwMissingAdapter("getAndroidSafTreeUri"),
    pickAndroidSafDirectory: async (): Promise<string> =>
      platformAdapter.pickAndroidSafDirectory
        ? platformAdapter.pickAndroidSafDirectory()
        : throwMissingAdapter("pickAndroidSafDirectory"),
    setAndroidSafTreeUri: async (treeUri?: string | null): Promise<string | null> =>
      platformAdapter.setAndroidSafTreeUri
        ? platformAdapter.setAndroidSafTreeUri(treeUri)
        : throwMissingAdapter("setAndroidSafTreeUri"),
    listAndroidPersistedSafUris: async (): Promise<string[]> =>
      platformAdapter.listAndroidPersistedSafUris
        ? platformAdapter.listAndroidPersistedSafUris()
        : throwMissingAdapter("listAndroidPersistedSafUris"),
  };
}

function createAndroidPimApi(platformAdapter: SyncpeerPlatformAdapter) {
  return {
    listAndroidContacts: async (): Promise<AndroidContactRecord[]> =>
      platformAdapter.listAndroidContacts
        ? platformAdapter.listAndroidContacts()
        : throwMissingAdapter("listAndroidContacts"),
    upsertAndroidContact: async (
      input: Parameters<NonNullable<SyncpeerPlatformAdapter["upsertAndroidContact"]>>[0],
    ): Promise<{ contactId: string }> => platformAdapter.upsertAndroidContact
      ? platformAdapter.upsertAndroidContact(input)
      : throwMissingAdapter("upsertAndroidContact"),
    deleteAndroidContact: async (contactId: string): Promise<{ deleted: boolean }> =>
      platformAdapter.deleteAndroidContact
        ? platformAdapter.deleteAndroidContact(contactId)
        : throwMissingAdapter("deleteAndroidContact"),
    listAndroidCalendarEvents: async (
      args?: Parameters<NonNullable<SyncpeerPlatformAdapter["listAndroidCalendarEvents"]>>[0],
    ): Promise<AndroidCalendarEventRecord[]> => platformAdapter.listAndroidCalendarEvents
      ? platformAdapter.listAndroidCalendarEvents(args)
      : throwMissingAdapter("listAndroidCalendarEvents"),
    upsertAndroidCalendarEvent: async (
      input: Parameters<NonNullable<SyncpeerPlatformAdapter["upsertAndroidCalendarEvent"]>>[0],
    ): Promise<{ eventId: string }> => platformAdapter.upsertAndroidCalendarEvent
      ? platformAdapter.upsertAndroidCalendarEvent(input)
      : throwMissingAdapter("upsertAndroidCalendarEvent"),
    deleteAndroidCalendarEvent: async (eventId: string): Promise<{ deleted: boolean }> =>
      platformAdapter.deleteAndroidCalendarEvent
        ? platformAdapter.deleteAndroidCalendarEvent(eventId)
        : throwMissingAdapter("deleteAndroidCalendarEvent"),
  };
}

function createDiscoveryApi(
  coreAdapter: SyncpeerHostAdapter,
): Pick<SyncpeerBrowserClient, "discoverLocalDevices"> {
  return {
    discoverLocalDevices: async (discoverOptions?: { timeoutMs?: number }) => {
      if (!coreAdapter.discoverLocalCandidates) return [];
      const candidates = await coreAdapter.discoverLocalCandidates({
        expectedDeviceId: "",
        timeoutMs: discoverOptions?.timeoutMs,
      });
      return collectDiscoveredDevices(candidates);
    },
  };
}

export const createSyncpeerBrowserClient = (
  options: CreateSyncpeerBrowserClientOptions,
): SyncpeerBrowserClient => {
  const base = createBrowserClientBase(options);
  const identity = createIdentityController(base);
  const incoming = createIncomingController({
    ...base,
    resolveDefaultIdentity: identity.resolveDefaultIdentity,
    getLifecycle: () => session.lifecycle,
  });
  const session = createSessionController({
    ...base,
    resolveDefaultIdentity: identity.resolveDefaultIdentity,
    incoming,
  });
  const lifecycle = session.lifecycle;
  const pairing = createPairingController({
    ...base,
    identityForPairing: identity.identityForPairing,
    lifecycle,
    incoming,
  });
  return {
    ...session.api,
    ...incoming.api,
    ...pairing.api,
    ...identity.api,
    ...createFavoriteProfileApi(base.platformAdapter),
    ...createCacheQueryApi(base.platformAdapter),
    ...createCacheDataApi(base.platformAdapter),
    ...createCachedFileApi(base.platformAdapter),
    ...createTransferApi(base.platformAdapter, lifecycle),
    ...createAndroidSafApi(base.platformAdapter),
    ...createAndroidPimApi(base.platformAdapter),
    ...createDiscoveryApi(base.coreAdapter),
    probeSavedPeerConnectivity: async (targets, discoveryServer, onProgress) =>
      runPeerConnectivityProbes({
        adapter: base.coreAdapter,
        identity: await identity.resolveDefaultIdentity(),
        targets, discoveryServer, onProgress,
        identifyRemote: certificateDer => deviceIdFromCertificate(base.coreAdapter, certificateDer),
      }),
  };
};

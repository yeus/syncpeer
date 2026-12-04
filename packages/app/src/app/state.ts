import { PIM_TAB_VISIBLE } from "./features.ts";
import {
  breadcrumbSegments,
  buildConnectionDetails,
  cachedFileKey,
  collectAdvertisedDevices,
  collectAdvertisedFolders,
  favoriteKey,
  folderDisplayName,
  formatEta,
  formatRate,
  fromConnectionSettings,
  normalizeDeviceId,
  normalizeSavedDevices,
  observePeer,
  normalizePeerDiscovery,
  type PeerDiscoveryRegistry,
  normalizeSyncApprovedIntroducedFolderKeys,
  resolvePreferredSourceDeviceId,
  resolveFolderPasswordsForDevice,
  sameDeviceId,
  sortAndFilterFileEntries,
  toConnectionSettings,
  type CachedFileRecord,
  type DocumentVersionRecord,
  type ConnectionScope,
  type FileEntry,
  type FileEntrySortMode,
  type FolderInfo,
  type FavoriteSyncSummary,
  type FolderSyncState,
  type RemoteDeviceInfo,
  type RemoteFsLike,
  type SavedDeviceLike,
  type SessionState,
  type StoredConnectionSettingsLike,
  type SyncpeerProfileSettings,
  type UiLogEntry,
} from "@syncpeer/core/browser";
import { normalizeThemePreferences, type ThemePreferences } from "./theme.ts";
import { isConfiguredDeviceName } from "./suggestedNames.ts";
import type { SettingsSection } from "./settingsSections.ts";

const APP_STATE_STORAGE_KEY = "syncpeer.ui.state.v1";
const SESSION_LOG_LIMIT = 4000;
type SessionLogObserver = (entry: {
  id: string; timestampMs: number; level: "info" | "warning" | "error";
  event: string; message: string; details?: unknown;
}) => void;
const sessionLogObservers = new WeakMap<object, Set<SessionLogObserver>>();
export const observeSessionLogs = (
  state: AppState,
  observer: SessionLogObserver,
): (() => void) => {
  const observers = sessionLogObservers.get(state) ?? new Set<SessionLogObserver>();
  observers.add(observer);
  sessionLogObservers.set(state, observers);
  return () => {
    observers.delete(observer);
    if (observers.size === 0) sessionLogObservers.delete(state);
  };
};
const MAX_VISIBLE_CRUMBS = 4;
const DEFAULT_DIRECTORY_PAGE_SIZE = 200;
const MIN_DIRECTORY_PAGE_SIZE = 10;
const MAX_DIRECTORY_PAGE_SIZE = 2000;

export interface ActiveDownloadView {
  name: string;
  text: string;
  progressPercent: number;
}

const parseJson = <T,>(raw: string | null) => {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

/** Display preferences restored before unlock; legacy private fields await encrypted migration. */
export interface PersistedAppState {
  activeTab?: "favorites" | "folders" | "devices" | "pim";
  selectedSavedDeviceId?: string;
  connection?: StoredConnectionSettingsLike;
  savedDevices?: SavedDeviceLike[];
  directoryPageSize?: number;
  directoryViewMode?: "list" | "compact" | "grid";
  directorySortMode?: FileEntrySortMode;
  theme?: Partial<ThemePreferences>;
  expertView?: boolean;
  firstPeerInvitationDismissed?: boolean;
  stabilityNoticeAcknowledged?: boolean;
  deviceName?: string;
}

export const loadPersistedState = (): PersistedAppState | null => {
  if (typeof window === "undefined") return null;
  const persisted = parseJson<PersistedAppState>(window.localStorage.getItem(APP_STATE_STORAGE_KEY));
  if (!persisted) return null;
  return {
    activeTab: persisted.activeTab,
    directoryPageSize: persisted.directoryPageSize,
    directoryViewMode: persisted.directoryViewMode,
    directorySortMode: persisted.directorySortMode,
    theme: persisted.theme,
    expertView: persisted.expertView,
    firstPeerInvitationDismissed: persisted.firstPeerInvitationDismissed === true,
    stabilityNoticeAcknowledged: persisted.stabilityNoticeAcknowledged,
    deviceName: typeof persisted.deviceName === "string" ? persisted.deviceName : undefined,
  };
};

const normalizeDirectoryPageSize = (value: unknown) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_DIRECTORY_PAGE_SIZE;
  return Math.min(
    MAX_DIRECTORY_PAGE_SIZE,
    Math.max(MIN_DIRECTORY_PAGE_SIZE, Math.floor(numeric)),
  );
};

const normalizeDirectoryViewMode = (value: unknown): "list" | "compact" | "grid" =>
  value === "grid" || value === "compact" ? value : "list";

const normalizeDirectorySortMode = (value: unknown): FileEntrySortMode =>
  value === "modified" || value === "size" || value === "type" ? value : "name";

export const persistState = (state: AppState, migrated = false) => {
  if (typeof window === "undefined") return;
  // Retain the exact legacy record until its encrypted replacement is read back.
  const legacy = window.localStorage.getItem?.(APP_STATE_STORAGE_KEY);
  if (!migrated && legacy && readLegacySensitiveState()) return;
  window.localStorage.setItem(
    APP_STATE_STORAGE_KEY,
    JSON.stringify({
      activeTab: state.activeTab,
      directoryPageSize: state.ui.directoryPageSize,
      directoryViewMode: state.ui.directoryViewMode,
      directorySortMode: state.ui.directorySortMode,
      theme: state.ui.theme,
      expertView: state.ui.expertView,
      firstPeerInvitationDismissed: state.ui.firstPeerInvitationDismissed,
      stabilityNoticeAcknowledged: !state.ui.showStabilityNotice,
      deviceName: isConfiguredDeviceName(state.connection.deviceName)
        ? state.connection.deviceName.trim() : undefined,
    }),
  );
};

export interface PersistedPimState {
  enabled: boolean;
  contactsEnabled: boolean;
  calendarEnabled: boolean;
  syncFolderMode: "choose" | "create";
  syncFolderPath: string;
  standardsMode: "one_entry_per_file";
  autoMergeSilent: boolean;
  androidContactsIntegration: boolean;
  androidCalendarIntegration: boolean;
}

export interface SensitiveAppState {
  connection?: StoredConnectionSettingsLike;
  savedDevices?: SavedDeviceLike[];
  selectedSavedDeviceId?: string;
  peerDiscovery?: PeerDiscoveryRegistry;
  confirmedPeerIds?: string[];
  approvals: string[];
  offlineFolderSnapshots: Record<string, OfflineFolderSnapshot>;
  pim: PersistedPimState;
}

const normalizePersistedPim = (value: Partial<PersistedPimState> | undefined): PersistedPimState => ({
  enabled: value?.enabled ?? false,
  contactsEnabled: value?.contactsEnabled ?? true,
  calendarEnabled: value?.calendarEnabled ?? true,
  syncFolderMode: value?.syncFolderMode === "create" ? "create" : "choose",
  syncFolderPath: String(value?.syncFolderPath ?? "").trim(),
  standardsMode: "one_entry_per_file",
  autoMergeSilent: value?.autoMergeSilent ?? true,
  androidContactsIntegration: value?.androidContactsIntegration ?? true,
  androidCalendarIntegration: value?.androidCalendarIntegration ?? true,
});

// Directory entries contain private names: persist only within the encrypted vault,
// with a global budget so frequent UI-state saves cannot grow without bound.
const encryptedOfflineSnapshots = (snapshots: AppState["offline"]["snapshots"]) => {
  // The native encrypted UI-state record has a 512 KiB total limit;
  // reserve room for peer registry, profile and other private settings.
  let remainingChars = 256 * 1024;
  return Object.fromEntries(Object.entries(snapshots)
    .sort(([, left], [, right]) => right.lastSeenAtMs - left.lastSeenAtMs)
    .map(([deviceId, snapshot]) => {
      const directories = Object.fromEntries(Object.entries(snapshot.directories ?? {})
        .sort(([, left], [, right]) => right.loadedAtMs - left.loadedAtMs)
        .filter(([, directory]) => {
          const cost = JSON.stringify(directory).length;
          if (cost > remainingChars) return false;
          remainingChars -= cost;
          return true;
        }));
      return [deviceId, { ...snapshot, directories,
        activeDirectoryKey: snapshot.activeDirectoryKey && directories[snapshot.activeDirectoryKey]
          ? snapshot.activeDirectoryKey : undefined }];
    }));
};

/** Encrypted subset of the app state; loaded and saved after vault unlock. */
export const sensitiveAppState = (state: AppState): SensitiveAppState => ({
  connection: { ...toConnectionSettings(state.connection), key: "" },
  savedDevices: state.devices.savedDevices,
  selectedSavedDeviceId: state.devices.selectedSavedDeviceId,
  peerDiscovery: state.devices.peerDiscovery,
  confirmedPeerIds: [...state.devices.confirmedPeerIds].sort(),
  approvals: [...state.approvals.syncApprovedFolderKeys].sort(),
  offlineFolderSnapshots: encryptedOfflineSnapshots(state.offline.snapshots),
  pim: state.pim,
});

export const applySensitiveAppState = (state: AppState, value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<SensitiveAppState>;
  if (!Array.isArray(record.approvals) || typeof record.offlineFolderSnapshots !== "object" ||
    record.offlineFolderSnapshots === null || Array.isArray(record.offlineFolderSnapshots)) return false;
  const confirmedLocalName = state.ui.deviceNameConfirmed && isConfiguredDeviceName(state.connection.deviceName)
    ? state.connection.deviceName.trim() : "";
  if (record.connection) Object.assign(state.connection, fromConnectionSettings({ ...record.connection, key: "" }));
  state.connection.autoAcceptNewDevices = false;
  state.connection.autoAcceptIntroducedFolders = false;
  if (confirmedLocalName) state.connection.deviceName = confirmedLocalName;
  else if (isConfiguredDeviceName(state.connection.deviceName)) state.ui.deviceNameConfirmed = true;
  if (record.savedDevices) state.devices.savedDevices = normalizeSavedDevices(record.savedDevices);
  state.devices.peerDiscovery = normalizePeerDiscovery(record.peerDiscovery);
  // Pre-provenance saved peers were all explicitly configured by the user.
  for (const saved of state.devices.savedDevices) {
    if (!state.devices.peerDiscovery[saved.id]?.sources.some(source => source.kind === "manual")) {
      state.devices.peerDiscovery = observePeer(state.devices.peerDiscovery, saved.id,
        { kind: "manual", lastSeenAtMs: saved.createdAtMs || Date.now() });
    }
  }
  state.devices.confirmedPeerIds = new Set(
    (Array.isArray(record.confirmedPeerIds)
      ? record.confirmedPeerIds
      : Object.keys(record.offlineFolderSnapshots ?? {}))
      .filter((id): id is string => typeof id === "string")
      .map(normalizeDeviceId).filter(id => /^[A-Z2-7]{52}$/.test(id)),
  );
  state.devices.selectedSavedDeviceId = record.selectedSavedDeviceId ?? "";
  state.approvals.syncApprovedFolderKeys = normalizeSyncApprovedIntroducedFolderKeys(
    record.approvals.filter((key): key is string => typeof key === "string"));
  state.offline.snapshots = record.offlineFolderSnapshots;
  state.pim = normalizePersistedPim(record.pim);
  return true;
};

/** Legacy plaintext subset still present in browser storage before migration. */
export const readLegacySensitiveState = (): SensitiveAppState | null => {
  if (typeof window === "undefined") return null;
  const legacy = parseJson<{
    connection?: StoredConnectionSettingsLike;
    savedDevices?: SavedDeviceLike[];
    selectedSavedDeviceId?: string;
    acceptedIntroducedFolderKeys?: string[];
    syncApprovedIntroducedFolderKeys?: string[];
    offlineFolderSnapshots?: Record<string, OfflineFolderSnapshot>;
    pim?: Partial<PersistedPimState>;
    folderPasswords?: Record<string, string>;
  }>(window.localStorage.getItem(APP_STATE_STORAGE_KEY));
  if (!legacy) return null;
  const approvals = normalizeSyncApprovedIntroducedFolderKeys(
    legacy.syncApprovedIntroducedFolderKeys ?? legacy.acceptedIntroducedFolderKeys);
  const snapshots = legacy.offlineFolderSnapshots ?? {};
  if (!approvals.size && !Object.keys(snapshots).length && legacy.pim === undefined && !Object.keys(legacy.folderPasswords ?? {}).length && !legacy.connection && !legacy.savedDevices) return null;
  return { connection: legacy.connection ? { ...legacy.connection, key: "" } : undefined,
    savedDevices: legacy.savedDevices, selectedSavedDeviceId: legacy.selectedSavedDeviceId,
    approvals: [...approvals].sort(), offlineFolderSnapshots: snapshots,
    pim: normalizePersistedPim(legacy.pim) };
};

export const readLegacyFolderPasswords = (): Record<string, string> => {
  if (typeof window === "undefined") return {};
  const legacy = parseJson<{ folderPasswords?: Record<string, string> }>(window.localStorage.getItem(APP_STATE_STORAGE_KEY));
  const passwords = legacy?.folderPasswords ?? {};
  if (typeof passwords !== "object" || Array.isArray(passwords) ||
    Object.values(passwords).some(value => typeof value !== "string")) throw new Error("Invalid legacy folder credentials.");
  return passwords;
};

/** Preserve local storage flags (including browse-only) across UI session updates. */
export const localDocumentFolders = <T extends { id: string; label: string }>(folders: readonly T[]) =>
  folders.map(folder => ({ ...folder, readOnly: false }));

export const createInitialState = (persisted = loadPersistedState()) => {
  const initialConnection = fromConnectionSettings(persisted?.connection
    ? { ...persisted.connection, key: "" } as StoredConnectionSettingsLike : null);
  const persistedDeviceName = persisted?.deviceName?.trim() ?? "";
  const initialDeviceName = isConfiguredDeviceName(persistedDeviceName)
    ? persistedDeviceName
    : initialConnection.deviceName;
  const savedDevices = normalizeSavedDevices(persisted?.savedDevices);
  return {
    localFolders: [] as (FolderInfo & { browseOnly?: boolean; downloads?: boolean; createdLocally?: boolean;
      storageBackend?: "native" })[],
    activeTab:
      persisted?.activeTab === "devices" ||
      persisted?.activeTab === "folders" ||
      (PIM_TAB_VISIBLE && persisted?.activeTab === "pim")
        ? persisted.activeTab
        : ("favorites" as const),
    currentPage: "main" as "main" | "diagnostics" | "about" | "general-settings" | "new-folder" | "folder-settings" | "versions",
    settingsSection: "personal-space" as SettingsSection,
    folderSettingsId: "",
    connection: {
      host: initialConnection.host,
      port: initialConnection.port,
      listenPort: initialConnection.listenPort ?? 22000,
      cert: initialConnection.cert,
      key: initialConnection.key,
      remoteId: initialConnection.remoteId,
      deviceName: initialDeviceName,
      timeoutMs: initialConnection.timeoutMs,
      discoveryMode: initialConnection.discoveryMode,
      quicOnly: initialConnection.quicOnly === true,
      discoveryServer: initialConnection.discoveryServer,
      enableRelayFallback: initialConnection.enableRelayFallback,
      // Migrate legacy auto-approval settings to manual review.
      autoAcceptNewDevices: false,
      autoAcceptIntroducedFolders: false,
      relayPoolUrl: "",
    },
    session: {
      remoteFs: null as RemoteFsLike | null,
      isConnected: false,
      isOfflineSnapshot: false,
      isLocalDirectory: false,
      offlineLastSeenAtMs: 0,
      isConnecting: false,
      isRefreshing: false,
      isLoadingDirectory: false,
      lifecyclePhase: "idle" as SessionState["phase"],
      reconnectAttempt: 0,
      nextRetryAtMs: null as number | null,
      closureReason: null as string | null,
      upgradeStatus: "idle" as SessionState["upgradeStatus"],
      peerStatus: null as SessionState["peerStatus"],
      remoteDevice: null as RemoteDeviceInfo | null,
      connectionPath: "",
      connectionTransport: "" as "direct-tcp" | "direct-quic" | "relay" | "",
      connectionScope: "" as ConnectionScope | "",
      folders: [] as FolderInfo[],
      folderSyncStates: [] as FolderSyncState[],
      directory: {
        folderId: "",
        path: "",
        entries: [] as FileEntry[],
        status: "idle" as SessionState["directory"]["status"],
        versionKey: "",
        loadedAtMs: 0,
        error: null as string | null,
        requestSeq: 0,
      },
      currentFolderId: "",
      currentPath: "",
      entries: [] as FileEntry[],
      localDirectoryOverlay: null as { folderId: string; path: string; sourceDeviceId: string; entries: FileEntry[] } | null,
      currentFolderVersionKey: "",
      lastUpdatedAt: "",
      activeConnectDeviceId: "",
      connectedSourceDeviceId: "",
      hasNonEmptyOverviewInSession: false,
      directoryPage: 1,
    },
    favorites: {
      items: [] as Array<{
        key: string;
        folderId: string;
        path: string;
        name: string;
        kind: "folder" | "file";
      }>,
      exclusions: [] as Array<{ folderId: string; path: string; kind: "folder" | "file" }>,
      ignorePatternsByFolder: {} as Record<string, string[]>,
      pausedFolderIds: new Set<string>(),
      /** Folders this device mirrors completely by choice; native directories always do. */
      wholeFolderSyncIds: new Set<string>(),
      downloadedFiles: [] as CachedFileRecord[],
      cachedFileKeys: new Set<string>(),
      staleFileKeys: new Set<string>(),
      localCopyFolderIds: new Set<string>(),
      showDownloadedFiles: false,
      isLoadingDownloadedFiles: false,
      isDownloading: false,
      activeDownloads: {} as Record<string, ActiveDownloadView>,
      isOpeningCachedFile: false,
      isRemovingCachedFile: false,
      isClearingCache: false,
    },
    versions: {
      folderId: "",
      path: "",
      name: "",
      items: [] as DocumentVersionRecord[],
      loading: false,
      restoringId: "",
      error: "",
    },
    devices: {
      savedDevices: savedDevices as SavedDeviceLike[],
      confirmedPeerIds: new Set<string>(),
      connectionErrors: {} as Record<string, string>,
      peerDiscovery: {} as PeerDiscoveryRegistry,
      selectedSavedDeviceId: normalizeDeviceId(
        persisted?.selectedSavedDeviceId || savedDevices[0]?.id || "",
      ),
      newSavedDeviceId: "",
      newSavedDeviceCustomName: "",
      newSavedDeviceIsIntroducer: false,
      currentDeviceId: "",
      isLoadingCurrentDeviceId: false,
      isRegeneratingDeviceId: false,
      identityNotice: "",
      isExportingIdentityRecovery: false,
      isRestoringIdentityRecovery: false,
      identityRecoverySecret: "",
      lanDiscoveredDeviceIds: new Set<string>(),
      lanDiscoveryByDeviceId: {} as Record<
        string,
        { addresses: string[]; lastSeenAtMs: number }
      >,
      lanAnonymousCandidates: [] as Array<{
        id: string;
        addresses: string[];
        lastSeenAtMs: number;
      }>,
      localDiscoveryHealth: "idle" as "idle" | "scanning" | "available" | "partial" | "unavailable",
      isDiscoveringLanDevices: false,
      localDiscoveryNotice: "",
      directTcpPreparingDeviceId: "",
      directTcpNotice: "",
    },
    approvals: {
      syncApprovedFolderKeys: normalizeSyncApprovedIntroducedFolderKeys(undefined),
      remoteApprovalPendingIds: new Set<string>(),
      pendingApprovalPromptDeviceId: "",
    },
    passwords: {
      secureStorage: false,
      saved: {} as Record<string, string>,
      drafts: {} as Record<string, string>,
      unlockStatusByFolder: {} as Record<string, { phase: "unlocking" | "unlocked" | "error" | "waiting-for-peer"; message: string }>,
    },
    offline: {
      snapshots: {} as Record<string, OfflineFolderSnapshot>,
    },
    ui: {
      showAddDevice: false,
      showDiscoveredDevices: false,
      isConnectionDetailsExpanded: false,
      isLogPanelExpanded: false,
      isDeviceBackupExpanded: false,
      showRestoreFromBackup: false,
      autoConnectPaused: false,
      /** Ephemeral startup failure: peer settings must not be modified until recovered. */
      storageUnavailable: false,
      isAppVisible: true,
      uploadMessage: "",
      uploadProgressActive: false,
      uploadProgressPercent: 0,
      uploadProgressEta: "",
      uploadProgressRate: "",
      downloadNotice: "",
      recentError: null as string | null,
      lastLoggedError: "",
      directoryPageSize: normalizeDirectoryPageSize(persisted?.directoryPageSize),
      directoryViewMode: normalizeDirectoryViewMode(persisted?.directoryViewMode),
      directorySortMode: normalizeDirectorySortMode(persisted?.directorySortMode),
      directoryNameFilter: "",
      theme: normalizeThemePreferences(persisted?.theme),
      expertView: persisted?.expertView === true,
      showStabilityNotice: persisted?.stabilityNoticeAcknowledged !== true,
      firstPeerInvitationDismissed: persisted?.firstPeerInvitationDismissed === true,
      previousInstallationNotice: false,
      deviceNameConfirmed: isConfiguredDeviceName(initialDeviceName),
    },
    sync: {
      isSyncingStarredFiles: false,
      starredFileSyncState: {} as Record<
        string,
        {
          lastLocalHash: string;
          lastRemoteModifiedMs: number;
          lastRemoteSizeBytes: number;
          lastSyncAtMs: number;
          lastDirection: "upload" | "download" | "baseline";
        }
      >,
      /** Service-owned state, keyed by `${folderId}:${path}`. */
      favoriteSyncStates: {} as Record<string, {
        phase: "synced" | "downloading" | "uploading" | "deleting-remote" | "deleting-local" | "conflict" | "error";
        message?: string;
        attempts: number;
        updatedAtMs: number;
        nextAttemptMs: number;
        resolution?: "keep-local" | "keep-remote";
      }>,
      isLoadingFavoriteSyncStates: false,
      /** Folder-level service or desktop summaries, keyed by folder ID. */
      folderSummaries: {} as Record<string, FavoriteSyncSummary>,
      isRetryingFavorite: false,
      isResolvingFavorite: false,
    },
    pim: normalizePersistedPim(undefined),
    logs: {
      nextId: 1,
      items: [] as Array<{
        id: string;
        timestampMs: number;
        level: "info" | "warning" | "error";
        event: string;
        message: string;
        details?: unknown;
      }>,
      currentNativeItems: [] as Array<{
        id: string; timestampMs: number;
        level: "info" | "warning" | "error";
        event: string; message: string; details?: unknown;
      }>,
      previousRunStartedAtMs: 0,
      previousRunItems: [] as Array<{
        id: string; timestampMs: number;
        level: "info" | "warning" | "error";
        event: string; message: string; details?: unknown;
      }>,
      journalStarted: false,
      historyAvailable: false,
      historyError: "",
    },
  };
};

export type AppState = ReturnType<typeof createInitialState>;

export interface OfflineFolderSnapshot {
  deviceId: string;
  remoteDevice: RemoteDeviceInfo | null;
  folders: FolderInfo[];
  folderSyncStates: FolderSyncState[];
  connectedVia: string;
  transportKind: "direct-tcp" | "direct-quic" | "relay" | "";
  connectionScope?: ConnectionScope | "";
  directories?: Record<string, OfflineDirectorySnapshot>;
  activeDirectoryKey?: string;
  lastSeenAtMs: number;
}

export interface OfflineDirectorySnapshot {
  folderId: string;
  path: string;
  entries: FileEntry[];
  versionKey: string;
  loadedAtMs: number;
}

/** Copies the per-folder selection settings the folder views render. */
export const applyFolderSelectionSettings = (state: AppState, settings: SyncpeerProfileSettings) => {
  const folders = Object.entries(settings.folders);
  state.favorites.exclusions = folders.flatMap(([, folder]) => folder.exclusions);
  state.favorites.ignorePatternsByFolder = Object.fromEntries(folders
    .map(([folderId, folder]) => [folderId, [...folder.ignorePatterns]]));
  state.favorites.pausedFolderIds = new Set(folders.filter(([, folder]) => folder.paused).map(([id]) => id));
  state.favorites.wholeFolderSyncIds = new Set(folders
    .filter(([, folder]) => folder.sync === "whole-folder").map(([id]) => id));
};

export const pushSessionLog = (
  state: AppState,
  level: "info" | "warning" | "error",
  event: string,
  message: string,
  details?: unknown,
) => {
  const item = {
    id: `${Date.now()}-${state.logs.nextId}`,
    timestampMs: Date.now(),
    level, event, message, details,
  };
  state.logs.items = [item, ...state.logs.items].slice(0, SESSION_LOG_LIMIT);
  state.logs.nextId += 1;
  for (const observer of sessionLogObservers.get(state) ?? []) {
    try { observer(item); }
    catch { /* Diagnostics must not change application behavior. */ }
  }
};

const classifyUiLogLevel = (
  state: AppState,
  entry: UiLogEntry,
  details: Record<string, unknown> | undefined,
) => {
  if (
    entry.event === "tauri.invoke.error" &&
    state.session.isConnecting &&
    (details?.command === "syncpeer_tls_open" ||
      details?.command === "syncpeer_relay_open")
  ) {
    return "warning" as const;
  }
  if (
    entry.event === "core.discovery.candidate.failed" ||
    entry.event === "core.discovery.relay.failed" ||
    entry.event === "core.background.stop.failed"
  ) {
    return "warning" as const;
  }
  return entry.level;
};

export const pushClientLog = (state: AppState, entry: UiLogEntry) => {
  const details =
    entry.details && typeof entry.details === "object"
      ? (entry.details as Record<string, unknown>)
      : undefined;
  const message =
    typeof details?.message === "string" && details.message.trim()
      ? details.message
      : entry.event;
  pushSessionLog(
    state,
    classifyUiLogLevel(state, entry, details),
    entry.event,
    message,
    entry.details,
  );
};

export const setError = (
  state: AppState,
  event: string,
  rawError: unknown,
  details?: unknown,
) => {
  const message = rawError instanceof Error ? rawError.message : String(rawError);
  state.ui.recentError = message;
  pushSessionLog(state, "error", event, message, details);
};

const shouldKeepOfflineSnapshotView = (
  state: AppState,
  next: SessionState,
) =>
  state.session.isOfflineSnapshot &&
  next.remoteFs === null &&
  next.folders.length === 0 &&
  next.phase !== "connected" &&
  next.phase !== "refreshing";

export const applySessionState = (state: AppState, next: SessionState) => {
  const previousFolderId = state.session.currentFolderId;
  const previousPath = state.session.currentPath;
  const keepOfflineSnapshotView = shouldKeepOfflineSnapshotView(state, next);
  const keepLocalDirectory = state.session.isLocalDirectory &&
    (!next.remoteFs || !next.folders.some(folder => folder.id === previousFolderId && !folder.needsPassword));
  const sameDirectory = Boolean(previousFolderId) && previousFolderId === next.directory.folderId &&
    previousPath === next.directory.path;
  const keepCachedEntries = sameDirectory && state.session.directory.entries.length > 0 &&
    next.directory.entries.length === 0 &&
    (next.directory.status === "loading" || next.directory.status === "stale" ||
      next.directory.status === "error");
  const currentDirectory = keepOfflineSnapshotView || keepLocalDirectory ? state.session.directory
    : keepCachedEntries ? { ...next.directory, entries: state.session.directory.entries,
      versionKey: state.session.directory.versionKey,
      loadedAtMs: state.session.directory.loadedAtMs } : next.directory;
  if (!keepLocalDirectory) state.session.isLocalDirectory = false;
  state.session.remoteFs = next.remoteFs;
  state.session.isConnected =
    next.phase === "connected" || next.phase === "refreshing";
  if (state.session.isConnected) {
    state.session.isOfflineSnapshot = false;
    state.session.offlineLastSeenAtMs = 0;
  }
  state.session.isConnecting = next.pending.connecting;
  state.session.isRefreshing = next.pending.refreshingOverview;
  state.session.isLoadingDirectory = next.pending.loadingDirectory;
  state.session.lifecyclePhase = next.phase;
  state.session.reconnectAttempt = next.attempt;
  state.session.nextRetryAtMs = next.nextRetryAtMs;
  state.session.closureReason = next.closureReason;
  state.session.upgradeStatus = next.upgradeStatus;
  state.session.peerStatus = next.peerStatus;
  if (state.session.isConnected) {
    const known = normalizeDeviceId(next.remoteDevice?.id || next.sourceDeviceId ||
      state.connection.remoteId || state.devices.selectedSavedDeviceId);
    if (known && state.approvals.pendingApprovalPromptDeviceId === known) {
      state.approvals.pendingApprovalPromptDeviceId = "";
    }
  } else if (next.peerStatus?.error && shouldHintRemoteApprovalPending(next.peerStatus.error)) {
    const target = normalizeDeviceId(next.remoteDevice?.id || next.sourceDeviceId ||
      state.connection.remoteId || state.devices.selectedSavedDeviceId);
    if (target && !hasSuccessfulConnectionHistory(state, target) &&
      !state.devices.confirmedPeerIds.has(target)) {
      state.approvals.pendingApprovalPromptDeviceId = target;
    }
  }
  state.session.folders = keepOfflineSnapshotView ? state.session.folders : next.folders;
  state.session.folderSyncStates = keepOfflineSnapshotView
    ? state.session.folderSyncStates
    : next.folderSyncStates;
  state.session.directory = {
    ...(currentDirectory ?? next.directory),
    entries: [...(currentDirectory ?? next.directory).entries],
  };
  state.session.currentFolderId = state.session.directory.folderId;
  state.session.currentPath = state.session.directory.path;
  state.session.entries = state.session.directory.entries;
  if (
    previousFolderId !== state.session.currentFolderId ||
    previousPath !== state.session.currentPath
  ) {
    state.session.directoryPage = 1;
  }
  const totalPages = directoryTotalPages(state);
  if (state.session.directoryPage > totalPages) {
    state.session.directoryPage = totalPages;
  }
  state.session.currentFolderVersionKey = state.session.directory.versionKey;
  state.session.remoteDevice = keepOfflineSnapshotView
    ? state.session.remoteDevice
    : next.remoteDevice;
  state.session.connectionPath = keepOfflineSnapshotView
    ? state.session.connectionPath
    : next.connectionPath;
  state.session.connectionTransport = keepOfflineSnapshotView
    ? state.session.connectionTransport
    : next.connectionTransport;
  state.session.connectionScope = keepOfflineSnapshotView
    ? state.session.connectionScope
    : next.connectionScope;
  if (next.lastError && !(state.ui.autoConnectPaused &&
    /abort|cancel|suspended or offline|session unavailable/i.test(next.lastError))) {
    state.ui.recentError = next.lastError;
  }
};

export const activeFolderPasswordScopeDeviceId = (state: AppState) =>
  resolvePreferredSourceDeviceId(
    state.session.remoteDevice?.id,
    state.connection.remoteId,
    state.devices.selectedSavedDeviceId,
  );

export const activeFolderPasswords = (state: AppState) =>
  resolveFolderPasswordsForDevice(
    state.passwords.saved,
    activeFolderPasswordScopeDeviceId(state),
  );

export const activeSourceDeviceId = (state: AppState) =>
  resolvePreferredSourceDeviceId(
    state.session.remoteDevice?.id,
    state.connection.remoteId,
    state.devices.selectedSavedDeviceId,
  );

export const currentSourceDeviceId = (state: AppState) =>
  normalizeDeviceId(state.session.remoteDevice?.id ?? state.connection.remoteId);

export const isIntroducerDevice = (state: AppState, deviceId: string) =>
  state.devices.savedDevices.some(
    (device) =>
      sameDeviceId(device.id, deviceId) && device.isIntroducer === true,
  );

export const currentSourceIsIntroducer = (state: AppState) =>
  state.session.isConnected && isIntroducerDevice(state, currentSourceDeviceId(state));

export const visibleBreadcrumbs = (state: AppState) =>
  breadcrumbSegments(
    state.session.currentFolderId,
    state.session.currentPath,
    state.session.folders,
    MAX_VISIBLE_CRUMBS,
  );

export const consentedRemoteFolders = (state: AppState, folders: AppState["session"]["folders"]) => {
  if (!currentSourceIsIntroducer(state)) return folders;
  const source = currentSourceDeviceId(state);
  return folders.filter(folder => state.approvals.syncApprovedFolderKeys.has(`${source}:${folder.id.trim()}`));
};

const hasRetainedLocalCopy = (state: AppState, folderId: string) =>
  state.favorites.localCopyFolderIds.has(folderId) ||
  [...state.favorites.cachedFileKeys, ...state.favorites.staleFileKeys]
    .some(key => key.startsWith(`${folderId}:`));

const rootEntry = (folder: AppState["session"]["folders"][number]) =>
  ({ id: folder.id, name: folderDisplayName(folder), readOnly: folder.readOnly, stats: folder.stats });

export const withdrawnLocalFolderEntries = (state: AppState) => {
  if (!state.session.isConnected) return [];
  const offered = new Set(state.session.folders.map(folder => folder.id));
  return state.localFolders.filter(folder => !folder.createdLocally && !offered.has(folder.id) &&
    hasRetainedLocalCopy(state, folder.id))
    .map(rootEntry).sort((a, b) => a.name.localeCompare(b.name));
};

export const rootFolderEntries = (state: AppState) => {
  const offered = consentedRemoteFolders(state, state.session.folders);
  const blocked = new Set(state.session.folders.filter(folder =>
    !offered.some(approved => approved.id === folder.id)).map(folder => folder.id));
  // Offline snapshots are not proof that a share was withdrawn. Keep only
  // roots last offered by a peer, created locally or retaining local bytes
  // visible while disconnected; a bare stale registration must not flash.
  const knownOffered = new Set(Object.values(state.offline.snapshots)
    .flatMap(snapshot => snapshot.folders.map(folder => folder.id)));
  const local = state.localFolders.filter(folder => !blocked.has(folder.id) &&
    (folder.createdLocally === true || (!state.session.isConnected &&
      (knownOffered.has(folder.id) || hasRetainedLocalCopy(state, folder.id)))));
  return [...new Map([...local, ...offered].map(folder => [folder.id, folder])).values()]
    .map(rootEntry).sort((a, b) => a.name.localeCompare(b.name));
};

export const folderState = (state: AppState, folderId: string) =>
  state.session.folders.find((folder) => folder.id === folderId) ??
  state.localFolders.find((folder) => folder.id === folderId);

export const folderIsLocked = (state: AppState, folderId: string) => {
  const folder = folderState(state, folderId);
  return Boolean(folder?.encrypted && folder?.needsPassword);
};

export const folderUnlockStatus = (state: AppState, folderId: string) => {
  const source = activeFolderPasswordScopeDeviceId(state);
  return state.passwords.unlockStatusByFolder[`${source}:${folderId}`];
};
export const folderUnlockError = (state: AppState, folderId: string) =>
  folderUnlockStatus(state, folderId)?.phase === "error"
    ? folderUnlockStatus(state, folderId)?.message ?? ""
    : folderState(state, folderId)?.passwordError ?? "";
export const folderLockLabel = (state: AppState, folderId: string) => {
  const folder = folderState(state, folderId);
  if (!folder?.encrypted) return "";
  const status = folderUnlockStatus(state, folderId);
  if (status?.phase === "unlocking") return "unlocking…";
  if (status?.phase === "error" || folder.passwordError) return "unlock error";
  if (folder.needsPassword) return status?.phase === "waiting-for-peer" ? "awaiting verification" : "locked";
  return "unlocked";
};

export const reconcileFolderUnlockStatuses = (state: AppState) => {
  const scope = activeFolderPasswordScopeDeviceId(state);
  const next = { ...state.passwords.unlockStatusByFolder };
  let changed = false;
  for (const folder of state.session.folders) {
    if (!folder.encrypted) continue;
    const key = `${scope}:${folder.id}`;
    const existing = next[key];
    if (!existing || existing.phase === "unlocking") continue;
    const replacement = folder.passwordError
      ? { phase: "error" as const, message: folder.passwordError }
      : !folder.needsPassword
        ? { phase: "unlocked" as const, message: "" }
        : existing.phase === "unlocked"
          ? { phase: "waiting-for-peer" as const, message: "The folder requires an encryption password." }
          : existing;
    if (existing.phase !== replacement.phase || existing.message !== replacement.message) {
      next[key] = replacement;
      changed = true;
    }
  }
  if (changed) state.passwords.unlockStatusByFolder = next;
};

export const advertisedDevices = (state: AppState) =>
  collectAdvertisedDevices(
    state.session.folders,
    state.devices.savedDevices,
    currentSourceDeviceId(state),
    currentSourceIsIntroducer(state),
  );

export const advertisedFolders = (state: AppState) =>
  collectAdvertisedFolders(
    state.session.folders,
    currentSourceDeviceId(state),
    currentSourceIsIntroducer(state),
    state.approvals.syncApprovedFolderKeys,
  );

export const isSavedDeviceConnected = (state: AppState, deviceId: string) =>
  state.session.isConnected &&
  sameDeviceId(state.session.remoteDevice?.id ?? state.connection.remoteId, deviceId);

export const isLanDiscoveredDevice = (state: AppState, deviceId: string) =>
  state.devices.lanDiscoveredDeviceIds.has(normalizeDeviceId(deviceId));

export const isSavedDeviceAwaitingRemoteApproval = (
  state: AppState,
  deviceId: string,
) => state.approvals.remoteApprovalPendingIds.has(normalizeDeviceId(deviceId));

const introducerFolderConsent = (state: AppState) => {
  const target = normalizeDeviceId(state.connection.remoteId || state.devices.selectedSavedDeviceId);
  if (!state.devices.savedDevices.some(device => device.isIntroducer && sameDeviceId(device.id, target))) return {};
  const prefix = `${target}:`;
  return { consentedFolderIds: [...state.approvals.syncApprovedFolderKeys]
    .filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).sort() };
};

export const connectionDetails = (state: AppState) => ({
  ...buildConnectionDetails(state.connection, activeFolderPasswords(state)),
  // Historic persisted profiles may still have this hidden Direct-only flag
  // enabled after switching to Automatic. Never turn Automatic into QUIC-only.
  quicOnly: state.connection.discoveryMode === "direct" && state.connection.quicOnly === true,
  configuredPeerIds: state.devices.savedDevices.map(device => device.id),
  ...introducerFolderConsent(state),
  ...(import.meta.env?.SYNCPEER_LAN_E2E === true && state.connection.relayPoolUrl
    ? { relayPoolUrl: state.connection.relayPoolUrl }
    : {}),
  relayOnly:
    import.meta.env?.SYNCPEER_LAN_E2E === true &&
    state.connection.discoveryMode === "global",
});

export const downloadButtonLabel = (
  state: AppState,
  folderId: string,
  path: string,
) => {
  const key = cachedFileKey(folderId, path);
  return state.favorites.activeDownloads[key]
    ? state.favorites.activeDownloads[key].text || "Downloading..."
    : "Download";
};

export const activeDownloadForFile = (
  state: AppState,
  folderId: string,
  path: string,
): ActiveDownloadView | undefined =>
  state.favorites.activeDownloads[cachedFileKey(folderId, path)];

export const activeDownloadProgressPercent = (
  downloads: ActiveDownloadView[],
) => {
  if (downloads.length === 0) return 0;
  const completed = downloads.reduce(
    (sum, item) => sum + Math.max(0, Math.min(100, item.progressPercent)),
    0,
  );
  return Math.floor(completed / downloads.length);
};

export const activeDownloadSummary = (
  downloads: ActiveDownloadView[],
) => {
  if (downloads.length === 0) return "";
  if (downloads.length === 1) {
    const download = downloads[0];
    return `Downloading ${download.name}: ${download.text}`;
  }
  return `${downloads.length} downloads: ${activeDownloadProgressPercent(downloads)}%`;
};

export const formatBytes = (size: number) => {
  if (!Number.isFinite(size) || size < 0) return "n/a";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = size;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 100 || unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
};

export const formatModified = (ms: number) =>
  ms ? new Date(ms).toLocaleString() : "n/a";

export const shouldHintRemoteApprovalPending = (message: string) => {
  const normalized = message.toLowerCase();
  // Repeated socket closures/timeouts are transport evidence, never evidence
  // that an already approved identity needs approval on the other device.
  return normalized.includes("may be waiting for you to accept this device") ||
    normalized.includes("remote peer rejected this device") ||
    normalized.includes("waiting for approval of this client") ||
    normalized.includes("not approved") ||
    normalized.includes("unknown device") ||
    normalized.includes("not configured") ||
    normalized.includes("not in config");
};

export const hasSuccessfulConnectionHistory = (
  state: AppState,
  deviceId: string,
) => {
  const normalized = normalizeDeviceId(deviceId);
  if (!normalized) return false;
  return Boolean(state.offline.snapshots[normalized]);
};

export const connectionModeLabel = (state: AppState) => {
  if (state.connection.discoveryMode === "automatic") return "Automatic path selection";
  if (state.connection.discoveryMode === "global") {
    return `Global discovery via ${state.connection.discoveryServer}`;
  }
  if (state.connection.discoveryMode === "lan") return "LAN discovery";
  return `Direct ${state.connection.host || "127.0.0.1"}:${state.connection.port}`;
};

export const connectTargetLabel = (state: AppState) => {
  const targetId = normalizeDeviceId(
    state.connection.remoteId || state.devices.selectedSavedDeviceId,
  );
  if (!targetId) return "";
  const saved = state.devices.savedDevices.find((device) =>
    sameDeviceId(device.id, targetId),
  );
  const savedName = saved?.name.trim() ?? "";
  return savedName ? `${savedName} (${targetId})` : targetId;
};

export const visibleDirectoryEntries = (state: AppState) => {
  const { entries, localDirectoryOverlay, currentFolderId, currentPath } = state.session;
  const merged = new Map(entries.map(entry => [entry.path, entry]));
  if (localDirectoryOverlay?.folderId === currentFolderId && localDirectoryOverlay.path === currentPath &&
      localDirectoryOverlay.sourceDeviceId === activeSourceDeviceId(state)) {
    for (const entry of localDirectoryOverlay.entries) {
      if (!merged.has(entry.path)) merged.set(entry.path, entry);
    }
  }
  return sortAndFilterFileEntries([...merged.values()], state.ui.directorySortMode, state.ui.directoryNameFilter);
};

export const directoryTotalPages = (state: AppState) =>
  Math.max(1, Math.ceil(visibleDirectoryEntries(state).length / state.ui.directoryPageSize));

export const directoryCurrentPage = (state: AppState) =>
  Math.min(
    directoryTotalPages(state),
    Math.max(1, Math.floor(state.session.directoryPage || 1)),
  );

export const paginatedDirectoryEntries = (state: AppState) => {
  const pageSize = state.ui.directoryPageSize;
  const page = directoryCurrentPage(state);
  const start = (page - 1) * pageSize;
  return visibleDirectoryEntries(state).slice(start, start + pageSize);
};

export const folderVersionKeyFromState = (state: AppState, folderId: string) => {
  const syncState = state.session.folderSyncStates.find(
    (item) => item.folderId === folderId,
  );
  return syncState ? `${syncState.remoteIndexId}:${syncState.remoteMaxSequence}` : "";
};

export const cacheFileKeyExists = (
  state: AppState,
  folderId: string,
  path: string,
) => state.favorites.cachedFileKeys.has(cachedFileKey(folderId, path));

export const favoriteEntryKey = (
  folderId: string,
  path: string,
  kind: "folder" | "file",
) => favoriteKey(folderId, path, kind);

export const downloadProgressText = (
  downloadedBytes: number,
  totalBytes: number,
  elapsedSeconds: number,
) => {
  const speed = downloadedBytes / Math.max(elapsedSeconds, 0.001);
  const percent =
    totalBytes > 0 ? Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100)) : 0;
  const remainingBytes = Math.max(totalBytes - downloadedBytes, 0);
  const etaSeconds =
    speed > 0 ? remainingBytes / speed : Number.POSITIVE_INFINITY;
  return `${percent}% • ${formatRate(speed)} • ETA ${formatEta(etaSeconds)}`;
};

export const downloadTransportText = (
  transportKind: "direct-tcp" | "direct-quic" | "relay" | "" | undefined,
  connectionScope?: ConnectionScope | "",
) => {
  const transport = transportKind === "relay" ? "relay" : "direct";
  const scope = connectionScope === "lan" ? "LAN" : connectionScope === "wan" ? "WAN" : "unknown";
  return `${transport} · ${scope}`;
};

<svelte:options runes={true} />
<script lang="ts">
  import { PIM_TAB_VISIBLE } from "./app/features.ts";
  import { onDestroy, onMount, tick } from "svelte";
  import { invoke, addPluginListener } from "@tauri-apps/api/core";
  import {
    createSyncpeerBrowserClient,
    createSyncpeerSessionStore,
    cachedFileKey,
    folderPasswordScopedKey,
    observePeer,
    isValidSyncthingDeviceId,
    normalizeDeviceId,
    parseServiceSessionStatusEvent,
    type UiLogEntry,
  } from "@syncpeer/core/browser";
  import { sanitizeDiagnosticText } from "../../shared/modules/diagnosticSanitizer.ts";
  import DiagnosticsPage from "./DiagnosticsPage.svelte";
  import AppHeader from "./components/AppHeader.svelte";
  import DeviceTab from "./components/DeviceTab.svelte";
  import DeviceSettingsPanels from "./components/DeviceSettingsPanels.svelte";
  import SettingsPage from "./components/SettingsPage.svelte";
  import DeviceNameOnboarding from "./components/DeviceNameOnboarding.svelte";
  import FavoritesTab from "./components/FavoritesTab.svelte";
  import FoldersTab from "./components/FoldersTab.svelte";
  import PimTab from "./components/PimTab.svelte";
  import { createTauriAdapters } from "./lib/tauriAdapters.js";
  import { syncOverview } from "./lib/folderSyncStatus.ts";
  import { getAppBuildInfo } from "./lib/appInfo.ts";
  import {
    createAppActions,
    formatBytes,
    formatModified,
    rootFolderEntries,
    withdrawnLocalFolderEntries,
  } from "./app/actions.ts";
  import { createNavigableAppActions } from "./app/navigation.ts";
  import { createDiagnosticsActions } from "./app/diagnosticsActions.ts";
  import {
    importProviderPimFromSyncthingFolder,
    initializePimFolder,
    pickAndroidPimDirectory,
    syncAndroidPimNow,
  } from "./app/pimActions.ts";
  import { createTransferRuntime } from "./app/transferRuntime.ts";
  import { createServiceTransferReconciler } from "./app/serviceTransferRecovery.ts";
  import {
    activeFolderPasswords,
    connectionDetails,
    advertisedDevices,
    advertisedFolders,
    consentedRemoteFolders,
    applySessionState,
    activeDownloadProgressPercent as downloadProgressPercent,
    activeDownloadSummary as downloadSummary,
    connectTargetLabel,
    directoryCurrentPage,
    directoryTotalPages,
    connectionModeLabel,
    downloadButtonLabel,
    folderIsLocked,
    folderLockLabel,
    folderState,
    isLanDiscoveredDevice,
    isSavedDeviceAwaitingRemoteApproval,
    paginatedDirectoryEntries,
    persistState,
    pushClientLog,
    pushSessionLog,
    observeSessionLogs,
    localDocumentFolders,
    visibleBreadcrumbs,
    createInitialState,
    applySensitiveAppState,
    readLegacySensitiveState,
    readLegacyFolderPasswords,
    sensitiveAppState,
    activeSourceDeviceId,
    applyFolderSelectionSettings,
  } from "./app/state.ts";
  import { peerListingFromEntries } from "@syncpeer/core/filesystem";
  import { createEncryptedUiStateStore } from "./app/encryptedUiState.ts";
  import { loadVerifiedFolderPasswords } from "./app/credentialLoading.ts";
  import { createPersistentSessionLogs } from "./app/sessionLogPersistence.ts";
  import { formatPeerSupportBundle, peerSupportBundleFileName } from "./app/peerSupportBundle.ts";
  import { createLatestDistinctTask } from "./app/latestDistinctTask.ts";
  import { readInitialVaultStatus } from "./app/initialVault.ts";
  import AboutPage from "./AboutPage.svelte";
  import FolderSettingsPage from "./FolderSettingsPage.svelte";
  import GeneralSettingsPage from "./GeneralSettingsPage.svelte";
  import NewFolderPage from "./NewFolderPage.svelte";
  import VersionsPage from "./VersionsPage.svelte";
  import { applyTheme } from "./app/theme.ts";
  import { documentStoragePreparationIssue, isPrivateStorageRecoveryIssue, previousInstallationStorageNotice } from "./app/storageErrors.ts";
  import { isConfiguredDeviceName, suggestedClientName } from "./app/suggestedNames.ts";
  import { localDiscoveryHealthFromDiagnostics } from "./app/connectionNotices.ts";
  import { requestLocalDataReset } from "./app/localReset.ts";
  import FolderOpen from "lucide-svelte/icons/folder-open";
  import Smartphone from "lucide-svelte/icons/smartphone";
  import Star from "lucide-svelte/icons/star";
  import CalendarDays from "lucide-svelte/icons/calendar-days";

  type SyncpeerTestWindow = Window & {
    __syncpeerSetDownloadProgress?: (
      folderId: string,
      path: string,
      text: string,
      percent: number,
    ) => void;
    __syncpeerClearDownloadProgress?: () => void;
    __syncpeerDigestCachedFile?: (path: string) => Promise<string | null>;
    __syncpeerFolderProbe?: (folderId: string) => {
      page: string;
      activeTab: string;
      localRegistered: boolean;
      sessionRegistered: boolean;
      rootRegistered: boolean;
      rootCount: number;
      selectedFolder: boolean;
    };
    __syncpeerStateProbe?: () => {
      currentFolderId: string;
      currentPath: string;
      isConnected: boolean;
      isRefreshing: boolean;
      uploadMessage: string;
      uploadProgressActive: boolean;
      logs: Array<{ event: string; message: string }>;
      syncTrace: Array<{ event: string; timestampMs: number; fileCount?: number; changed?: boolean }>;
    };
    __syncpeerObserveLogEntries?: (
      observer: (entry: { event: string; details?: unknown }) => void,
    ) => () => void;
    __syncpeerStoreStateProbe?: () => {
      currentFolderId: string;
      currentPath: string;
      phase: string;
      hasRemoteFs: boolean;
      directoryStatus: string;
      requestEpoch: number;
    };
    __syncpeerReadCachedDocument?: (folderId: string, path: string) => Promise<number[] | null>;
    __syncpeerDocumentProbe?: (folderId: string) => Promise<{ registered: boolean; downloads: boolean; signedCredential: boolean; conflictCount: number }>;
    __syncpeerSetRelayPoolUrl?: (url: string) => void;
  };
  let app = $state(createInitialState());
  let systemPrefersDark = $state(false);
  let contentElement = $state<HTMLElement | null>(null);
  let privateStorageRecoveryMessage = $state<string | null>(null);
  let privateStorageResetPending = $state(false);
  let privateStorageResetError = $state("");
  let localStorageInitializing = $state(false);
  const showDeviceNameOnboarding = $derived(
    !app.ui.deviceNameConfirmed || !isConfiguredDeviceName(app.connection.deviceName)
  );
  const onboardingSuggestedName = $derived(
    isConfiguredDeviceName(app.connection.deviceName)
      ? app.connection.deviceName.trim()
      : suggestedClientName()
  );

  async function resetPrivateStorage() {
    privateStorageResetPending = true;
    privateStorageResetError = "";
    try {
      await requestLocalDataReset({
        invoke: (command, args) => invoke(command, args),
        prompt: message => window.prompt(message),
        clearLocalState: () => window.localStorage.clear(),
      });
    } catch {
      privateStorageResetError = "Syncpeer could not reset its private local data. Nothing outside the app was changed.";
    } finally {
      privateStorageResetPending = false;
    }
  }

  const handlePeerLog = (entry: UiLogEntry) => {
    pushClientLog(app, entry);
    if (entry.event !== "client.incoming.pending_device") return;
    const detail = entry.details as { deviceId?: unknown } | null;
    const id = normalizeDeviceId(typeof detail?.deviceId === "string" ? detail.deviceId : "");
    if (!isValidSyncthingDeviceId(id) || id === app.devices.currentDeviceId) return;
    app.devices.peerDiscovery = observePeer(app.devices.peerDiscovery, id,
      { kind: "incoming", lastSeenAtMs: Date.now() });
  };
  const { hostAdapter, platformAdapter, documentCommand, connectDocumentFolder, disconnectDocumentFolder, syncDocumentFolders, folderCredentials, biometric, checkLocalStorage, logFile, registerNativeFolder, forgetNativeFolder, nativeFolderMode, directFolderAccess } = createTauriAdapters({
    onLog: entry => {
      pushClientLog(app, entry);
      if (entry.event !== "tauri.discovery.local.result") return;
      const status = localDiscoveryHealthFromDiagnostics(entry.details);
      if (!status) return;
      app.devices.localDiscoveryHealth = status.health;
      app.devices.localDiscoveryNotice = status.notice;
    },
  });
  const client = createSyncpeerBrowserClient({
    hostAdapter,
    platformAdapter,
    onLog: handlePeerLog,
  });
  const sessionStore = createSyncpeerSessionStore({
    transport: client,
    onTrace: (event) => {
      pushSessionLog(app, event.level, event.event, event.message, event.details);
    },
  });
  const appInfo = getAppBuildInfo();
  const logHistory = appInfo.runtimeSurface === "android-ui"
    ? createPersistentSessionLogs({
        port: request => invoke("syncpeer_android_diagnostic_logs", { request }),
        deferHistory: true,
        runId: crypto.randomUUID(),
        onStarted: ({ nativePid }) => {
          pushSessionLog(app, "info", "diagnostics.native.process",
            "Native diagnostic journal opened.", { nativePid });
        },
        onRestored: ({ startedAtMs, items }) => {
          app.logs.previousRunStartedAtMs = startedAtMs;
          app.logs.previousRunItems = items;
          app.logs.historyAvailable = true;
          app.logs.historyError = "";
        },
        onNativeExit: item => {
          // Native already durably recorded this event. Show it immediately
          // without re-enqueuing an identical diagnostic entry.
          app.logs.items = [item, ...app.logs.items].slice(0, 4000);
        },
      })
    : null;
  const stopLogObserver = logHistory ? observeSessionLogs(app, logHistory.record) : () => {};
  let logExportStatus = $state<"preparing" | "copying" | "saving" | "sharing" | null>(null);
  const exportLogsWithHistory = (
    kind: "copy" | "save" | "share", action: () => void | Promise<void>,
  ): void => {
    // Prevent repeat taps from launching overlapping journal scans/share sheets.
    if (logExportStatus !== null) return;
    logExportStatus = "preparing";
    const startedAtMs = Date.now();
    void (async () => {
      pushSessionLog(app, "info", "diagnostics.export.requested",
        "Diagnostic export started.", { kind });
      await logHistory?.flushAll();
      try { await logHistory?.readRecentHistory(); }
      catch (error) {
        app.logs.historyError = "Historical diagnostics could not be recovered from Android's encrypted journal.";
        pushSessionLog(app, "error", "diagnostics.history.restore_failed",
          "Encrypted previous-run logs could not be read.",
          { reason: error instanceof Error ? error.message : String(error) });
      }
      pushSessionLog(app, "info", "diagnostics.export.history_ready",
        "Diagnostic history prepared for export.",
        { kind, durationMs: Date.now() - startedAtMs,
          historyEntryCount: app.logs.previousRunItems.length });
      // The history_ready marker is itself journaled. Flush it before testing
      // for unconfirmed writes, otherwise every export falsely warns about its
      // own newly queued diagnostic event.
      await logHistory?.flushAll();
      // Read the service's current-run TLS/QUIC/relay trace separately: the
      // WebView logger sees only its own events, while restore() excludes the
      // current run by design.
      if (logHistory) {
        try {
          app.logs.currentNativeItems = await logHistory.readCurrentNativeTrace();
        } catch (error) {
          app.logs.currentNativeItems = [];
          pushSessionLog(app, "warning", "diagnostics.native_current.unavailable",
            "Current native network diagnostics could not be exported.",
            { category: error instanceof Error ? error.name : "unknown" });
        }
      }
      if (logHistory && logHistory.pending() > 0) {
        app.logs.historyError = "Current diagnostic entries have not been confirmed in encrypted storage.";
        pushSessionLog(app, "warning", "diagnostics.persistence.unconfirmed",
          "Some current logs are still pending native storage.");
      }
      logExportStatus = kind === "share" ? "sharing" : kind === "save" ? "saving" : "copying";
      await action();
    })().catch(error => {
      pushSessionLog(app, "error", "diagnostics.export.failed",
        error instanceof Error ? error.message : "Could not export diagnostics.");
    }).finally(() => {
      logExportStatus = null;
    });
  };
  const sharePeerSupportBundle = async (diagnosticsJson: string): Promise<void> => {
    if (!logFile?.share) throw new Error("Native file sharing is unavailable.");
    pushSessionLog(app, "info", "diagnostics.peer_probe.export",
      "Preparing focused peer diagnostics and current native trace.");
    // A focused report already contains live WebView logs and the native
    // in-memory ring. It must not block the share sheet on slow Keystore
    // encryption/fsync of the independent durable crash journal.
    const traceStartedAt = Date.now();
    let native = app.logs.currentNativeItems;
    if (logHistory) {
      try {
        native = await logHistory.readCurrentNativeTrace(400);
        app.logs.currentNativeItems = native;
      } catch {
        native = [];
        pushSessionLog(app, "warning", "diagnostics.peer_probe.native_trace_unavailable",
          "Current Android transport trace could not be included.",
          { reasonCategory: "journal_read_failed" });
      }
    }
    pushSessionLog(app, "info", "diagnostics.peer_probe.trace_ready",
      "Focused diagnostic trace prepared.",
      { durationMs: Date.now() - traceStartedAt, nativeEventCount: native.length });
    const contents = formatPeerSupportBundle(
      appInfo, diagnosticsJson, app.logs.items, native, app.logs.journalStarted);
    await logFile.share(peerSupportBundleFileName(new Date()), contents);
  };

  const transferRuntime = createTransferRuntime({
    state: app,
    client,
    runtimeSurface: appInfo.runtimeSurface,
  });
  const serviceTransfers = createServiceTransferReconciler({ state: app, client, transfers: transferRuntime });
  const refreshServiceTransfers = () => {
    if (appInfo.runtimeSurface !== "android-ui") return;
    void serviceTransfers.refresh().catch(() => undefined);
  };
  const baseActions = createAppActions({
    state: app,
    client,
    sessionStore,
    transfers: transferRuntime,
    savePasswords: folderCredentials ? async passwords => {
      if (!app.passwords.secureStorage) throw new Error("Unlock folder storage before changing passwords.");
      await folderCredentials.save(passwords);
    } : undefined,
    logFile,
  });
  // Android's service owns background sync. Refresh folder summaries while a
  // pass reports progress, at most every 2 s, plus once when it ends.
  let summaryRefreshAtMs = 0;
  let unsubscribeServiceStatus: (() => void) | undefined;
  const refreshSummariesFromService = (stage: string) => {
    const finished = stage === "complete" || stage === "completed" || stage === "failed";
    const now = Date.now();
    if (!finished && now - summaryRefreshAtMs < 2000) return;
    summaryRefreshAtMs = now;
    void baseActions.loadFavoriteSyncStates();
  };
  if (platformAdapter.subscribeServiceSessionEvents) {
    void platformAdapter.subscribeServiceSessionEvents(value => {
      const event = parseServiceSessionStatusEvent(value);
      if (event?.sync) refreshSummariesFromService(event.sync.stage);
    }).then(cleanup => { unsubscribeServiceStatus = cleanup; }, () => undefined);
  }
  const actions = createNavigableAppActions({
    state: app,
    actions: baseActions,
    history: window.history,
    location: window.location,
    events: window,
  });
  const diagnosticsActions = createDiagnosticsActions({
    state: app,
    client,
    appInfo,
    readDeviceHealth: appInfo.runtimeSurface === "android-ui"
      ? () => invoke("syncpeer_android_readiness") : undefined,
    readDiagnosticJournal: appInfo.runtimeSurface === "android-ui"
      ? async () => {
          const response = await invoke<{ runs: unknown[] }>("syncpeer_android_diagnostic_logs",
            { request: { operation: "list" } });
          return { writeInitialized: app.logs.journalStarted,
            runCount: Array.isArray(response.runs) ? response.runs.length : 0,
            queued: logHistory?.pending() ?? 0 };
        } : undefined,
  });
  const pimDependencies = { state: app, client, sessionStore };

  let uiStateLoaded = false;
  // Never expose mutable peer controls before encrypted peer state is hydrated:
  // a late vault read could otherwise overwrite peers added during startup.
  let peerStateInitializing = $state(Boolean(folderCredentials));
  let firstPeerInviteReady = $state(!folderCredentials);

  const encryptedUiState = createEncryptedUiStateStore({
    command: documentCommand,
    readLegacy: readLegacySensitiveState,
    apply: value => applySensitiveAppState(app, value),
    onFailure: (event, error) => {
      try {
        pushSessionLog(app, "warning", event,
          "Encrypted app state could not be saved; the next change retries.",
          { message: error instanceof Error ? error.message : String(error) });
      } catch { /* Diagnostics must not block the app. */ }
    },
  });

  async function loadEncryptedUiState() {
    if (uiStateLoaded || !folderCredentials) return;
    // Only called after the vault's unlocked state has been checked by loadFolderCredentials.
    uiStateLoaded = await encryptedUiState.load();
  }

  const persistSensitiveState = () => encryptedUiState.scheduleSave(sensitiveAppState(app));

  const saveDeviceName = (name: string) => {
    app.connection.deviceName = name;
    app.ui.deviceNameConfirmed = true;
    app.currentPage = "main";
    app.activeTab = "devices";
    persistState(app);
    void actions.onAppForeground();
    persistSensitiveState();
  };

  const dismissFirstPeerInvitation = () => {
    app.ui.firstPeerInvitationDismissed = true;
    persistState(app);
  };
  const openFirstPeerSetup = async (manual: boolean) => {
    dismissFirstPeerInvitation();
    actions.switchTab("devices");
    app.ui.showAddDevice = manual;
    app.ui.showDiscoveredDevices = !manual;
    if (!manual) void actions.discoverLocalDevices();
    await tick();
    if (manual) document.querySelector<HTMLInputElement>('[data-testid="new-peer-device-id"]')?.focus();
  };

  async function loadFolderCredentials(knownUnlocked = false) {
    if (!folderCredentials) return;
    if (!knownUnlocked) {
      const status = await documentCommand<{ vault: { phase: string } }>({ operation: "status" });
      if (status.vault.phase !== "unlocked") return;
    }
    await loadEncryptedUiState();
    const pending = { ...readLegacyFolderPasswords(), ...app.passwords.saved };
    const verifiedPasswords = await loadVerifiedFolderPasswords(folderCredentials, pending);
    app.passwords.saved = verifiedPasswords;
    app.passwords.drafts = { ...verifiedPasswords };
    app.passwords.secureStorage = true;
    persistState(app, true);
    const restoreRegistrations = async () => {
      const knownFolders = Object.values(app.offline.snapshots).flatMap(snapshot => snapshot.folders)
        .map(folder => ({ ...folder, needsPassword: true }));
      app.localFolders = localDocumentFolders(await syncDocumentFolders(knownFolders, {}));
      if (app.session.folders.length > 0) {
        app.localFolders = localDocumentFolders(
          await syncDocumentFolders(consentedSessionFolders(app.session.folders), activeFolderPasswords(app)),
        );
      }
    };
    if (peerStateInitializing) {
      // The protected peer roster and credentials are already verified.
      // Registry/cache work can run after the controls become available.
      peerStateInitializing = false;
      void restoreRegistrations().catch(error => {
        pushSessionLog(app, "warning", "app.folder_registration.deferred_failed",
          "Local document registrations will be retried when the folder state changes.",
          { message: error instanceof Error ? error.message : String(error) });
      });
    } else {
      await restoreRegistrations();
    }
  }


  async function unlockWithBiometric() {
    if (!biometric) throw new Error("Biometric unlock is unavailable.");
    if (!await biometric.authenticate()) throw new Error("Biometric authentication was not completed.");
    await documentCommand({ operation: "unlockRemembered" });
    await loadFolderCredentials();
  }

  async function rotateMasterPassword(password: string) {
    await documentCommand({ operation: "changeMasterPassword", password });
    await loadFolderCredentials();
  }

  async function importPeerFolder(peerId: string, folderId: string, password: string) {
    if (!app.session.isConnected || app.session.remoteDevice?.id !== peerId || !folderCredentials) {
      throw new Error("Reconnect to the approved peer first.");
    }
    const passwords = activeFolderPasswords(app);
    const recovered = password || passwords[folderId];
    if (!recovered) throw new Error("A folder password is required.");
    const overview = await client.connectAndGetOverview({ ...connectionDetails(app),
      folderPasswords: { ...passwords, [folderId]: recovered } });
    const folder = overview.folders.find(value => value.id === folderId);
    if (app.session.remoteDevice?.id !== peerId || !folder?.encrypted || folder.needsPassword) {
      throw new Error("The approved encrypted folder could not be unlocked.");
    }
    await connectDocumentFolder({ id: folder.id, label: folder.label || folder.id, password: recovered });
    const saved = { ...await folderCredentials.load(), [folderPasswordScopedKey(peerId, folderId)]: recovered };
    await folderCredentials.save(saved);
    await loadFolderCredentials();
    await sessionStore.actions.setFolderPasswords(activeFolderPasswords(app));
    await sessionStore.actions.refreshOverview(connectionDetails(app));
  }

  const consentedSessionFolders = (folders: ReturnType<typeof sessionStore.getState>["folders"]) =>
    consentedRemoteFolders(app, folders);

  /** The connected peer's current file list for a folder; null when no peer session can list it. */
  async function listPeerFiles(folderId: string) {
    const remoteFs = app.session.isConnected ? app.session.remoteFs : null;
    const sourceDeviceId = activeSourceDeviceId(app);
    if (!remoteFs?.listFiles || !sourceDeviceId) return null;
    return peerListingFromEntries(sourceDeviceId, Date.now(), await remoteFs.listFiles(folderId));
  }

  async function migrateDocumentFolder(folderId: string, target: "encrypted" | "plaintext") {
    if (target === "encrypted") {
      const folder = app.session.folders.find(value => value.id === folderId) ?? app.localFolders.find(value => value.id === folderId);
      await connectDocumentFolder({ id: folderId, label: folder?.label ?? folderId, password: activeFolderPasswords(app)[folderId] });
    } else await disconnectDocumentFolder(folderId);
    app.localFolders = localDocumentFolders(
      await syncDocumentFolders(consentedSessionFolders(app.session.folders), activeFolderPasswords(app)),
    );
  }

  type FolderSyncRequest = {
    folders: ReturnType<typeof sessionStore.getState>["folders"];
    passwords: Record<string, string>;
  };
  const queueFolderSync = createLatestDistinctTask({
    keyOf: ({ folders, passwords }: FolderSyncRequest) => JSON.stringify([
      folders.map(folder => [folder.id, folder.label, folder.encrypted, folder.needsPassword]),
      passwords,
    ]),
    run: ({ folders, passwords }: FolderSyncRequest) => syncDocumentFolders(folders, passwords),
    onSuccess: folders => {
      app.localFolders = localDocumentFolders(folders);
      // Registrations alone do not prove a removed share has local contents.
      // Retain local data and update its visibility from the actual cache inventory.
      void client.listCachedFiles().then(files => {
        app.favorites.localCopyFolderIds = new Set(files.map(file => file.folderId));
      }).catch(() => { /* Keep previous inventory when the service is unavailable. */ });
      privateStorageRecoveryMessage = null;
    },
    onError: (error, input) => {
      const issue = documentStoragePreparationIssue(input.folders.length, error);
      app.ui.recentError = issue.message;
      privateStorageRecoveryMessage = issue.canResetPrivateStorage ? issue.message : null;
      void syncDocumentFolders([], {}).then(folders => {
        app.localFolders = localDocumentFolders(folders);
      }).catch(() => { /* Retain known roots while native storage is unavailable. */ });
    },
  });
  const scheduleFolderSync = (folders: FolderSyncRequest["folders"]) => {
    const consented = consentedSessionFolders(folders);
    // The provider must not expose an empty registration that no authorized
    // peer currently offers; keep the session's visible ids in memory only.
    void documentCommand({ operation: "setVisibleFolders", ids: consented.map(folder => folder.id) })
      .catch(() => { /* Provider visibility is best effort. */ });
    return queueFolderSync({ folders: consented, passwords: activeFolderPasswords(app) });
  };


  const unsubscribe = sessionStore.subscribe((next) => {
    applySessionState(app, next);
    // The initial disconnected snapshot has no folders. Sending an empty
    // cacheRegistrations request here competes with the vault's first status
    // read and occupied the Android runtime for another 8 seconds in logs.
    // Once either live or local folders exist, keep normal reconciliation.
    if (next.folders.length > 0 || app.localFolders.length > 0)
      scheduleFolderSync(next.folders);
    actions.syncNavigationRoute();
    if (
      next.phase === "connected" &&
      !next.pending.loadingDirectory &&
      (next.directory.status === "ready" || !next.currentFolderId)
    ) {
      void actions.restoreNavigationRoute(true);
    }
  });

  let activePasswords = $derived(activeFolderPasswords(app));
  let currentAdvertisedDevices = $derived(advertisedDevices(app));
  let currentAdvertisedFolders = $derived(advertisedFolders(app));
  let currentBreadcrumbs = $derived(visibleBreadcrumbs(app));
  let currentRootFolders = $derived(rootFolderEntries(app));
  let currentLocalCopyFolders = $derived(withdrawnLocalFolderEntries(app));
  let currentConnectionModeLabel = $derived(connectionModeLabel(app));
  let currentConnectTargetLabel = $derived(connectTargetLabel(app));
  let currentDirectoryEntries = $derived(paginatedDirectoryEntries(app));
  let currentDirectoryPage = $derived(directoryCurrentPage(app));
  let currentDirectoryTotalPages = $derived(directoryTotalPages(app));
  let activeDownloads = $derived(Object.values(app.favorites.activeDownloads));
  let activeDownloadProgressPercent = $derived(downloadProgressPercent(activeDownloads));
  let activeDownloadSummary = $derived(downloadSummary(activeDownloads));
  let syncHeader = $derived(syncOverview(app.sync.folderSummaries,
    activeDownloads.length > 0
      ? { label: activeDownloadSummary, percent: activeDownloadProgressPercent }
      : null));
  let contentScrollKey = $derived(
    `${app.currentPage}:${app.settingsSection}:${app.activeTab}:${app.session.currentFolderId}:${app.session.currentPath}`,
  );

  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let localDiscoveryTimer: ReturnType<typeof setInterval> | null = null;

  const cleanupAppRuntime = () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (localDiscoveryTimer) {
      clearInterval(localDiscoveryTimer);
      localDiscoveryTimer = null;
    }
    stopLogObserver();
    unsubscribeServiceStatus?.();
    logHistory?.dispose();
    encryptedUiState.cancelPendingSave();
    unsubscribe();
    actions.dispose();
    serviceTransfers.dispose();
    transferRuntime.dispose();
    // Android service owns the peer socket and in-flight durable jobs. A
    // destroyed/recreated WebView must not issue a native disconnect.
    if (appInfo.runtimeSurface !== "android-ui") void client.disconnect();
  };

  import.meta.hot?.dispose(cleanupAppRuntime);

  $effect(() => {
    // Historical decryption and IPC are not part of startup. Load on demand
    // when the user expands the log panel, or explicitly exports diagnostics.
    if (app.ui.isLogPanelExpanded && app.activeTab === "devices") {
      void logHistory?.restore().catch(() => {
        app.logs.historyError = "Could not load previous runs; try opening logs again.";
      });
    }
  });

  $effect(() => {
    persistState(app);
    persistSensitiveState();
  });

  $effect(() => {
    if (typeof document === "undefined") return;
    applyTheme(document.documentElement, app.ui.theme, systemPrefersDark);
  });

  $effect(() => {
    if (
      app.devices.savedDevices.length > 0 &&
      !app.devices.savedDevices.some(
        (device) => device.id === app.devices.selectedSavedDeviceId,
      )
    ) {
      const firstNonLanDiscovered = app.devices.savedDevices.find(
        (device) => !app.devices.lanDiscoveredDeviceIds.has(device.id),
      );
      app.devices.selectedSavedDeviceId = firstNonLanDiscovered?.id ?? "";
    } else if (app.devices.savedDevices.length === 0) {
      app.devices.selectedSavedDeviceId = "";
    }
  });

  $effect(() => {
    if (
      (app.connection.discoveryMode === "automatic" ||
        app.connection.discoveryMode === "global" ||
        app.connection.discoveryMode === "lan") &&
      app.connection.host === "127.0.0.1"
    ) {
      app.connection.host = "";
    }
  });

  $effect(() => {
    void sessionStore.actions.setFolderPasswords(activePasswords);
  });

  $effect(() => {
    if (app.ui.recentError && app.ui.recentError !== app.ui.lastLoggedError) {
      app.ui.lastLoggedError = app.ui.recentError;
      pushSessionLog(app, "error", "ui.error", app.ui.recentError);
    }
  });

  $effect(() => {
    const scrollKey = contentScrollKey;
    const element = contentElement;
    if (!element) return;
    void tick().then(() => {
      if (contentScrollKey !== scrollKey) return;
      element.scrollTop = 0;
    });
  });

  onMount(() => {
    let logHistoryStarted = false;
    let logHistoryStarting = false;
    const startLogHistory = () => {
      if (logHistoryStarted || logHistoryStarting || !logHistory) return;
      logHistoryStarting = true;
      void logHistory.start().then(() => {
        logHistoryStarted = true;
        app.logs.journalStarted = true;
        app.logs.historyError = "";
        pushSessionLog(app, "info", "diagnostics.persistence.ready",
          "Android confirmed encrypted diagnostic log storage is initialized.");
      }).catch(error => {
        app.logs.historyError = "Encrypted diagnostic storage is unavailable; retrying.";
        if (!app.logs.items.some(item => item.event === "diagnostics.persistence.failed"))
          pushSessionLog(app, "error", "diagnostics.persistence.failed",
            "Android did not confirm persistent diagnostic log storage.",
            { reason: error instanceof Error ? error.message : String(error) });
      }).finally(() => { logHistoryStarting = false; });
    };
    startLogHistory();
    const retryLogHistory = logHistory ? setInterval(startLogHistory, 5000) : null;
    const onUnhandledError = (event: ErrorEvent) => {
      const error = event.error;
      pushSessionLog(app, "error", "ui.unhandled_error",
        sanitizeDiagnosticText(event.message || "Uncaught JavaScript error.").slice(0, 600), {
          name: error instanceof Error ? error.name : "Unknown",
          stack: error instanceof Error ? sanitizeDiagnosticText(error.stack ?? "").slice(0, 1200) : "",
        });
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const message = reason instanceof Error ? reason.message :
        typeof reason === "string" ? reason :
        (typeof reason === "object" && reason !== null && "message" in reason &&
          typeof reason.message === "string") ? reason.message : String(reason);
      pushSessionLog(app, "error", "ui.unhandled_rejection",
        sanitizeDiagnosticText(message).slice(0, 600), {
          name: reason instanceof Error ? reason.name : typeof reason,
          stack: reason instanceof Error ? sanitizeDiagnosticText(reason.stack ?? "").slice(0, 1200) : "",
        });
    };
    const onPageHideForLogs = () => { void logHistory?.flush(); };
    window.addEventListener("error", onUnhandledError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    window.addEventListener("pagehide", onPageHideForLogs);
    const nativeTransferPoll = appInfo.runtimeSurface === "android-ui"
      ? setInterval(refreshServiceTransfers, 5000) : null;
    const stopNavigation = actions.startNavigation();
    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const updateSystemTheme = () => {
      systemPrefersDark = colorScheme.matches;
    };
    updateSystemTheme();
    colorScheme.addEventListener("change", updateSystemTheme);
    actions.setAppVisibility(document.visibilityState === "visible");
    let vaultBootstrapFailed = false;
    void (async () => {
      // Repair leftover downloaded-file metadata before the first cache read. A
      // reinstall can restore app data while removing the key that protects it.
      const storageCheck = await checkLocalStorage().catch(error => {
        pushSessionLog(app, "warning", "app.local_storage.check_failed",
          "Syncpeer could not check its local storage.", {
            message: error instanceof Error ? error.message : String(error),
          });
        return null;
      });
      if (storageCheck?.recoveredPreviousInstallationData) {
        app.ui.previousInstallationNotice = true;
        pushSessionLog(app, "warning", "app.local_storage.recovered",
          "Syncpeer cleared leftover downloaded-file data from a previous installation.");
      }
      // Do not treat a transient Android service startup error as an absent vault:
      // that silently skipped device-protected local storage provisioning.
      const initialVault = folderCredentials
        ? await readInitialVaultStatus(() => documentCommand<{ vault: { phase: string } }>({ operation: "status" }))
        : null;
      if (initialVault?.vault.phase === "uninitialized") {
        // Show the name-only first-run prompt without waiting on the encrypted-store KDF.
        localStorageInitializing = true;
        try {
          await documentCommand({ operation: "createLocalVault" });
          await loadFolderCredentials();
        } catch (error) {
          pushSessionLog(app, "warning", "app.local_vault.setup_failed",
            "Device-protected local storage could not be initialized; changes cannot be securely persisted.",
            { message: error instanceof Error ? error.message : String(error) });
          app.ui.recentError = "Protected local storage is unavailable. Check the secure storage provider in Settings.";
        } finally {
          localStorageInitializing = false;
        }
      } else if (initialVault?.vault.phase === "unlocked") {
        await loadFolderCredentials(true);
      } else if (initialVault?.vault.phase === "locked" && biometric &&
        await biometric.status().then(status => status.enabled).catch(() => false)) {
        await unlockWithBiometric().catch(() => undefined);
      }
      // Verified peer controls are interactive independently of document-cache
      // hydration. Start one foreground attempt without a duplicate late dial.
      peerStateInitializing = false;
      actions.restoreOfflineSnapshot(undefined, "startup");
      const foregroundConnection = actions.onAppForeground().catch(error => {
        pushSessionLog(app, "warning", "app.foreground.connect_failed",
          "Automatic foreground connection could not be established.",
          { message: error instanceof Error ? error.message : String(error) });
      });
      await Promise.all([actions.hydrate(), actions.refreshCurrentDeviceId()]);
      firstPeerInviteReady = true;
      await actions.restoreNavigationRoute(false);
      await foregroundConnection;
      refreshServiceTransfers();
      await actions.restoreNavigationRoute(true);
      app.ui.storageUnavailable = false;
      persistSensitiveState();
    })().catch(error => {
      vaultBootstrapFailed = true;
      app.ui.storageUnavailable = true;
      if (isPrivateStorageRecoveryIssue(error)) {
        const issue = documentStoragePreparationIssue(0, error);
        app.ui.recentError = issue.message;
        privateStorageRecoveryMessage = issue.canResetPrivateStorage ? issue.message : null;
      } else {
        const message = error instanceof Error ? error.message : String(error);
        if (/Document operation failed\. Check the vault and Android System WebView\./.test(message)) {
          pushSessionLog(app, "error", "app.vault.bootstrap_unavailable",
            "Android document storage could not open. Existing peer settings are not being reset.");
          app.ui.recentError = "Encrypted local storage could not be opened. Existing peers, device identity, and local files have not been reset. Do not uninstall or reset the app: export diagnostic logs and investigate the protected storage error before changing any data.";
        } else {
          app.ui.recentError = message || "Private local storage could not be initialized.";
        }
      }
    }).finally(() => {
      peerStateInitializing = false;
      // An unreadable protected roster is not a first-run empty roster.
      // Never invite the user to replace peer setup while its vault cannot load.
      firstPeerInviteReady = !vaultBootstrapFailed;
    });

    const recordDeviceHealth = (trigger: string) => {
      if (appInfo.runtimeSurface !== "android-ui") return;
      void invoke<Record<string, unknown>>("syncpeer_android_readiness")
        .then(result => pushSessionLog(app, "info", "android.device.health",
          "Read-only Android power and restriction snapshot.", { trigger, ...result }))
        .catch(error => pushSessionLog(app, "warning", "android.device.health.failed",
          "Android power and restriction snapshot unavailable.",
          { trigger, category: error instanceof Error ? error.name : typeof error }));
    };
    recordDeviceHealth("startup");
    const handleOnline = () => {
      void actions.onNetworkOnline();
      void actions.refreshActiveView();
    };
    const handleOffline = () => {
      void sessionStore.actions.setOnline(false);
    };
    const handleVisibilityChange = () => {
      const isVisible = document.visibilityState === "visible";
      if (!isVisible) void logHistory?.flush();
      actions.setAppVisibility(isVisible);
      recordDeviceHealth(isVisible ? "foreground" : "background");
      if (isVisible) {
        void actions.onAppForeground();
        refreshServiceTransfers();
        void actions.refreshActiveView();
      }
    };
    const handleFocus = () => {
      actions.setAppVisibility(true);
      void actions.onAppForeground();
      refreshServiceTransfers();
      void actions.refreshActiveView();
    };
    const handlePageShow = () => {
      actions.setAppVisibility(document.visibilityState === "visible");
      void actions.onAppForeground();
      refreshServiceTransfers();
      void actions.refreshActiveView();
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("pageshow", handlePageShow);

    if (import.meta.env.SYNCPEER_LAN_E2E === true) {
      const testWindow = window as SyncpeerTestWindow;
      // E2E instrumentation must observe the source stream, never a mounted
      // or expanded diagnostic UI panel.
      testWindow.__syncpeerObserveLogEntries = listener =>
        observeSessionLogs(app, entry => listener({ event: entry.event, details: entry.details }));
      testWindow.__syncpeerSetRelayPoolUrl = (url: string) => {
        app.connection.relayPoolUrl = url;
      };
      testWindow.__syncpeerReadCachedDocument = async (folderId, path) => {
        const record = (await platformAdapter.listCachedFiles?.() ?? [])
          .find(file => file.folderId === folderId && file.path === path);
        if (!record?.localPath || !platformAdapter.readBinaryFile) return null;
        return Array.from(await platformAdapter.readBinaryFile(record.localPath));
      };
      testWindow.__syncpeerSetDownloadProgress = (
        folderId: string,
        path: string,
        text: string,
        percent: number,
      ) => {
        app.favorites.isDownloading = true;
        app.favorites.activeDownloads = {
          ...app.favorites.activeDownloads,
          [cachedFileKey(folderId, path)]: {
            name: path.split("/").pop() || path,
            text,
            progressPercent: Math.max(0, Math.min(100, percent)),
          },
        };
      };
      testWindow.__syncpeerClearDownloadProgress = () => {
        app.favorites.isDownloading = false;
        app.favorites.activeDownloads = {};
        app.ui.downloadNotice = "";
      };
      testWindow.__syncpeerDigestCachedFile = async (path: string) => {
        const matches = (await platformAdapter.listCachedFiles?.() ?? []).filter(file => file.path === path);
        if (matches.length !== 1 || !platformAdapter.digestCachedFiles) return null;
        return (await platformAdapter.digestCachedFiles([{ folderId: matches[0].folderId, path }]))[0]?.hash ?? null;
      };
      testWindow.__syncpeerDocumentProbe = async folderId => {
        // Read through the desktop/Android-independent document owner, not the
        // Android-only native command. Never expose signed settings or secrets.
        const status = await documentCommand<{
          folders: Array<{ id: string; downloads: boolean }>;
        }>({ operation: "status" });
        const shared = await documentCommand<{
          settings: { folders?: Record<string, { credential?: unknown }> } | null;
          conflicts: unknown[];
        }>({ operation: "sharedPersonalSpaceSettings" });
        const folder = status.folders.find(item => item.id === folderId);
        return { registered: Boolean(folder), downloads: Boolean(folder?.downloads),
          signedCredential: Boolean(shared.settings?.folders?.[folderId]?.credential),
          conflictCount: shared.conflicts.length };
      };
      testWindow.__syncpeerStateProbe = () => ({
        currentFolderId: app.session.currentFolderId,
        currentPath: app.session.currentPath,
        isConnected: app.session.isConnected,
        isRefreshing: app.session.isRefreshing,
        uploadMessage: app.ui.uploadMessage,
        uploadProgressActive: app.ui.uploadProgressActive,
        logs: app.logs.items.slice(0, 20).map(({ event, message }) => ({ event, message })),
        // E2E-only: bounded failure diagnostics, never credentials or payloads.
        syncTrace: app.logs.items.filter(({ event }) =>
          /^(core\.(request\.|replica\.|incoming\.|index\.|bep\.|cluster\.|shared_folder\.index\.sent|discovery\.relay\.|socket\.closed|session\.)|client\.session\.|document\.(settings_refresh\.|session_folders\.)|session\.|folder\.open_)/.test(event))
          .slice(0, 320).map(({ event, timestampMs, details }) => {
            const value = details && typeof details === "object" ? details as Record<string, unknown> : {};
            const diagnosticError = /(?:failed|error|socket\.closed)$/.test(event);
            return { event, timestampMs,
              ...(typeof value.fileCount === "number" ? { fileCount: value.fileCount } : {}),
              ...(typeof value.changed === "boolean" ? { changed: value.changed } : {}),
              ...(diagnosticError && typeof value.message === "string"
                ? { reason: value.message.slice(0, 240) } : {}) };
          }),
      });
      testWindow.__syncpeerStoreStateProbe = () => {
        const state = sessionStore.getState();
        return {
          currentFolderId: state.currentFolderId,
          currentPath: state.currentPath,
          phase: state.phase,
          hasRemoteFs: state.remoteFs !== null,
          directoryStatus: state.directory.status,
          requestEpoch: state.requestEpoch,
          lastError: state.lastError?.slice(0, 180),
          directoryError: state.directory.error?.slice(0, 180),
          pending: state.pending,
          closureReason: state.closureReason?.slice(0, 180),
          connectionTransport: state.connectionTransport,
          folderSyncCount: state.folderSyncStates.length,
        };
      };
    }
    if (import.meta.env.DEV) {
      (window as SyncpeerTestWindow).__syncpeerFolderProbe = (folderId: string) => ({
        page: app.currentPage,
        activeTab: app.activeTab,
        localRegistered: app.localFolders.some(folder => folder.id === folderId),
        sessionRegistered: app.session.folders.some(folder => folder.id === folderId),
        rootRegistered: currentRootFolders.some(folder => folder.id === folderId),
        rootCount: currentRootFolders.length,
        selectedFolder: Boolean(app.session.currentFolderId),
      });
      (window as SyncpeerTestWindow).__syncpeerReadCachedDocument = async (folderId, path) => {
        const record = (await platformAdapter.listCachedFiles?.() ?? [])
          .find(file => file.folderId === folderId && file.path === path);
        if (!record?.localPath || !platformAdapter.readBinaryFile) return null;
        return Array.from(await platformAdapter.readBinaryFile(record.localPath));
      };
    }
    return () => {
      if (import.meta.env.SYNCPEER_LAN_E2E === true) {
        const testWindow = window as SyncpeerTestWindow;
        delete testWindow.__syncpeerSetRelayPoolUrl;
        delete testWindow.__syncpeerSetDownloadProgress;
        delete testWindow.__syncpeerClearDownloadProgress;
        delete testWindow.__syncpeerDigestCachedFile;
        delete testWindow.__syncpeerReadCachedDocument;
        delete testWindow.__syncpeerObserveLogEntries;
        delete testWindow.__syncpeerStateProbe;
        delete testWindow.__syncpeerDocumentProbe;
        delete testWindow.__syncpeerStoreStateProbe;
      }
      if (import.meta.env.DEV) {
        const testWindow = window as SyncpeerTestWindow;
        delete testWindow.__syncpeerFolderProbe;
        delete testWindow.__syncpeerReadCachedDocument;
      }
      window.removeEventListener("error", onUnhandledError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("pagehide", onPageHideForLogs);
      if (retryLogHistory !== null) clearInterval(retryLogHistory);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("pageshow", handlePageShow);
      colorScheme.removeEventListener("change", updateSystemTheme);
      if (nativeTransferPoll !== null) clearInterval(nativeTransferPoll);
      stopNavigation();
    };
  });

  $effect(() => {
    if (app.currentPage !== "main") return;
    const intervalMs = app.activeTab === "folders" ? 15000 : 60000;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (!app.ui.isAppVisible) return;
      void actions.refreshActiveView();
    }, intervalMs);
    return () => {
      if (refreshTimer) clearInterval(refreshTimer);
      refreshTimer = null;
    };
  });

  $effect(() => {
    if (app.currentPage !== "main") return;
    if (localDiscoveryTimer) clearInterval(localDiscoveryTimer);
    localDiscoveryTimer = setInterval(() => {
      if (!app.ui.isAppVisible) return;
      void actions.discoverLocalDevices();
    }, 15000);
    return () => {
      if (localDiscoveryTimer) clearInterval(localDiscoveryTimer);
      localDiscoveryTimer = null;
    };
  });

  onMount(() => {
    if (appInfo.runtimeSurface !== "android-ui") return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    void addPluginListener("syncpeer-android", "pendingPeer", event => {
      const candidate = event as { deviceId?: unknown; payload?: { deviceId?: unknown } };
      const deviceId = candidate.deviceId ?? candidate.payload?.deviceId;
      if (cancelled || typeof deviceId !== "string") return;
      handlePeerLog({ event: "client.incoming.pending_device", details: { deviceId },
        timestampMs: Date.now(), level: "info" });
    }).then(handle => {
      if (cancelled) void handle.unregister();
      else unsubscribe = () => { void handle.unregister(); };
    }).catch(() => undefined);
    return () => { cancelled = true; unsubscribe?.(); };
  });

  onDestroy(cleanupAppRuntime);
</script>

{#if app.ui.storageUnavailable}
  <!-- A storage failure must be actionable even before naming this device.
       Do not hide it behind first-run onboarding or ordinary peer controls. -->
  <div class="app-viewport" class:android-viewport={appInfo.runtimeSurface === "android-ui"}>
    <main class="content" data-testid="storage-unavailable">
      <section class="panel error-banner-panel">
        <h1>Local storage unavailable</h1>
        <p class="error">{app.ui.recentError || "Syncpeer could not open its private local storage."}</p>
        {#if privateStorageRecoveryMessage === app.ui.recentError}
          <div class="actions">
            <button type="button" data-testid="reset-unrecognized-private-storage"
              disabled={privateStorageResetPending} onclick={resetPrivateStorage}>
              {privateStorageResetPending ? "Resetting…" : "Reset Syncpeer local data"}
            </button>
          </div>
          {#if privateStorageResetError}<p class="error">{privateStorageResetError}</p>{/if}
        {/if}
        {#if logFile}
          <div class="actions">
            <button type="button" class="ghost" data-testid="storage-share-logs"
              disabled={logExportStatus !== null}
              onclick={() => exportLogsWithHistory("share", actions.shareSessionLogs)}>
              {logExportStatus ? "Preparing diagnostics…" : "Share diagnostic logs"}
            </button>
          </div>
        {/if}
      </section>
    </main>
  </div>
{:else if showDeviceNameOnboarding}
  <DeviceNameOnboarding suggestedName={onboardingSuggestedName} onSave={saveDeviceName} />
{:else}
  <!-- The Android status bar overlays the WebView in edge-to-edge mode.
       Every page (not only the main app header) must share this inset. -->
  <div class="app-viewport" class:android-viewport={appInfo.runtimeSurface === "android-ui"}>
  {#if app.currentPage === "main"}
  <div class="app-shell">
    <AppHeader
      phase={app.session.lifecyclePhase}
      connected={app.session.isConnected}
      peerPhase={app.session.peerStatus?.phase ?? null}
      peerError={app.session.peerStatus?.error ?? null}
      paused={app.ui.autoConnectPaused}
      expanded={app.ui.isConnectionDetailsExpanded}
      transferSummary={syncHeader?.text ?? ""}
      transferNotice={app.ui.downloadNotice}
      transferPercent={syncHeader?.percent ?? null}
      updatedAt={app.activeTab === "folders" ? app.session.lastUpdatedAt : ""}
      onOpenTransfer={() => actions.switchTab("folders")}
      onOpenSettings={() => actions.openGeneralSettings("overview")}
      onToggleDetails={() => {
        app.ui.isConnectionDetailsExpanded = !app.ui.isConnectionDetailsExpanded;
      }}
    />
    {#if app.ui.isConnectionDetailsExpanded}
      <section id="connection-details" class="connection-details" data-testid="connection-details">
        <div class="connection-details-main">
          <span>{currentConnectionModeLabel}</span>
          {#if app.session.connectionPath}
            <span>Path: {app.session.connectionPath}</span>
          {/if}
          {#if currentConnectTargetLabel}
            <span>Target: {currentConnectTargetLabel}</span>
          {/if}
          {#if app.session.peerStatus && app.session.peerStatus.phase !== "connected"}
            <span data-testid="peer-session-status">Peer: {app.session.peerStatus.phase}</span>
          {/if}
        </div>
        <button
          type="button"
          class="ghost connection-pause-control"
          data-testid="expert-connection-control"
          onclick={() => app.ui.autoConnectPaused
            ? actions.connect()
            : actions.disconnect()}
        >
          {app.ui.autoConnectPaused
            ? "Resume automatic connection"
            : "Pause automatic connection"}
        </button>
        {#if app.ui.expertView}
          <div class="connection-details-expert" data-testid="connection-expert-details">
            <span>Phase: {app.session.lifecyclePhase}</span>
            {#if app.session.peerStatus}
              <span>Peer phase: {app.session.peerStatus.phase}</span>
            {/if}
            <span>Attempt: {app.session.reconnectAttempt}</span>
            {#if app.session.nextRetryAtMs}
              <span>Next retry: {new Date(app.session.nextRetryAtMs).toLocaleTimeString()}</span>
            {/if}
            {#if app.session.upgradeStatus !== "idle"}
              <span>Upgrade: {app.session.upgradeStatus}</span>
            {/if}
            {#if app.session.closureReason}
              <span>Last closure: {app.session.closureReason}</span>
            {/if}
          </div>
        {/if}
      </section>
    {/if}
    <main class="content" data-testid="app-content" bind:this={contentElement}>
      {#if localStorageInitializing}
        <section class="panel" role="status" data-testid="local-storage-initializing">
          Preparing device-protected local storage… You can name this device now.
        </section>
      {/if}
      {#if firstPeerInviteReady && !peerStateInitializing && !app.ui.firstPeerInvitationDismissed && app.devices.savedDevices.length === 0}
        <section class="panel" role="dialog" aria-modal="false" aria-labelledby="first-peer-invitation-heading" data-testid="first-peer-invitation">
          <h2 id="first-peer-invitation-heading">Add your first peer</h2>
          <p>No other device is configured yet. Choose a device discovered on your LAN, or enter its Syncthing device ID and an optional name. The remote device must also approve the connection.</p>
          <div class="actions">
            <button type="button" class="primary" data-testid="first-peer-scan" onclick={() => void openFirstPeerSetup(false)}>Find nearby peers</button>
            <button type="button" class="ghost" data-testid="first-peer-manual" onclick={() => void openFirstPeerSetup(true)}>Enter device ID</button>
            <button type="button" class="ghost" data-testid="first-peer-dismiss" onclick={dismissFirstPeerInvitation}>Not now</button>
          </div>
        </section>
      {/if}
      {#if app.ui.showStabilityNotice}
        <section class="panel" data-testid="stability-notice">
          <p>Syncpeer is still experimental. Keep a verified copy of important files on another Syncthing peer or in a separate backup; do not rely on this app as your only copy.</p>
          <button type="button" class="ghost" onclick={() => {
            app.ui.showStabilityNotice = false;
            persistState(app);
          }}>I understand</button>
        </section>
      {/if}
      {#if app.ui.previousInstallationNotice}
        <section class="panel" data-testid="previous-installation-notice">
          <h2>{previousInstallationStorageNotice.heading}</h2>
          {#each previousInstallationStorageNotice.paragraphs as paragraph (paragraph)}
            <p>{paragraph}</p>
          {/each}
          <button type="button" class="ghost" onclick={() => {
            app.ui.previousInstallationNotice = false;
          }}>OK</button>
        </section>
      {/if}
      {#if app.ui.recentError}
        <section class="panel error-banner-panel">
          <p class="error">{app.ui.recentError}</p>
        </section>
      {/if}

      {#if app.approvals.pendingApprovalPromptDeviceId}
        <section class="panel">
          <p class="hint">
            This peer has not completed an authenticated connection.
            On the other device, add this device's ID or approve its incoming request.
            An approval prompt is not guaranteed to appear: the peer must be reachable
            and accepting incoming connections. Retry Connect after approving it.
          </p>
          <div class="item-meta">{app.approvals.pendingApprovalPromptDeviceId}</div>
          <div class="actions">
            <button
              class="ghost"
              onclick={() => {
                app.approvals.pendingApprovalPromptDeviceId = "";
              }}
              disabled={app.session.isConnecting}
            >
              Dismiss
            </button>
          </div>
        </section>
      {/if}

      {#if app.activeTab === "devices"}
        {#if peerStateInitializing}
          <section class="panel" role="status" data-testid="peer-state-initializing">
            Restoring saved peers from protected storage…
          </section>
        {:else}
        <DeviceTab onOpenSettingsSection={actions.openGeneralSettings}
          {app}
          advertisedDevices={currentAdvertisedDevices}
          advertisedFolders={currentAdvertisedFolders}
          isSavedDeviceAwaitingRemoteApproval={(deviceId) =>
            isSavedDeviceAwaitingRemoteApproval(app, deviceId)}
          isLanDiscoveredDevice={(deviceId) => isLanDiscoveredDevice(app, deviceId)}
          onUseSavedDevice={actions.useSavedDevice}
          onConnectDirectTcp={actions.connectSavedDeviceDirectTcp}
          onCopyCurrentDeviceId={actions.copyCurrentDeviceId}
          onEditLocalDeviceName={actions.editLocalDeviceName}
          onDiscoverDevices={actions.discoverLocalDevices}
          onAddSavedDevice={actions.addSavedDevice}
          onApproveAdvertisedDevice={actions.approveAdvertisedDevice}
          onApproveFolderSync={folder => { actions.approveFolderSync(folder); scheduleFolderSync(app.session.folders); }}
          onRevokeFolderSync={folder => { actions.revokeFolderSync(folder); scheduleFolderSync(app.session.folders); }}
          onEditSavedDeviceName={actions.editSavedDeviceName}
          onSetSavedDeviceIntroducer={actions.setSavedDeviceIntroducer}
          onRemoveSavedDevice={actions.removeSavedDevice}
          onPauseConnection={actions.disconnect}
          onResumeConnection={actions.connect}
        />
        {/if}
      {/if}

      {#if app.activeTab === "pim"}
        <PimTab
          {app}
          onPickAndroidPimDirectory={() => pickAndroidPimDirectory(pimDependencies)}
          onInitializePimFolder={() => initializePimFolder(pimDependencies)}
          onSyncAndroidPimNow={() => syncAndroidPimNow(pimDependencies)}
          onImportProviderPimFromFolder={() =>
            importProviderPimFromSyncthingFolder(pimDependencies)}
        />
      {/if}

      {#if app.activeTab === "favorites"}
        <FavoritesTab
          {app}
          onOpenDownloadedFilesPanel={actions.openDownloadedFilesPanel}
          onOpenFavorite={actions.openFavorite}
          onOpenCachedFile={actions.openCachedFile}
          onOpenCachedFileDirectory={actions.openCachedFileDirectory}
          onOpenCachedDirectory={actions.openCachedDirectory}
          onRemoveCachedFile={actions.removeCachedFile}
          onOpenOrDownloadFile={actions.openOrDownloadFile}
          onDownloadFile={actions.downloadFile}
          onCancelDownload={transferRuntime.cancelDownload}
          onRemoveFavorite={actions.removeFavorite}
          onRetryFavorite={actions.retryFavorite}
          onResolveFavoriteConflict={actions.resolveFavoriteConflict}
          onClearAllCache={actions.clearAllCache}
          {formatBytes}
          {formatModified}
        />
      {/if}

      {#if app.activeTab === "folders"}
        {#if !app.session.currentFolderId && (appInfo.runtimeSurface === "android-ui" || appInfo.runtimeSurface === "desktop-ui")}
          <button class="new-folder-action" data-testid="new-folder" onclick={actions.openNewFolder}>New shared folder</button>
        {/if}
        <FoldersTab
          {app}
          breadcrumbs={currentBreadcrumbs}
          rootFolders={currentRootFolders}
          localCopyFolders={currentLocalCopyFolders}
          onGoToRootView={actions.goToRootView}
          onGoToBreadcrumb={actions.goToBreadcrumb}
          onOpenFolderRoot={actions.openFolderRoot}
          onOpenFolderSettings={actions.openFolderSettings}
          onOpenVersions={actions.openVersions}
          onOpenDirectory={actions.openDirectory}
          onSetDirectoryPage={actions.setDirectoryPage}
          onSetDirectoryPageSize={actions.setDirectoryPageSize}
          onSetDirectorySortMode={actions.setDirectorySortMode}
          onSetDirectoryNameFilter={actions.setDirectoryNameFilter}
          onSetDirectoryViewMode={(mode) => {
            app.ui.directoryViewMode = mode;
          }}
          onOpenCachedDirectory={actions.openCachedDirectory}
          onOpenCachedFile={actions.openCachedFile}
          onOpenCachedFileDirectory={actions.openCachedFileDirectory}
          onOpenOrDownloadFile={actions.openOrDownloadFile}
          onDownloadFile={actions.downloadFile}
          onCancelDownload={transferRuntime.cancelDownload}
          onCancelTransfers={transferRuntime.cancelAll}
          onToggleFavorite={actions.toggleFavorite}
          onToggleFolderSync={actions.toggleFolderSync}
          isFolderLocked={(folderId) => folderIsLocked(app, folderId)}
          folderLockLabel={(folderId) => folderLockLabel(app, folderId)}
          folderState={(folderId) => folderState(app, folderId)}
          downloadButtonLabel={(folderId, path) => downloadButtonLabel(app, folderId, path)}
          entries={currentDirectoryEntries}
          directoryPage={currentDirectoryPage}
          directoryTotalPages={currentDirectoryTotalPages}
          directoryPageSize={app.ui.directoryPageSize}
          directoryViewMode={app.ui.directoryViewMode}
          directorySortMode={app.ui.directorySortMode}
          directoryNameFilter={app.ui.directoryNameFilter}
          {formatBytes}
          {formatModified}
          onHandleUploadClick={actions.handleUploadClick}
          onHandleUploadSelected={actions.handleUploadSelected}
        />
      {/if}
    </main>

    <nav class="bottom-tabs" aria-label="Main navigation">
      <button
        type="button"
        class={`tab-button ${app.activeTab === "favorites" ? "active" : ""}`}
        aria-current={app.activeTab === "favorites" ? "page" : undefined}
        onclick={(event) => actions.switchTab("favorites", event)}
      >
        <Star size={18} aria-hidden="true" />
        <span class="tab-label">Favorites</span>
      </button>
      <button
        data-testid="tab-folders"
        type="button"
        class={`tab-button ${app.activeTab === "folders" ? "active" : ""}`}
        aria-current={app.activeTab === "folders" ? "page" : undefined}
        onclick={(event) => actions.switchTab("folders", event)}
      >
        <FolderOpen size={18} aria-hidden="true" />
        <span class="tab-label">Folders</span>
      </button>
      <button
        data-testid="tab-devices"
        type="button"
        class={`tab-button ${app.activeTab === "devices" ? "active" : ""}`}
        aria-current={app.activeTab === "devices" ? "page" : undefined}
        onclick={(event) => actions.switchTab("devices", event)}
      >
        <Smartphone size={18} aria-hidden="true" />
        <span class="tab-label">Devices</span>
      </button>
      {#if PIM_TAB_VISIBLE}
      <button
        data-testid="tab-pim"
        type="button"
        class={`tab-button ${app.activeTab === "pim" ? "active" : ""}`}
        aria-current={app.activeTab === "pim" ? "page" : undefined}
        onclick={(event) => actions.switchTab("pim", event)}
      >
        <CalendarDays size={18} aria-hidden="true" />
        <span class="tab-label">PIM</span>
      </button>
      {/if}
    </nav>
  </div>
{:else if app.currentPage === "diagnostics"}
  <DiagnosticsPage
    onBack={actions.closeDiagnosticsPage}
    onLoadCatalog={diagnosticsActions.loadDiagnosticsCatalog}
    onRunTest={diagnosticsActions.runDiagnosticsTestById}
    onRunCategory={diagnosticsActions.runDiagnosticsCategory}
    onRunAll={diagnosticsActions.runAllDiagnostics}
    onSaveResults={logFile?.save}
    onShareResults={logFile?.share}
    onSharePeerSupportBundle={logFile?.share ? sharePeerSupportBundle : undefined}
  />
{:else if app.currentPage === "general-settings"}
  <SettingsPage section={app.settingsSection} onBack={actions.closeGeneralSettings} onSelect={section => {
    if (section === "about") actions.openAboutPage();
    else actions.openGeneralSettings(section);
  }}>
    {#if app.settingsSection === "personal-space" || app.settingsSection === "synchronization" || app.settingsSection === "storage" || app.settingsSection === "security"}
      {#key app.settingsSection}
  <GeneralSettingsPage embedded section={app.settingsSection} onBack={actions.closeGeneralSettings} onUnlock={loadFolderCredentials} onUnlockBiometric={unlockWithBiometric}
    onOpenFolderSettings={actions.openFolderSettings}
    command={documentCommand}
    onStartPairing={advertisedHost => client.startPairingInvitation({ advertisedHost, port: 0,
      confirm: code => window.confirm(`Confirm that both devices display pairing code ${code}.`) })}
    onJoinPairing={(invitation, password, remember) => client.joinPairingInvitation({ invitation, password, remember,
      confirm: code => window.confirm(`Confirm that both devices display pairing code ${code}.`) })}
    onTrustedDevicesChanged={() => client.disconnect()}
    getDefaultDeviceId={() => client.getDefaultDeviceId()}
    onPairedDevice={deviceId => {
      app.devices.newSavedDeviceId = deviceId;
      app.devices.newSavedDeviceCustomName = "Paired Syncpeer device";
      actions.addSavedDevice();
    }}
    onSettingsSaved={settings => applyFolderSelectionSettings(app, settings)}
    onRotateMasterPassword={rotateMasterPassword} {biometric} />
      {/key}
    {/if}
    {#if app.settingsSection !== "overview" && app.settingsSection !== "personal-space" && app.settingsSection !== "synchronization"}
      <DeviceSettingsPanels section={app.settingsSection}
        {app}
        onUseSavedDevice={actions.useSavedDevice}
          onResetDiscoveryServer={actions.resetDiscoveryServer}
          onClearAllCache={actions.clearAllCache}
          onClearOfflineFolderState={actions.clearOfflineFolderState}
          onOpenDiagnosticsPage={actions.openDiagnosticsPage}
          onCopyCurrentDeviceId={actions.copyCurrentDeviceId}
          {logExportStatus}
          onCopySessionLogs={() => exportLogsWithHistory("copy", actions.copySessionLogs)}
          onSaveSessionLogs={logFile ? () => exportLogsWithHistory("save", actions.saveSessionLogs) : undefined}
          onShareSessionLogs={logFile ? () => exportLogsWithHistory("share", actions.shareSessionLogs) : undefined}
          onEditLocalDeviceName={actions.editLocalDeviceName}
          onRegenerateDeviceId={actions.regenerateDeviceId}
          onCopyIdentityBackupSecret={actions.copyIdentityBackupSecret}
          onRestoreIdentityRecovery={actions.restoreIdentityRecovery}
          onConnectionSettingsChanged={actions.scheduleConnectionSettingsApply}
        />
    {/if}
  </SettingsPage>
{:else if app.currentPage === "folder-settings"}
  {@const selectedFolder = folderState(app, app.folderSettingsId)
    ?? app.localFolders.find(folder => folder.id === app.folderSettingsId)}
  {#key app.folderSettingsId}
    <FolderSettingsPage folderId={app.folderSettingsId} folderLabel={selectedFolder?.label ?? app.folderSettingsId}
      encrypted={Boolean(selectedFolder?.encrypted)} managedStorage={Boolean(folderCredentials)}
      locked={folderIsLocked(app, app.folderSettingsId)}
      passwordDraft={app.passwords.drafts[app.folderSettingsId] ?? activePasswords[app.folderSettingsId] ?? ""}
      passwordSaved={activePasswords[app.folderSettingsId] ?? ""} passwordError={selectedFolder?.passwordError ?? ""}
      actionError={app.ui.recentError ?? ""}
      onBack={actions.closeFolderSettings} onOpenGeneralSettings={actions.openGeneralSettings}
      onUpdatePassword={actions.updateFolderPasswordDraft} onSavePassword={actions.saveFolderPassword}
      onClearPassword={actions.clearFolderPassword}
      command={documentCommand} onImport={importPeerFolder}
      peerId={app.session.isConnected ? app.session.remoteDevice?.id ?? "" : ""}
      onRelease={(folderId, mode, confirmedText) => client.releaseLocalCopy(folderId, mode, confirmedText)}
      onSettingsSaved={settings => applyFolderSelectionSettings(app, settings)} onMigrate={migrateDocumentFolder}
      nativeFolderMode={nativeFolderMode} chooseNativeFolder={registerNativeFolder}
      {forgetNativeFolder}
    {directFolderAccess} {listPeerFiles}
      onMigrateBackend={async (folderId, target) => {
        await documentCommand({ operation: "migrateFolderBackend", id: folderId, target });
      }} />
  {/key}
{:else if app.currentPage === "new-folder"}
  <NewFolderPage onBack={actions.closeNewFolder} onOpenGeneralSettings={actions.openGeneralSettings}
    nativeFolderMode={nativeFolderMode} chooseNativeFolder={registerNativeFolder}
    {directFolderAccess}
    command={documentCommand}
    onCreate={async (label, nativeRootId, confirmInitialMerge) => {
      const id = crypto.randomUUID();
      await connectDocumentFolder({ id, label, createdLocally: true,
        ...(nativeRootId ? { storageBackend: "native" as const, nativeRootId } : {}),
        ...(confirmInitialMerge ? { confirmInitialMerge: true } : {}) });
      app.favorites.items = await client.upsertFavorite({ key: `folder:${id}:`, folderId: id,
        path: "", name: label, kind: "folder" });
      app.localFolders = localDocumentFolders(await syncDocumentFolders([], {}));
      await actions.starredSync();
    }} />
{:else if app.currentPage === "versions"}
  <VersionsPage name={app.versions.name} items={app.versions.items} loading={app.versions.loading}
    restoringId={app.versions.restoringId} error={app.versions.error}
    onBack={actions.closeVersions} onRestore={actions.restoreVersion} />
{:else}
  <AboutPage onBack={actions.closeAboutPage} />
{/if}
  </div>
{/if}

<style>
  .app-viewport {
    height: 100dvh;
    padding-top: env(safe-area-inset-top);
    overflow-y: auto;
    background: var(--bg-shell);
  }

  /* Some Android WebViews report a zero CSS safe-area inset despite
     edge-to-edge window flags. Keep a minimum status-bar touch clearance. */
  .android-viewport {
    padding-top: max(32px, env(safe-area-inset-top));
  }

  .app-shell {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--bg-shell);
    overflow: hidden;
  }

  .content {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    padding: 0.75rem;
    max-width: 960px;
    margin: 0 auto;
    width: 100%;
    box-sizing: border-box;
  }

  .error-banner-panel {
    margin-bottom: 0.5rem;
    padding: 0.5rem 0.6rem;
    border-color: var(--state-danger-border);
    background: var(--state-danger-bg);
  }

  .connection-details {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem 1rem;
    padding: 0.5rem 0.75rem;
    border-bottom: 0;
    background: var(--bg-surface-muted);
    color: var(--text-secondary);
    font-size: 0.78rem;
  }

  .connection-details-main,
  .connection-details-expert {
    display: flex;
    flex: 1 1 18rem;
    flex-wrap: wrap;
    gap: 0.2rem 0.85rem;
  }

  .connection-details-expert {
    color: var(--text-muted);
    align-items: center;
  }

  .connection-pause-control {
    min-height: 30px;
    padding: 0.2rem 0.5rem;
    font-size: 0.76rem;
  }

  .error {
    margin: 0;
    color: var(--state-danger-text);
    font-size: 0.84rem;
  }

  .bottom-tabs {
    position: relative;
    flex-shrink: 0;
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    background: var(--bg-nav);
    backdrop-filter: blur(12px);
    border-top: 0;
    padding: 0.45rem 0.45rem calc(0.45rem + env(safe-area-inset-bottom));
    gap: 0.35rem;
    z-index: 1000;
    pointer-events: auto;
  }

  .tab-button {
    border: 0;
    color: var(--text-muted);
    background: transparent;
    border-radius: var(--radius-sm);
    font-weight: 700;
    gap: 0.4rem;
    font-size: 0.8rem;
    min-height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: auto;
  }

  .tab-button.active {
    position: relative;
    background: var(--color-secondary-soft);
    color: var(--text-strong);
  }

  .tab-button.active::after {
    content: "";
    position: absolute;
    right: calc(50% - 0.65rem);
    bottom: 0.2rem;
    left: calc(50% - 0.65rem);
    height: 2px;
    border-radius: 2px;
    background: var(--color-secondary);
  }

  .new-folder-action { margin: 0 0 0.5rem; color: var(--color-primary); }

  .tab-label { white-space: nowrap; }

  @media (max-width: 640px) {
    .content {
      padding: 0.5rem;
    }
    .tab-button {
      flex-direction: column;
      gap: 0.2rem;
      padding: 0.35rem 0.2rem 0.55rem;
      font-size: 0.68rem;
    }
  }
</style>

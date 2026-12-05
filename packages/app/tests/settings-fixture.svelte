<script lang="ts">
  import "../src/lib/styles/tokens.css";
  import "../src/lib/styles/base.css";
  import { defaultFolderSettings, defaultProfileSettings } from "../../core/src/sync/profileSettings.ts";
  import { createInitialState } from "../src/app/state.ts";
  import GeneralSettingsPage from "../src/GeneralSettingsPage.svelte";
  import PersonalSpaceOnboarding from "../src/components/PersonalSpaceOnboarding.svelte";
  import DeviceNameOnboarding from "../src/components/DeviceNameOnboarding.svelte";
  import FolderSettingsPage from "../src/FolderSettingsPage.svelte";
  import NewFolderPage from "../src/NewFolderPage.svelte";
  import DeviceTab from "../src/components/DeviceTab.svelte";
  import AppHeader from "../src/components/AppHeader.svelte";
  import SettingsPage from "../src/components/SettingsPage.svelte";
  import DeviceSettingsPanels from "../src/components/DeviceSettingsPanels.svelte";
  import type { SettingsSection } from "../src/app/settingsSections.ts";
  import FileSystemListItem from "../src/components/FileSystemListItem.svelte";
  import FoldersTab from "../src/components/FoldersTab.svelte";
  import { syncOverview } from "../src/lib/folderSyncStatus.ts";
  import type { FavoriteSyncSummary } from "../../core/src/sync/documentFavoriteState.ts";

  let app = $state(createInitialState(null));
  let headerSummaries = $state<Record<string, FavoriteSyncSummary>>({});
  const headerOverview = $derived(syncOverview(headerSummaries, null));
  let page = $state("main"), phase = $state("unlocked");
  let section = $state<SettingsSection>("personal-space"), fromOverview = $state(false);
  let directoryPath = $state("");
  function openSettings(next: SettingsSection = "personal-space") { section = next; fromOverview = next === "overview"; page = "general"; }
  function openDirectoryFixture(path: string) {
    directoryPath = path;
    app.session.isConnected = true;
    app.session.currentFolderId = "photos";
    app.session.currentPath = path;
    app.session.directory = { ...app.session.directory, folderId: "photos", path,
      status: "ready", entries: [], error: null };
    page = "directory";
  }
  function settingsBack() { if (section !== "overview" && fromOverview) section = "overview"; else page = "main"; }
  let personalSpaceEnabled = $state(false);
  let managedStorage = $state(true), selectedFolderId = $state("photos");
  let folderRegistered = $state(true);
  let password = $state("synthetic-folder-password");
  let folderLocked = $state(true);
  let folderLocalDirectory = $state(false);
  let diagnosticsCopied = $state(false);
  let generationLoggerBroken = $state(false);
  let biometricStatusChecks = $state(0);
  let conversionRefusal = $state(false);
  let peerConnected = $state(true);
  let allFilesAccess = $state(false);
  let caseWarning = $state(false);
  let calls = $state<Record<string, unknown>[]>([]);
  const directDirectoryTree: Record<string, string[]> = {
    "/storage/emulated/0": ["Download", "Documents", "DCIM"],
    "/storage/emulated/0/Download": ["Syncpeer"],
    "/storage/emulated/0/Download/Syncpeer": [],
    "/storage/emulated/0/Documents": [],
    "/storage/emulated/0/DCIM": ["Camera"],
    "/storage/emulated/0/DCIM/Camera": [],
  };
  function listDirectories(path?: string) {
    const current = path?.trim() || "/storage/emulated/0";
    record({ operation: "listDirectories", path: current });
    const names = directDirectoryTree[current];
    if (!names) throw new Error("Selected folder is unavailable.");
    return {
      path: current,
      parent: current === "/storage/emulated/0" ? null : current.slice(0, current.lastIndexOf("/")),
      directories: [...names].sort((left, right) => left.localeCompare(right))
        .map(name => ({ name, path: `${current}/${name}` })),
    };
  }
  let profile = $state({ ...defaultProfileSettings(), folders: {
    photos: { ...defaultFolderSettings(), ignorePatterns: ["photos-only"] },
    documents: { ...defaultFolderSettings(), ignorePatterns: ["documents-only"] },
  } });
  let minimumCopies = $state(2);
  const devices = [{ id: "synthetic-device", syncthingId: "synthetic-owned-peer", state: "active" }];
  const record = (request: Record<string, unknown>) => { calls = [...calls, request]; };
  async function command<T>(request: Record<string, unknown>): Promise<T> {
    record(request);
    switch (request.operation) {
      case "status": return { vault: { phase, personalSpaceEnabled }, folders: folderRegistered ? [
        { id: "photos", label: "Photos", downloads: true,
          ...(caseWarning ? { caseSensitivity: "insensitive", caseSensitivityAssumed: true, phase: "error",
            caseCollision: [{ left: "Photos/a.txt", right: "photos/a.txt" }],
            error: "Incoming update contains case-insensitive paths: Photos/a.txt / photos/a.txt." } : {}) },
        { id: "documents", label: "Documents", downloads: true },
      ] : [], pendingLocalReleases: [] } as T;
      case "profileSettings": return profile as T;
      case "ownedDevices": return { localDeviceId: "synthetic-device", devices } as T;
      case "sharedPersonalSpaceSettings": return { settings: { folders: {
        photos: { minimumCopies, retentionRevision: 1, holders: [], devices: {} },
        documents: { minimumCopies: 3, retentionRevision: 1, holders: [], devices: {} },
      } }, conflicts: [{ path: ["folders", "photos", "credential"], heads: [], changes: [
        { id: "synthetic-credential-conflict", deviceId: "synthetic-device", value: {
          label: "Photos", password: "synthetic-never-rendered-credential" }, },
      ] }, { path: ["folders", "documents", "retention"], heads: [], changes: [
        { id: "synthetic-conflict", deviceId: "synthetic-device", value: "documents-only-conflict" },
      ] }] } as T;
      case "localReleaseHistory": return [] as T;
      case "folderConversionPreview": return { planHash: "synthetic-conversion-plan",
        counts: { localEntries: 4, remoteEntries: 3, identicalFiles: 1, identicalDirectories: 0,
          conflicts: 1, localOnlyFiles: 1, localOnlyDirectories: 0, uploads: 1,
          remoteOnlyFiles: 1, remoteOnlyDirectories: 0, downloads: 1, resurrects: 0,
          conflictCopies: 1, preparedConflictCopies: 0, unavailableRemote: 0,
          directoriesToCreate: 0, requiredBytes: 17 },
        refusals: conversionRefusal ? ["Synthetic conversion refusal"] : [],
        // The runtime falls back to the last saved list; this fixture has none.
        peerComparison: request.peerListing ? { sourceDeviceId: "synthetic-owned-peer",
          loadedAtMs: (request.peerListing as { loadedAtMs: number }).loadedAtMs, peerFiles: 4,
          identicalFiles: 3, differentFiles: 1, peerOnlyFiles: 0, localOnlyFiles: 2, uncomparableFiles: 0 } : null } as T;
      case "startFolderConversion": break;
      case "folderMigrationStatus": return null as T;
      case "saveProfileSettings": profile = request.settings as typeof profile; break;
      case "savePersonalSpaceSetting": minimumCopies = (request.value as { minimumCopies: number }).minimumCopies; break;
      case "upgradeToPersonalSpace": phase = "unlocked"; personalSpaceEnabled = true; break;
      case "unlock": phase = "unlocked"; break;
    }
    return undefined as T;
  }
</script>

<button data-testid="lock-fixture" onclick={() => { phase = "locked"; }}>Lock fixture</button>
<button data-testid="uninitialized-fixture" onclick={() => { phase = "uninitialized"; personalSpaceEnabled = false; }}>Reset fixture</button>
<button data-testid="personal-space-enabled-fixture" onclick={() => { personalSpaceEnabled = true; }}>Enable Personal Space fixture</button>
<button data-testid="browser-fixture" onclick={() => { managedStorage = false; }}>Browser fixture</button>
<button data-testid="unregistered-folder-fixture" onclick={() => {
  phase = "unlocked"; managedStorage = true; folderRegistered = false;
  selectedFolderId = "photos"; folderLocked = true; page = "folder";
}}>Unregistered folder fixture</button>
<button data-testid="registered-folder-fixture" onclick={() => {
  folderRegistered = true; page = "main";
}}>Registered folder fixture</button>
<button data-testid="folder-list-fixture" onclick={() => {
  app.session.isConnected = true; app.session.currentFolderId = ""; page = "folders";
  app.sync.folderSummaries = { photos: { phase: "checking", pending: 3, problems: 0, checkedAtMs: 1 } };
}}>Folder list fixture</button>
<button data-testid="busy-header-fixture" onclick={() => {
  headerSummaries = { photos: { phase: "syncing", pending: 3, problems: 0, checkedAtMs: 1 } };
}}>Busy header fixture</button>
<button data-testid="idle-header-fixture" onclick={() => { headerSummaries = {}; }}>Idle header fixture</button>
<button data-testid="onboarding-fixture" onclick={() => { page = "onboarding"; }}>Onboarding fixture</button>
<button data-testid="break-generation-logger-fixture" onclick={() => { generationLoggerBroken = true; }}>Break diagnostic logger</button>
<button data-testid="reset-local-name-fixture" onclick={() => {
  app.connection.deviceName = ""; app.ui.deviceNameConfirmed = false;
}}>Reset device name fixture</button>
<button data-testid="conversion-refusal-fixture" onclick={() => { conversionRefusal = true; }}>Refuse conversion fixture</button>
<button data-testid="peer-offline-fixture" onclick={() => { peerConnected = false; }}>Peer offline fixture</button>
<button data-testid="case-warning-fixture" onclick={() => { caseWarning = true; }}>Case collision warning fixture</button>
<output data-testid={diagnosticsCopied ? "synthetic-diagnostics-copied" : "synthetic-diagnostics-idle"} hidden></output>
<output data-testid="calls" hidden>{JSON.stringify(calls)}</output>
<output data-testid="synthetic-biometric-status-checks" hidden>{biometricStatusChecks}</output>
{#if page === "main" && !app.ui.deviceNameConfirmed}
  <DeviceNameOnboarding suggestedName="synthetic-device"
    onSave={name => { app.connection.deviceName = name; app.ui.deviceNameConfirmed = true; }} />
{:else if page === "main"}
  <AppHeader phase="idle" connected={false} paused={false} expanded={false}
    transferSummary={headerOverview?.text ?? ""} transferPercent={headerOverview?.percent ?? null}
    onToggleDetails={() => {}} onOpenSettings={() => openSettings("overview")} onOpenTransfer={() => {}} />
  <DeviceTab {app} advertisedDevices={[]} advertisedFolders={[]}
    isSavedDeviceAwaitingRemoteApproval={() => false} isLanDiscoveredDevice={() => false}
    onUseSavedDevice={() => {}} onConnectDirectTcp={async () => {}} onDiscoverDevices={async () => {}}
    onCopyCurrentDeviceId={() => {}} onEditLocalDeviceName={() => {}} onAddSavedDevice={() => {}} onApproveAdvertisedDevice={() => {}}
    onApproveFolderSync={() => {}} onRevokeFolderSync={() => {}}
    onEditSavedDeviceName={() => {}} onSetSavedDeviceIntroducer={() => {}} onRemoveSavedDevice={() => {}}
    onOpenSettingsSection={openSettings} />
  <button data-testid="new-folder" onclick={() => { page = "new"; }}>New shared folder</button>
  <button data-testid="directory-fixture" onclick={() => openDirectoryFixture("trip/2024")}>Directory fixture</button>
  <button data-testid="directory-root-fixture" onclick={() => openDirectoryFixture("")}>Directory root fixture</button>
  <button data-testid="lock-folder-fixture" onclick={() => { folderLocked = true; }}>Lock folder fixture</button>
  <button data-testid="local-directory-fixture" onclick={() => { folderLocalDirectory = true; }}>Local directory fixture</button>
  <ul><FileSystemListItem item={{ kind: "root-folder", folderId: "photos", name: "Photos", readOnly: false,
    encrypted: true, lockLabel: folderLocked ? "locked" : "unlocked", passwordError: "", locked: folderLocked,
    wholeFolderSync: folderLocalDirectory, hasCachedRoot: false, localDirectory: folderLocalDirectory,
    syncStatus: { label: "Up to date", tone: "success" }, statsText: "synthetic folder" }} isOpeningCachedFile={false}
    isRemovingCachedFile={false} isClearingCache={false}
    onOpenFolderRoot={id => { selectedFolderId = id; page = "folder"; }}
    onOpenFolderSettings={id => { selectedFolderId = id; page = "folder"; }} /></ul>
  <!-- Opening the row stands in for entering the folder and using its toolbar settings action. -->
{:else if page === "general"}
  <SettingsPage {section} onBack={settingsBack} onSelect={next => { section = next; }}>
    {#if section === "personal-space" || section === "synchronization" || section === "storage" || section === "security"}
      {#key section}
      <GeneralSettingsPage {command} {section} embedded backgroundControls onBack={settingsBack} onUnlock={async () => {}}
        onOpenFolderSettings={id => { selectedFolderId = id; page = "folder"; }}
        onUnlockBiometric={async () => {}} onRotateMasterPassword={async value => { record({ operation: "changeMasterPassword", value }); }}
        onSettingsSaved={() => {}} onTrustedDevicesChanged={async () => {}} getDefaultDeviceId={async () => "synthetic-device"}
        onStartPairing={async () => { throw new Error("Pairing is outside this synthetic fixture."); }}
        onJoinPairing={async () => { throw new Error("Pairing is outside this synthetic fixture."); }} onPairedDevice={() => {}} />
      {/key}
    {/if}
    <DeviceSettingsPanels {app} {section}
      onResetDiscoveryServer={() => {}} onClearAllCache={() => {}} onClearOfflineFolderState={() => {}}
      onOpenDiagnosticsPage={() => {}} onCopyCurrentDeviceId={() => {}} onCopySessionLogs={() => {}}
      onEditLocalDeviceName={() => {}} onRegenerateDeviceId={() => {}} onCopyIdentityBackupSecret={() => {}}
      onRestoreIdentityRecovery={() => {}} onUseSavedDevice={() => {}} onConnectionSettingsChanged={() => {}} />
  </SettingsPage>
{:else if page === "folder"}
  <FolderSettingsPage folderId={selectedFolderId} folderLabel={selectedFolderId === "photos" ? "Photos" : "Documents"}
    encrypted={true} locked={folderLocked} {managedStorage}
    passwordDraft={password} passwordSaved={password} passwordError="" actionError="" peerId="synthetic-owned-peer"
    {command} onBack={() => { page = "main"; }} onOpenGeneralSettings={() => openSettings()}
    onUpdatePassword={(_id, value) => { password = value; }}
    onSavePassword={async id => { record({ operation: "saveFolderPassword", folderId: id, password }); folderLocked = false; }}
    onClearPassword={async id => { password = ""; folderLocked = true; record({ operation: "clearFolderPassword", folderId: id }); }}
    onImport={async () => {}} onMigrate={async (id, target) => { record({ operation: "migrate", folderId: id, target }); }}
    nativeFolderMode="picker" chooseNativeFolder={async () => "synthetic-native-root"}
    listPeerFiles={async () => peerConnected ? { sourceDeviceId: "synthetic-owned-peer", loadedAtMs: 1700000000000,
      files: [{ path: "a.jpg", size: 5, blockSize: 131072, fingerprint: "blocks:synthetic" }] } : null}
    directFolderAccess={{
      has: async () => { record({ operation: "hasAllFilesAccess" }); return allFilesAccess; },
      request: async () => { record({ operation: "requestAllFilesAccess" }); allFilesAccess = true; return true; },
      register: async path => {
        record({ operation: "registerDirectFolder", path });
        return "synthetic-direct-root";
      },
      list: listDirectories,
    }}
    forgetNativeFolder={async nativeRootId => {
      document.body.dataset.forgotRoot = nativeRootId;
      record({ operation: "forgetNativeFolder", nativeRootId });
    }}
    onMigrateBackend={async (id, target) => { record({ operation: "migrateBackend", folderId: id, target }); }}
    onRelease={async () => {}} onSettingsSaved={() => {}} />
{:else if page === "directory"}
  <FoldersTab {app}
    breadcrumbs={[
      { key: "photos", label: "Photos", targetFolderId: "photos", targetPath: "" },
      ...(directoryPath ? [{ key: `photos:${directoryPath}`, label: directoryPath.split("/").at(-1)!,
        targetFolderId: "photos", targetPath: directoryPath }] : []),
    ]}
    rootFolders={[]} localCopyFolders={[]} entries={[]}
    directoryPage={0} directoryTotalPages={1} directoryPageSize={100}
    directoryViewMode="list" directorySortMode="name" directoryNameFilter=""
    formatBytes={value => `${value} B`} formatModified={() => "synthetic"}
    onGoToRootView={() => {}} onGoToBreadcrumb={() => {}} onOpenFolderRoot={() => {}}
    onOpenDirectory={() => {}} onSetDirectoryPage={() => {}} onSetDirectoryPageSize={() => {}}
    onSetDirectorySortMode={() => {}} onSetDirectoryNameFilter={() => {}} onSetDirectoryViewMode={() => {}}
    onOpenCachedDirectory={() => {}} onOpenCachedFile={() => {}} onOpenCachedFileDirectory={() => {}}
    onOpenOrDownloadFile={() => {}} onOpenVersions={() => {}} onDownloadFile={() => {}}
    onCancelDownload={() => {}} onCancelTransfers={() => {}} onToggleFavorite={() => {}} onToggleFolderSync={() => {}}
    isFolderLocked={() => false} folderLockLabel={() => "unlocked"} folderState={() => undefined}
    downloadButtonLabel={() => "Download"} onHandleUploadClick={() => {}} onHandleUploadSelected={() => {}}
    onOpenFolderSettings={id => {
      record({ operation: "openFolderSettings", folderId: id, path: app.session.currentPath });
      selectedFolderId = id;
      page = "folder";
    }} />
{:else if page === "folders"}
  <FoldersTab {app} breadcrumbs={[]}
    rootFolders={[{ id: "photos", name: "Photos", readOnly: false }, { id: "music", name: "Music", readOnly: true }]}
    localCopyFolders={[]} entries={[]}
    directoryPage={0} directoryTotalPages={1} directoryPageSize={100}
    directoryViewMode={app.ui.directoryViewMode} directorySortMode="name" directoryNameFilter=""
    formatBytes={value => `${value} B`} formatModified={() => "synthetic"}
    onGoToRootView={() => {}} onGoToBreadcrumb={() => {}} onOpenFolderRoot={() => {}}
    onOpenDirectory={() => {}} onSetDirectoryPage={() => {}} onSetDirectoryPageSize={() => {}}
    onSetDirectorySortMode={() => {}} onSetDirectoryNameFilter={() => {}}
    onSetDirectoryViewMode={mode => { app.ui.directoryViewMode = mode; }}
    onOpenCachedDirectory={() => {}} onOpenCachedFile={() => {}} onOpenCachedFileDirectory={() => {}}
    onOpenOrDownloadFile={() => {}} onOpenVersions={() => {}} onDownloadFile={() => {}}
    onCancelDownload={() => {}} onCancelTransfers={() => {}} onToggleFavorite={() => {}}
    onToggleFolderSync={id => {
      record({ operation: "toggleFolderSync", folderId: id });
      const next = new Set(app.favorites.wholeFolderSyncIds);
      if (next.has(id)) next.delete(id); else next.add(id);
      app.favorites.wholeFolderSyncIds = next;
    }}
    isFolderLocked={() => false} folderLockLabel={() => "unlocked"} folderState={() => undefined}
    downloadButtonLabel={() => "Download"} onHandleUploadClick={() => {}} onHandleUploadSelected={() => {}}
    onOpenFolderSettings={() => {}} />
{:else if page === "onboarding"}
  <PersonalSpaceOnboarding mode="create" enableInputDiagnostics suggestedName="synthetic-device" initialDeviceName=""
    {command} getDefaultDeviceId={async () => "synthetic-device"}
    biometric={{status: async () => {
      // Synchronous access plus mutation would self-trigger a tracking $effect.
      biometricStatusChecks += 1;
      return { available: false, enabled: false };
    }, authenticate: async () => false}}
    onDeviceNameSaved={name => { app.connection.deviceName = name; app.ui.deviceNameConfirmed = true; record({ operation: "saveDeviceName", name }); }}
    onReady={async () => { page = "first-peer-folder"; }}
    onSkip={() => { page = "main"; }}
    onCopyDiagnostics={async () => { diagnosticsCopied = true; }}
    onGenerationEvent={(stage, reason) => { if (generationLoggerBroken) throw new Error("Synthetic diagnostic logger failure."); record({ operation: "generationEvent", stage, reason }); }}
    onOpenSettings={() => openSettings()} />
{:else if page === "first-peer-folder"}
  <section data-testid="synthetic-first-peer-folder">
    <h2>Peer folders (synthetic)</h2>
    <p>Sample documents shared by another device</p>
  </section>
{:else}
  <NewFolderPage {command} onBack={() => { page = "main"; }} onOpenGeneralSettings={() => openSettings()}
    onCreate={async label => { record({ operation: "createFolder", label }); }} />
{/if}

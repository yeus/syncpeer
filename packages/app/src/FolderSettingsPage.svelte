<script lang="ts">
  import { onMount } from "svelte";
  import { defaultFolderSettings, type PersonalSpaceSettings, type SyncpeerProfileSettings } from "@syncpeer/core/browser";
  import type { ConversionCounts, createDocumentFilesystem, PeerComparison, PeerListing } from "@syncpeer/core/filesystem";
  import { safeNativeFailureText } from "./app/storageErrors.ts";
  import { formatSyncthingDeviceId } from "./app/devicePolicies.ts";
  import PasswordInput from "./components/PasswordInput.svelte";
  import DirectoryPathPicker from "./components/DirectoryPathPicker.svelte";
  import type { DirectoryListing } from "./lib/directPath.ts";
  let { folderId, folderLabel, encrypted, locked = true, passwordDraft, passwordSaved, passwordError, actionError,
    managedStorage, onBack, onOpenGeneralSettings, onUpdatePassword, onSavePassword, onClearPassword,
    onImport, peerId, onMigrate, onRelease, onSettingsSaved, command,
    nativeFolderMode, chooseNativeFolder, forgetNativeFolder, onMigrateBackend,
    directFolderAccess, listPeerFiles }: {
    folderId: string;
    folderLabel: string;
    locked?: boolean;
    encrypted: boolean;
    passwordDraft: string;
    passwordSaved: string;
    passwordError: string;
    actionError: string;
    managedStorage: boolean;
    onBack: () => void;
    onOpenGeneralSettings: () => void;
    onUpdatePassword: (folderId: string, password: string) => void;
    onSavePassword: (folderId: string) => Promise<void>;
    onClearPassword: (folderId: string) => Promise<void>;
    onImport: (peerId: string, folderId: string, password: string) => Promise<void>;
    peerId: string;
    onMigrate: (folderId: string, target: "encrypted" | "plaintext") => Promise<void>;
    nativeFolderMode?: "picker" | "path";
    chooseNativeFolder?: (path?: string) => Promise<string>;
    forgetNativeFolder?: (nativeRootId: string) => Promise<void>;
    directFolderAccess?: {
      has: () => Promise<boolean>;
      request: () => Promise<boolean>;
      register: (path: string) => Promise<string>;
      list: (path?: string) => Promise<DirectoryListing>;
    };
    /** The connected peer's file list for this folder, or null without a connection. */
    listPeerFiles?: (folderId: string) => Promise<PeerListing | null>;
    onMigrateBackend: (folderId: string, target:
      { storageBackend: "virtual" } | { storageBackend: "native"; nativeRootId: string }) => Promise<void>;
    onRelease: (folderId: string, mode: "safe" | "dangerous", confirmedText: string) => Promise<void>;
    onSettingsSaved: (settings: SyncpeerProfileSettings) => void;
    command: <T>(request: Record<string, unknown>) => Promise<T>;
  } = $props();
  let status = $state<Awaited<ReturnType<ReturnType<typeof createDocumentFilesystem>["status"]>> | null>(null);
  let error = $state(""), busy = $state(false), migrating = $state("");
  let refreshing = $state(0);
  let settings = $state<SyncpeerProfileSettings | null>(null);
  let sharedSettings = $state<PersonalSpaceSettings | null>(null);
  let sharedConflicts = $state<Array<{ path: string[]; heads: string[];
    changes: Array<{ id: string; deviceId: string; value?: unknown; deleted?: true }> }>>([]);
  let trustedDevices = $state<Array<{ id: string; syncthingId: string; state: "active" | "revoked" }>>([]);
  let localTrustedDeviceId = $state<string | null>(null);
  let newHolderId = $state("");
  let newHolderKind = $state<"syncpeer" | "syncthing">("syncpeer");
  let unsafeReleaseText = $state("");
  let releaseHistory = $state<Array<{ kind: "safe"; proposal: { folderId: string } } |
    { kind: "dangerous"; exception: { folderId: string; guaranteeBroken: true } }>>([]);
  let patternDraft = $state("");
  let nativeDirectory = $state("");
  let bulkLoss = $state<{ missing: number; known: number; blocked: boolean } | null>(null);
  let migration = $state<{ phase: string; from: { storageBackend: string };
    to: { storageBackend: string; nativeRootId?: string } } | null>(null);
  let migrationNotice = $state("");
  let conversion = $state<{ nativeRootId: string; planHash: string; counts: ConversionCounts;
    refusals: string[]; peerComparison: PeerComparison | null } | null>(null);
  let importPassword = $state(""), importApproved = $state(false);
  let directMode = $state(false), directPath = $state(""), allFilesAccess = $state<boolean | null>(null);
  let directoryPickerOpen = $state(false);
  let folder = $derived(status?.folders.find(value => value.id === folderId));
  let showPassword = $state(false);

  async function changePassword(mode: "save" | "forget") {
    busy = true; error = "";
    if (mode === "save") {
      // The action sets per-folder 'unlocking' synchronously before its first await.
      // Return to the folder overview immediately; completion is reported there.
      const operation = onSavePassword(folderId);
      onBack();
      void operation.catch(() => undefined);
      return;
    }
    try {
      await onClearPassword(folderId);
      if (managedStorage) await refresh();
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    } finally { busy = false; }
  }

  async function refresh() {
    refreshing += 1;
    try {
      status = await command<NonNullable<typeof status>>({ operation: "status" });
      if (status.vault.phase !== "unlocked") { settings = null; sharedSettings = null; sharedConflicts = []; return; }
      // Load the local selection first; release history and trust data are
      // independent extras and must not keep the sync controls hidden.
      settings = await command<SyncpeerProfileSettings>({ operation: "profileSettings" });
      patternDraft = settings.folders[folderId]?.ignorePatterns.join("\n") ?? "";
      releaseHistory = await command<typeof releaseHistory>({ operation: "localReleaseHistory" });
      const membership = await command<{ localDeviceId: string | null; devices: typeof trustedDevices }>
        ({ operation: "ownedDevices" });
      trustedDevices = membership.devices;
      localTrustedDeviceId = membership.localDeviceId;
      if (membership.devices.length) {
        const shared = await command<{ settings: PersonalSpaceSettings | null; conflicts: typeof sharedConflicts }>
          ({ operation: "sharedPersonalSpaceSettings" });
        sharedSettings = shared.settings;
        sharedConflicts = shared.conflicts.filter(conflict =>
          conflict.path[0] === "folders" && conflict.path[1] === folderId);
      } else { sharedSettings = null; sharedConflicts = []; }
    } finally {
      refreshing -= 1;
    }
  }

  async function importFolder() {
    if (!importApproved || !peerId || !folderId) return;
    busy = true; error = "";
    try { await onImport(peerId, folderId, importPassword); importPassword = ""; importApproved = false; await refresh(); }
    catch { error = "Folder import failed. Check the connected peer, folder identity and password. Existing data was retained."; }
    finally { busy = false; }
  }

  async function saveSettings(next: SyncpeerProfileSettings) {
    busy = true; error = "";
    try {
      await command({ operation: "saveProfileSettings", settings: next });
      settings = next;
      onSettingsSaved(next);
    } catch { error = "Settings could not be saved."; }
    finally { busy = false; }
  }

  async function saveSharedSetting(path: string[], value: unknown) {
    busy = true; error = "";
    try {
      await command({ operation: "savePersonalSpaceSetting", path, value });
      await refresh();
    } catch (failure) { error = failure instanceof Error ? failure.message : "Shared settings could not be saved."; }
    finally { busy = false; }
  }

  async function chooseConflict(path: string[], selectedHead: string) {
    busy = true; error = "";
    try {
      await command({ operation: "resolvePersonalSpaceConflict", path, selectedHead });
      await refresh();
    } catch (failure) { error = failure instanceof Error ? failure.message : "Shared-settings conflict could not be resolved."; }
    finally { busy = false; }
  }

  function saveRetention(folderId: string, minimumCopies: number,
    holders: Array<{ id: string; kind: "syncpeer" | "syncthing" }>) {
    const revision = sharedSettings?.folders[folderId]?.retentionRevision ?? 1;
    void saveSharedSetting(["folders", folderId, "retention"],
      { minimumCopies, retentionRevision: revision + 1, holders });
  }

  async function migrate(folderId: string, target: "encrypted" | "plaintext") {
    migrating = folderId; error = "";
    try { await onMigrate(folderId, target); await refresh(); }
    catch (failure) {
      const reason = safeNativeFailureText(failure);
      error = `Folder migration was not completed.${reason ? ` Reason: ${reason}.` : ""} Existing data was retained; check the password and available storage, then retry.`;
    }
    finally { migrating = ""; }
  }

  async function refreshMigration(folderId: string) {
    try { migration = await command<typeof migration>({ operation: "folderMigrationStatus", id: folderId }); }
    catch { migration = null; }
  }

  async function cancelInterruptedMigration(folderId: string) {
    busy = true; error = "";
    try {
      await command({ operation: "cancelFolderConversion", id: folderId });
      if (migration?.to.storageBackend === "native" && migration.to.nativeRootId) {
        await forgetNativeFolder?.(migration.to.nativeRootId).catch(() => undefined);
      }
      migrationNotice = "Interrupted conversion cancelled; the original storage is still authoritative.";
      await refreshMigration(folderId);
      await refresh();
    } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
    finally { busy = false; }
  }

  async function finishMigration(folderId: string) {
    if (!migration) return;
    const previous = migration.from.storageBackend === "native" ? "the previous directory" : "the previous encrypted copy";
    if (!window.confirm(`Finish this storage switch? ${migration.from.storageBackend === "native"
      ? "Your files stay in the previous directory; remove it yourself." : "Syncpeer removes its previous encrypted copy; archived versions are kept."}`)) return;
    busy = true; error = "";
    try {
      const outcome = await command<{ kind: string; message: string }>(
        { operation: "finalizeFolderMigration", id: folderId, confirm: true });
      migrationNotice = outcome.message || `Finished ${previous}.`;
      await refreshMigration(folderId);
      await refresh();
    } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
    finally { busy = false; }
  }

  async function checkAllFilesAccess() {
    if (!directFolderAccess) return;
    try { allFilesAccess = await directFolderAccess.has(); }
    catch { allFilesAccess = false; }
  }

  async function grantAllFilesAccess() {
    if (!directFolderAccess) return;
    try {
      // The request resolves after the user leaves the settings screen.
      allFilesAccess = await directFolderAccess.request();
    } catch (failure) {
      error = failure instanceof Error ? failure.message : "All-files access was not granted.";
    }
  }

  async function conversionPreview(folderId: string, nativeRootId: string) {
    // A live peer list is sent when connected; otherwise the runtime uses the last saved one.
    const peerListing = await listPeerFiles?.(folderId).catch(() => null) ?? null;
    return command<{ planHash: string; counts: ConversionCounts; refusals: string[];
      peerComparison: PeerComparison | null }>({ operation: "folderConversionPreview", id: folderId, nativeRootId,
      ...(peerListing ? { peerListing } : {}) });
  }

  async function previewConversion(folderId: string, directDirectory?: string) {
    busy = true; error = "";
    // A superseded preview keeps no mapping: a leftover root would make the same
    // directory unusable for a retry because the overlap check refuses it.
    const previousRoot = conversion?.nativeRootId;
    conversion = null;
    if (previousRoot) await forgetNativeFolder?.(previousRoot).catch(() => undefined);
    let nativeRootId: string | undefined;
    try {
      nativeRootId = directDirectory
        ? await directFolderAccess?.register(directDirectory)
        : await chooseNativeFolder?.();
      if (!nativeRootId) throw new Error("No directory was selected.");
      conversion = { nativeRootId, ...await conversionPreview(folderId, nativeRootId) };
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      if (nativeRootId) await forgetNativeFolder?.(nativeRootId).catch(() => undefined);
    } finally { busy = false; }
  }

  async function refreshConversion(folderId: string) {
    if (!conversion) return;
    busy = true; error = "";
    try {
      conversion = { ...conversion, ...await conversionPreview(folderId, conversion.nativeRootId) };
    } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
    finally { busy = false; }
  }

  async function startConversion(folderId: string) {
    if (!conversion || conversion.refusals.length) return;
    busy = true; error = "";
    try {
      await command({ operation: "startFolderConversion", id: folderId, nativeRootId: conversion.nativeRootId,
        planHash: conversion.planHash, confirm: true });
      conversion = null;
      await refresh();
      await refreshMigration(folderId);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      await refresh().catch(() => undefined);
      if (folder?.storageBackend === "native") conversion = null;
    } finally { busy = false; }
  }

  async function cancelConversion() {
    const nativeRootId = conversion?.nativeRootId;
    conversion = null;
    if (nativeRootId) await forgetNativeFolder?.(nativeRootId).catch(() => undefined);
  }

  async function moveStorage(folderId: string, target: "virtual" | "native") {
    if (!window.confirm(target === "native"
      ? "Copy this folder's files into a local directory and switch to it? The current storage is kept until you clean it up."
      : "Copy this folder's files into encrypted storage and switch to it? The current directory is kept until you clean it up.")) return;
    busy = true; error = "";
    try {
      if (target === "virtual") {
        await onMigrateBackend(folderId, { storageBackend: "virtual" });
      } else {
        const path = nativeDirectory.trim();
        if (nativeFolderMode === "path" && !path) throw new Error("Choose a directory for this folder.");
        const nativeRootId = await chooseNativeFolder?.(nativeFolderMode === "path" ? path : undefined);
        if (!nativeRootId) throw new Error("No directory was selected.");
        await onMigrateBackend(folderId, { storageBackend: "native", nativeRootId });
        nativeDirectory = "";
      }
      await refresh();
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    } finally { busy = false; }
  }

  async function checkMissingFiles(folderId: string) {
    busy = true; error = "";
    try { bulkLoss = await command<{ missing: number; known: number; blocked: boolean }>(
      { operation: "nativeBulkLossPreview", id: folderId }); }
    catch (failure) { bulkLoss = null; error = failure instanceof Error ? failure.message : String(failure); }
    finally { busy = false; }
  }

  async function confirmMissingFiles(folderId: string) {
    if (!bulkLoss?.blocked) return;
    if (!window.confirm(`Record ${bulkLoss.missing} missing file(s) as deletions in this folder?`)) return;
    busy = true; error = "";
    try {
      await command({ operation: "confirmNativeBulkLoss", id: folderId });
      bulkLoss = await command<{ missing: number; known: number; blocked: boolean }>(
        { operation: "nativeBulkLossPreview", id: folderId });
      await refresh();
    } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
    finally { busy = false; }
  }

  async function releaseLocalCopy(folderId: string, mode: "safe" | "dangerous") {
    const confirmedText = unsafeReleaseText;
    if (mode === "dangerous" && confirmedText !== "RELEASE LOCAL COPY") return;
    if (!window.confirm(mode === "safe"
      ? "Release this device's local copy? Syncpeer will first verify enough complete online copies."
      : "This may permanently lose the folder if other copies are unavailable. Release only this device's local copy?")) return;
    busy = true; error = "";
    try { await onRelease(folderId, mode, confirmedText); unsafeReleaseText = ""; await refresh(); }
    catch (failure) {
      await refresh().catch(() => undefined);
      error = failure instanceof Error ? failure.message : String(failure);
    }
    finally { busy = false; }
  }

  const updateFolder = (folderId: string, update: (folder: ReturnType<typeof defaultFolderSettings>) => ReturnType<typeof defaultFolderSettings>) => {
    if (!settings) return;
    const current = settings.folders[folderId] ?? defaultFolderSettings();
    void saveSettings({ ...settings, folders: { ...settings.folders, [folderId]: update(current) } });
  };
  const savePatterns = (folderId: string) => updateFolder(folderId, folder => ({ ...folder,
    ignorePatterns: (patternDraft).split("\n").map(value => value.trim()).filter(Boolean) }));
  const folderOverride = (folderId: string) =>
    settings?.folders[folderId] ?? defaultFolderSettings();
  // "Inherit" removes the key entirely; an explicit false is a real override.
  const saveMeteredOverride = (folderId: string, value: string) =>
    updateFolder(folderId, folder => {
      const next = { ...folder };
      delete next.allowMetered;
      if (value !== "inherit") next.allowMetered = value === "allow";
      return next;
    });
  const saveChargingOverride = (folderId: string, value: string) =>
    updateFolder(folderId, folder => {
      const next = { ...folder };
      delete next.requireCharging;
      if (value !== "inherit") next.requireCharging = value === "require";
      return next;
    });
  const removeExclusion = (folderId: string, path: string, kind: "folder" | "file") =>
    updateFolder(folderId, folder => ({ ...folder, exclusions: folder.exclusions.filter(item =>
      item.path !== path || item.kind !== kind) }));

  onMount(() => {
    if (managedStorage) {
      void refresh().catch(() => { error = "Folder settings are unavailable."; });
      void refreshMigration(folderId);
    }
  });
</script>
<main class="panel settings-page" data-testid="folder-settings-page" data-folder-id={folderId}>
  <button onclick={onBack}>Back</button>
  <h1>Folder settings: {folderLabel || folderId}</h1>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if actionError}<p role="alert">{actionError}</p>{/if}
  {#if managedStorage && refreshing > 0 && !settings}
    <p role="status" data-testid="folder-settings-loading">Loading folder settings…</p>
  {/if}
  {#if folder?.caseCollision?.length}
    <p role="alert">Case-insensitive path collision: {folder.caseCollision.slice(0, 3)
      .map((collision: { left: string; right: string }) => `${collision.left} / ${collision.right}`).join("; ")}.
      Rename one of the paths and retry.</p>
  {:else if folder?.error}<p role="alert">{folder.error}</p>{/if}
  {#if folder?.caseSensitivityAssumed}
    <p role="status">Case sensitivity could not be verified for this folder; Syncpeer is using conservative
      case-insensitive checks. Rename any local paths that differ only by case.</p>
  {/if}
  {#if encrypted}
    <section>
      {#if !locked && !passwordError}
        <button class="ghost" data-testid="folder-password-toggle" aria-expanded={showPassword} onclick={() => { showPassword = !showPassword; }}>Folder password · unlocked {showPassword ? "▴" : "▾"}</button>
      {:else}
        <h2>Folder password</h2>
      {/if}
      {#if locked || passwordError || showPassword}
        {#if passwordError}<p role="alert">{passwordError}</p>{/if}
        <PasswordInput label="Folder password" hideLabel testId={`folder-password-${folderId}`}
          secretLabel="folder password" value={passwordDraft} autocomplete="off"
          onValueChange={value => onUpdatePassword(folderId, value)} />
        <div class="password-actions">
          <button class="primary" disabled={busy} data-testid={`unlock-folder-${folderId}`} onclick={() => void changePassword("save")}
            aria-label="Unlock folder">Save and unlock</button>
          <button onclick={() => void changePassword("forget")} disabled={busy || !passwordSaved}
            aria-label="Forget saved folder password">Forget password</button>
        </div>
      {/if}
    </section>
  {/if}
  {#if managedStorage && status && status.vault.phase !== "unlocked"}
    <p>Unlock protected local storage in general settings to manage this folder. Personal Space is optional.</p>
    <button onclick={onOpenGeneralSettings}>Open general settings</button>
  {:else if managedStorage && status?.vault.phase === "unlocked"}
    {#if sharedConflicts.length}
      <section>
        <h2>Shared settings need a choice</h2>
        <p>Devices changed the same setting independently. Choose one value to create an explicit merged update; no conflicting value is applied automatically.</p>
        {#each sharedConflicts as conflict (conflict.path.join("/"))}
          <p>{conflict.path.join(" / ")}</p>
          {#each conflict.changes as change (change.id)}
            <button disabled={busy} onclick={() => void chooseConflict(conflict.path, change.id)}>
              Use {change.deleted ? "deleted value" : conflict.path[2] === "credential" ? "folder credential" : JSON.stringify(change.value)} from {change.deviceId.slice(0, 8)}
            </button>
          {/each}
        {/each}
      </section>
    {/if}
    {#if !folder && peerId && encrypted}
      <section>
        <h2>Register or recover this encrypted peer folder</h2>
        <p>Registration keeps the root browsable. Afterwards choose whether this device syncs the whole folder or only favorites.</p>
        <form onsubmit={event => { event.preventDefault(); void importFolder(); }}>
          <PasswordInput label="Folder password (blank uses recovered credentials)"
            secretLabel="folder password" bind:value={importPassword} autocomplete="off" />
          <label><input type="checkbox" bind:checked={importApproved} /> I verified this peer and folder ID with the folder owner</label>
          <button class="primary" disabled={busy || !importApproved}>Approve and register folder</button>
        </form>
      </section>
    {/if}
  {#if folder}
    {@const lastRelease = releaseHistory.filter(value =>
      (value.kind === "safe" ? value.proposal.folderId : value.exception.folderId) === folder.id).at(-1)}
  <section>
      <h2>Local storage</h2>
      <p class="hint">Manage this device’s stored copy independently of the remote shared folder. Registration alone does not download every file.</p>
      {#if status?.pendingLocalReleases.includes(folder.id)}
        <p>Local-copy cleanup is unfinished. Syncpeer will retry after the next unlock; this folder cannot be reattached yet.</p>
      {:else if folder.browseOnly}<p>Browse-only: no complete local copy is stored or shared.</p>{/if}
      {#if folder.browseOnly && lastRelease?.kind === "dangerous"}
        <p>Copy guarantee broken: this device released its copy without verifying enough other complete online copies.</p>
      {/if}
      {#if status?.vault.phase === "unlocked"}
        {#if folder.downloads}
          <button disabled={busy || migrating === folder.id} onclick={() => void migrate(folder.id, "plaintext")}>Move to plaintext storage</button>
          <p>Release this device's copy but keep the folder registered for remote browsing and later re-download.</p>
          <button disabled={busy} onclick={() => void releaseLocalCopy(folder.id, "safe")}>Release after verifying online copies</button>
          <p>If enough complete copies cannot be verified online, releasing anyway can permanently lose data.</p>
          <label>Type RELEASE LOCAL COPY to accept that risk
            <input value={unsafeReleaseText}
              oninput={event => { unsafeReleaseText = event.currentTarget.value; }} />
          </label>
          <button disabled={busy || unsafeReleaseText !== "RELEASE LOCAL COPY"}
            onclick={() => void releaseLocalCopy(folder.id, "dangerous")}>Release anyway (unsafe)</button>
        {:else}
          <button disabled={busy || migrating === folder.id || status?.pendingLocalReleases.includes(folder.id)}
            onclick={() => void migrate(folder.id, "encrypted")}>Reattach encrypted local storage</button>
        {/if}
      {/if}
  </section>
  {/if}
      {#if settings}
        {@const folderSettings = settings.folders[folderId] ?? defaultFolderSettings()}
        {#if sharedSettings && localTrustedDeviceId}
          {@const retention = sharedSettings.folders[folderId]}
          <section>
            <h3>Whole-folder retention policy</h3>
            <label>Minimum complete copies
              <input type="number" min="1" value={retention?.minimumCopies ?? 2} disabled={busy}
                onchange={event => saveRetention(folderId, Number(event.currentTarget.value), retention?.holders ?? [])} />
            </label>
            <p>Named holders (policy only; a complete copy still needs current evidence):</p>
            <ul>{#each retention?.holders ?? [] as holder (holder.id)}
              <li>{holder.id} ({holder.kind})
                <button disabled={busy} onclick={() => saveRetention(folderId, retention?.minimumCopies ?? 2,
                  (retention?.holders ?? []).filter(item => item.id !== holder.id))}>Remove holder</button></li>
            {/each}</ul>
            <label>Holder type <select value={newHolderKind}
              onchange={event => {
                newHolderKind = event.currentTarget.value as "syncpeer" | "syncthing";
                newHolderId = "";
              }}>
              <option value="syncpeer">Syncpeer</option><option value="syncthing">Syncthing</option>
            </select></label>
            {#if newHolderKind === "syncpeer"}
              <label>Personal-space device
                <select value={newHolderId}
                  onchange={event => { newHolderId = event.currentTarget.value; }}>
                  <option value="">Select a trusted device</option>
                  {#each trustedDevices.filter(device => device.state === "active") as device (device.id)}
                    <option value={device.id}>{device.id === localTrustedDeviceId ? "This device" : formatSyncthingDeviceId(device.syncthingId)}</option>
                  {/each}
                </select>
              </label>
            {:else}
              <label>Syncthing device ID <input value={newHolderId}
                oninput={event => { newHolderId = event.currentTarget.value; }} /></label>
            {/if}
            <button disabled={busy || !newHolderId.trim()} onclick={() => {
              const id = newHolderId.trim();
              if (!id) return;
              saveRetention(folderId, retention?.minimumCopies ?? 2,
                [...retention?.holders ?? [], { id, kind: newHolderKind }]);
              newHolderId = "";
            }}>Add holder</button>
          </section>
        {/if}
        <fieldset data-testid="folder-sync-mode">
          <legend>Sync on this device</legend>
          {#if folder?.storageBackend === "native"}
            <p>A local directory always mirrors the whole folder in both directions. Use pause to stop syncing.</p>
          {:else}
            <label><input type="radio" name="folder-sync-mode" checked={folderSettings.sync === "whole-folder"}
              onchange={() => updateFolder(folderId, value => ({ ...value, sync: "whole-folder" }))} />
              Whole folder: keep every file on this device in sync</label>
            <label><input type="radio" name="folder-sync-mode" checked={folderSettings.sync !== "whole-folder"}
              onchange={() => updateFolder(folderId, value => ({ ...value, sync: undefined }))} />
              Favorites only: download starred items; other files stay online until opened</label>
          {/if}
        </fieldset>
        <label><input type="checkbox" checked={folderSettings.paused}
          onchange={event => updateFolder(folderId, value => ({ ...value, paused: event.currentTarget.checked }))} /> Pause synchronization</label>
        <label>Ignored patterns
          <textarea rows="8" value={patternDraft}
            oninput={event => { patternDraft = event.currentTarget.value; }}></textarea>
        </label>
        <button disabled={busy} onclick={() => savePatterns(folderId)}>Save ignore patterns</button>
        <fieldset>
          <legend>File storage</legend>
          {#if folder}
          <p>Current: {folder.storageBackend === "native" ? "a local directory" : "encrypted Syncpeer storage"}.</p>
          {#if folder.storageBackend === "native"}
            <button disabled={busy} onclick={() => void moveStorage(folder.id, "virtual")}>Move to encrypted storage</button>
          {:else if nativeFolderMode === "path"}
            <label>Keep files in a local directory
              <input bind:value={nativeDirectory} placeholder="Absolute path" />
            </label>
            <button disabled={busy} onclick={() => void moveStorage(folder.id, "native")}>Move to a local directory</button>
          {:else if nativeFolderMode === "picker"}
            <button disabled={busy} onclick={() => void previewConversion(folder.id)}>Use an existing local folder</button>
            {#if directFolderAccess}
              <label><input type="checkbox" bind:checked={directMode}
                onchange={() => { if (directMode) void checkAllFilesAccess(); }}
                data-testid="conversion-direct-mode" /> Use a direct folder path (all-files access)</label>
              {#if directMode}
                <p>Android's system picker refuses some folders, such as Downloads itself. A direct path reads the
                  directory with all-files access instead; the preview stays read-only.</p>
                {#if allFilesAccess === true}
                  <label>Absolute directory path
                    <input bind:value={directPath} data-testid="conversion-direct-path"
                      placeholder="/storage/emulated/0/Download" />
                  </label>
                  <p class="hint">Choose a folder below or enter another absolute path.</p>
                  <button type="button" disabled={busy} data-testid="conversion-direct-browse"
                    onclick={() => { directoryPickerOpen = true; }}>Browse folders</button>
                  {#if directoryPickerOpen}
                    <DirectoryPathPicker initialPath={directPath.trim()} list={directFolderAccess.list}
                      onSelect={path => { directPath = path; directoryPickerOpen = false; }}
                      onClose={() => { directoryPickerOpen = false; }} />
                  {/if}
                  <button disabled={busy || !directPath.trim()} data-testid="conversion-direct-preview"
                    onclick={() => void previewConversion(folder.id, directPath.trim())}>Preview this directory</button>
                {:else if allFilesAccess === false}
                  <p>Syncpeer needs all-files access for a direct path. Allow it in the system settings, then
                    return to Syncpeer.</p>
                  <button type="button" disabled={busy} data-testid="conversion-direct-grant"
                    onclick={() => void grantAllFilesAccess()}>Grant all-files access</button>
                {:else}
                  <p>Checking all-files access…</p>
                {/if}
              {/if}
            {/if}
            {#if conversion}
              <div data-testid="folder-conversion-preview">
                <h3>Merge preview</h3>
                <p>Your existing local files keep their names. A remote file with different content at the same
                  path is preserved as a <code>.sync-conflict-*</code> copy. After the switch this directory mirrors the
                  whole folder in both directions; pause the folder to stop syncing.</p>
                {#if conversion.peerComparison}
                  <p>Compared with the peer's file list from
                    {new Date(conversion.peerComparison.loadedAtMs).toLocaleString()}
                    ({conversion.peerComparison.peerFiles} file(s) on the peer):</p>
                  <ul data-testid="folder-conversion-peer">
                    <li>{conversion.peerComparison.identicalFiles} file(s) identical to the peer</li>
                    <li>{conversion.peerComparison.differentFiles} file(s) with different content</li>
                    <li>{conversion.peerComparison.peerOnlyFiles} peer file(s) not in this directory</li>
                    <li>{conversion.peerComparison.localOnlyFiles} file(s) only in this directory</li>
                    {#if conversion.peerComparison.uncomparableFiles > 0}
                      <li>{conversion.peerComparison.uncomparableFiles} file(s) the peer listed without content hashes</li>
                    {/if}
                  </ul>
                {:else}
                  <p>No file list from the peer is available yet. Connect to the peer and preview again to
                    compare this directory with it.</p>
                {/if}
                <p>What the switch does with the files Syncpeer has stored for this folder:</p>
                <ul>
                  <li>{conversion.counts.identicalFiles} file(s) already identical in Syncpeer's stored copy</li>
                  <li>{conversion.counts.conflicts} conflict(s)</li>
                  <li>{conversion.counts.uploads} local file(s) to upload/adopt</li>
                  <li>{conversion.counts.downloads} remote file(s) to copy into this folder</li>
                  <li>{conversion.counts.resurrects} local file(s) that restore a remote deletion</li>
                  {#if conversion.counts.remoteOnlyDirectories > 0}
                    <li>{conversion.counts.remoteOnlyDirectories} remote folder(s) to create</li>
                  {/if}
                  {#if conversion.counts.unavailableRemote > 0}
                    <li>{conversion.counts.unavailableRemote} remote file(s) unavailable locally</li>
                  {/if}
                  <li>{conversion.counts.requiredBytes} byte(s) of additional space needed</li>
                </ul>
                {#if conversion.refusals.length}
                  <p role="alert">Resolve these before converting:</p>
                  <ul>{#each conversion.refusals as refusal (refusal)}<li>{refusal}</li>{/each}</ul>
                {/if}
                <button class="primary" data-testid="folder-conversion-confirm" disabled={busy || conversion.refusals.length > 0}
                  onclick={() => void startConversion(folder.id)}>Merge and switch to this folder</button>
                <button data-testid="folder-conversion-refresh" disabled={busy}
                  onclick={() => void refreshConversion(folder.id)}>Preview again</button>
                <button data-testid="folder-conversion-cancel" disabled={busy}
                  onclick={() => void cancelConversion()}>Cancel</button>
              </div>
            {/if}
          {/if}
          <p>The previous storage is kept after a switch; remove it only once the new location is verified.</p>
          {#if migration && migration.phase !== "committed" && migration.from.storageBackend === "virtual" && migration.to.storageBackend === "native"}
            <p>An earlier storage conversion was interrupted. The original storage is still authoritative.</p>
            <button disabled={busy} data-testid="cancel-interrupted-conversion"
              onclick={() => void cancelInterruptedMigration(folder.id)}>Cancel interrupted conversion</button>
            {#if migrationNotice}<p>{migrationNotice}</p>{/if}
          {:else if migration?.phase === "committed"}
            <p>A previous storage copy is still retained after the switch.</p>
            <button disabled={busy} onclick={() => void finishMigration(folder.id)}>Finish the storage migration</button>
            {#if migrationNotice}<p>{migrationNotice}</p>{/if}
          {/if}
          {#if folder.storageBackend === "native"}
            <button disabled={busy} onclick={() => void checkMissingFiles(folder.id)}>Check for files missing outside Syncpeer</button>
            {#if bulkLoss}
              <p>{bulkLoss.missing} of {bulkLoss.known} known file(s) are missing from the directory.</p>
              {#if bulkLoss.blocked}
                <p>Syncpeer refuses to record this as a deletion without confirmation.</p>
                <button disabled={busy} onclick={() => void confirmMissingFiles(folder.id)}>Confirm the deletion</button>
              {/if}
            {/if}
          {/if}
          {:else}
            <p>This folder is not registered in the device's document store, so local storage settings are unavailable. Register or recover the folder first.</p>
          {/if}
        </fieldset>
        <fieldset>
          <legend>Network and power for this folder</legend>
          <label>Metered networks
            <select value={folderOverride(folderId).allowMetered === undefined ? "inherit"
              : folderOverride(folderId).allowMetered ? "allow" : "block"}
              onchange={event => saveMeteredOverride(folderId, event.currentTarget.value)}>
              <option value="inherit">Inherit the general setting</option>
              <option value="allow">Allow metered networks</option>
              <option value="block">Wait for an unmetered network</option>
            </select>
          </label>
          <label>External power
            <select value={folderOverride(folderId).requireCharging === undefined ? "inherit"
              : folderOverride(folderId).requireCharging ? "require" : "optional"}
              onchange={event => saveChargingOverride(folderId, event.currentTarget.value)}>
              <option value="inherit">Inherit the general setting</option>
              <option value="require">Only while charging</option>
              <option value="optional">No charging requirement</option>
            </select>
          </label>
          <p>A global pause and this folder's own pause always win over these choices.</p>
        </fieldset>
        {#if folderSettings.exclusions.length}
          <p>Explicitly ignored paths:</p>
          <ul>{#each folderSettings.exclusions as exclusion (`${exclusion.kind}:${exclusion.path}`)}
            <li><span>{exclusion.path || "/"} — explicitly ignored</span>
              <button disabled={busy} onclick={() => removeExclusion(folderId, exclusion.path, exclusion.kind)}>Include again</button></li>
          {/each}</ul>
        {/if}
      {/if}
  {/if}
  {#if status?.vault.issue}<p role="status">{status.vault.issue}</p>{/if}
</main>
<style>
  .password-actions { display:flex; align-items:center; flex-wrap:wrap; gap:0.45rem; }
</style>

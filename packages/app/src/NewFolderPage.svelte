<script lang="ts">
  import { onMount } from "svelte";
  let { onBack, onOpenGeneralSettings, onCreate, command, nativeFolderMode, chooseNativeFolder,
    directFolderAccess }: {
    onBack: () => void;
    onOpenGeneralSettings: () => void;
    onCreate: (label: string, nativeRootId?: string, confirmInitialMerge?: boolean) => Promise<void>;
    command: <T>(request: Record<string, unknown>) => Promise<T>;
    nativeFolderMode?: "picker" | "path";
    chooseNativeFolder?: (path?: string) => Promise<string>;
    directFolderAccess?: {
      has: () => Promise<boolean>;
      request: () => Promise<boolean>;
      register: (path: string) => Promise<string>;
    };
  } = $props();
  let label = $state(""), error = $state(""), busy = $state(false);
  let phase = $state<string | null>(null);
  let nativeDirectory = $state("");
  let directMode = $state(false), directPath = $state(""), allFilesAccess = $state<boolean | null>(null);
  let nativeRootId = $state<string | undefined>(undefined);
  let nativeLabel = $state("");
  let mergeConfirmation = $state<{ label: string; rootId: string } | null>(null);
  async function pickNativeFolder() {
    if (!chooseNativeFolder) return;
    error = "";
    try {
      nativeRootId = await chooseNativeFolder();
      nativeLabel = "Selected directory";
    } catch (failure) {
      nativeRootId = undefined; nativeLabel = "";
      if (!/cancel/i.test(failure instanceof Error ? failure.message : "")) {
        error = failure instanceof Error ? failure.message : "Could not select a directory.";
      }
    }
  }
  async function submit(selected: string | undefined, confirmMerge: boolean) {
    busy = true; error = "";
    try {
      await onCreate(label.trim(), selected, confirmMerge);
      onBack();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "";
      // Existing files must never be adopted silently; ask once, explicitly.
      if (selected && /confirm merging them/i.test(message)) {
        mergeConfirmation = { label: message, rootId: selected };
        error = message;
      } else {
        error = message || "Folder creation failed. Check available storage and retry.";
      }
    } finally { busy = false; }
  }
  async function checkAllFilesAccess() {
    if (!directFolderAccess) return;
    try { allFilesAccess = await directFolderAccess.has(); }
    catch { allFilesAccess = false; }
  }

  async function grantAllFilesAccess() {
    if (!directFolderAccess) return;
    try { allFilesAccess = await directFolderAccess.request(); await checkAllFilesAccess(); }
    catch (failure) { error = failure instanceof Error ? failure.message : "All-files access was not granted."; }
  }

  async function createFolder() {
    const directory = nativeDirectory.trim();
    if (directMode && directFolderAccess) {
      const path = directPath.trim();
      if (!path) { error = "Enter the absolute directory path."; return; }
      const selected = await directFolderAccess.register(path);
      await submit(selected, false);
      return;
    }
    const selected = nativeFolderMode === "path" && directory
      ? await chooseNativeFolder?.(directory) : nativeRootId;
    await submit(selected, false);
  }
  async function mergeExisting() {
    if (!mergeConfirmation) return;
    const pending = mergeConfirmation;
    mergeConfirmation = null;
    await submit(pending.rootId, true);
  }
  onMount(() => {
    void checkAllFilesAccess();
    void command<{ vault: { phase: string } }>({ operation: "status" })
      .then(status => { phase = status.vault.phase; })
      .catch(() => { error = "Folder storage is unavailable."; });
  });
</script>

<main class="panel settings-page" data-testid="new-folder-page">
  <button onclick={onBack}>Back</button>
  <h1>New shared folder</h1>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if phase === "unlocked"}
    <form onsubmit={event => { event.preventDefault(); void createFolder(); }}>
      <label>New folder name <input bind:value={label} required /></label>
      {#if nativeFolderMode === "picker"}
        <button type="button" disabled={busy} onclick={() => void pickNativeFolder()}>Choose local directory</button>
        {#if nativeRootId}<p>{nativeLabel} - files stay in this directory.</p>{/if}
        <p>Leave it unselected to use encrypted local storage.</p>
      {:else if nativeFolderMode === "path"}
        <label>Keep files in a local directory
          <input bind:value={nativeDirectory} placeholder="Absolute path, leave empty for encrypted storage" />
        </label>
      {/if}
      {#if directFolderAccess}
        <label><input type="checkbox" bind:checked={directMode} /> Use a direct folder path (all-files access)</label>
        {#if directMode}
          {#if allFilesAccess === true}
            <label>Absolute directory path
              <input bind:value={directPath} placeholder="/storage/emulated/0/Documents/Syncpeer" />
            </label>
          {:else}
            <p>Syncpeer needs all-files access for a direct path.</p>
            <button type="button" disabled={busy} onclick={() => void grantAllFilesAccess()}>Grant all-files access</button>
          {/if}
        {/if}
      {/if}
      <button class="primary" disabled={busy || !label.trim()}>Create folder</button>
      {#if mergeConfirmation}
        <button type="button" disabled={busy} onclick={() => void mergeExisting()}>Merge existing files</button>
      {/if}
    </form>
    <p>New folders use encrypted local storage. Share them explicitly with approved peers; Personal Space is optional.</p>
    {#if nativeFolderMode}
      <p>A local directory keeps the folder as ordinary files you can open with other apps. Syncpeer still shares them only with approved peers.</p>
    {/if}
  {:else if phase}
    <p>Protected local storage must be available before creating a folder. Personal Space is not required.</p>
    <button onclick={onOpenGeneralSettings}>Open general settings</button>
  {/if}
</main>

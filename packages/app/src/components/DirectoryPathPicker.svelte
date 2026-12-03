<script lang="ts">
  import { onMount } from "svelte";
  import type { DirectoryListing } from "../lib/directPath.ts";
  let { initialPath = "", list, onSelect, onClose }: {
    initialPath?: string;
    list: (path?: string) => Promise<DirectoryListing>;
    onSelect: (path: string) => void;
    onClose: () => void;
  } = $props();
  let listing = $state<DirectoryListing | null>(null);
  let error = $state("");
  let busy = $state(false);

  async function open(path?: string) {
    busy = true;
    error = "";
    try {
      listing = await list(path?.trim() || undefined);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void open(initialPath || undefined);
  });
</script>

<div class="directory-picker" data-testid="direct-path-picker">
  <p class="hint" data-testid="direct-path-current" aria-live="polite">{busy ? "Reading folders…" : listing?.path ?? "Choose a folder"}</p>
  {#if error}<p role="alert">{error}</p>{/if}
  <div class="directory-picker__nav">
    <button type="button" disabled={busy || !listing?.parent}
      onclick={() => listing?.parent && void open(listing.parent)}>Up</button>
    <button type="button" disabled={busy} onclick={() => void open()}>Shared storage</button>
  </div>
  {#if listing}
    {#if listing.directories.length === 0}
      <p class="hint">No folders here.</p>
    {:else}
      <ul class="directory-picker__list" aria-label="Folders">
        {#each listing.directories as directory (directory.path)}
          <li>
            <button type="button" disabled={busy} data-testid="direct-path-folder"
              onclick={() => void open(directory.path)}>{directory.name}</button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
  <div class="directory-picker__actions">
    <button type="button" class="primary" disabled={busy || !listing}
      data-testid="direct-path-use" onclick={() => listing && onSelect(listing.path)}>Use this folder</button>
    <button type="button" disabled={busy} onclick={onClose}>Cancel</button>
  </div>
</div>

<style>
  .directory-picker {
    display: grid;
    gap: 0.6rem;
    padding: 0.75rem;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-md);
    background: var(--bg-surface-soft);
    min-width: 0;
  }
  .directory-picker p {
    margin: 0;
  }
  .directory-picker__nav,
  .directory-picker__actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .directory-picker__list {
    display: grid;
    gap: 0.25rem;
    max-height: 15rem;
    overflow: auto;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .directory-picker__list button {
    width: 100%;
    justify-content: flex-start;
    background: var(--bg-surface);
    text-align: left;
  }
</style>

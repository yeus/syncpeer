<script lang="ts">
  import { convertFileSrc } from "@tauri-apps/api/core";
  import Download from "lucide-svelte/icons/download";
  import ExternalLink from "lucide-svelte/icons/external-link";
  import File from "lucide-svelte/icons/file";
  import FileArchive from "lucide-svelte/icons/file-archive";
  import FileAudio from "lucide-svelte/icons/file-audio";
  import FileCode2 from "lucide-svelte/icons/file-code-2";
  import FileImage from "lucide-svelte/icons/file-image";
  import FileJson from "lucide-svelte/icons/file-json";
  import FileSpreadsheet from "lucide-svelte/icons/file-spreadsheet";
  import FileSymlink from "lucide-svelte/icons/file-symlink";
  import FileText from "lucide-svelte/icons/file-text";
  import FileVideo from "lucide-svelte/icons/file-video";
  import Folder from "lucide-svelte/icons/folder";
  import FolderSync from "lucide-svelte/icons/folder-sync";
  import Star from "lucide-svelte/icons/star";
  import Trash2 from "lucide-svelte/icons/trash-2";
  import History from "lucide-svelte/icons/history";
  import RefreshCw from "lucide-svelte/icons/refresh-cw";
  import RefreshCwOff from "lucide-svelte/icons/refresh-cw-off";
  import Upload from "lucide-svelte/icons/upload";
  import X from "lucide-svelte/icons/x";
  import ListRow from "./ListRow.svelte";
  import StatusChip from "./StatusChip.svelte";
  import type { FolderSyncStatus } from "../lib/folderSyncStatus.ts";

  export interface RootFolderItem {
    kind: "root-folder";
    folderId: string;
    name: string;
    readOnly: boolean;
    encrypted: boolean;
    lockLabel: string;
    passwordError: string;
    locked: boolean;
    canBrowseLocally?: boolean;
    /** This device mirrors every file of the folder (always true for a real local directory). */
    wholeFolderSync: boolean;
    hasCachedRoot: boolean;
    localOnly?: boolean;
    /** Files live in a real local directory instead of Syncpeer's encrypted storage. */
    localDirectory?: boolean;
    /** Per-folder sync summary rendered next to the folder mode. */
    syncStatus: FolderSyncStatus;
    statsText: string;
  }

  export interface FolderEntryItem {
    kind: "folder-entry";
    folderId: string;
    name: string;
    path: string;
    entryType: "directory" | "file" | "symlink";
    statsText: string;
    sizeText: string;
    modifiedText: string;
    invalid: boolean;
    isFavorite: boolean;
    ignoreReason?: string;
    isCached: boolean;
    isStale?: boolean;
    thumbnailPath?: string | null;
    downloadLabel: string;
    isDownloadingActive: boolean;
    downloadProgressText: string;
    downloadProgressPercent: number;
  }

  export interface FavoriteItem {
    kind: "favorite";
    key: string;
    folderId: string;
    name: string;
    path: string;
    favoriteKind: "folder" | "file";
    connected: boolean;
    isCached: boolean;
    thumbnailPath?: string | null;
    downloadLabel: string;
    isDownloadingActive: boolean;
    downloadProgressText: string;
    downloadProgressPercent: number;
    syncPhase?: "synced" | "downloading" | "uploading" | "deleting-remote" | "deleting-local" | "conflict" | "error";
    syncMessage?: string;
    syncRetryText?: string;
  }

  export interface CachedFileItem {
    kind: "cached-file";
    key: string;
    folderId: string;
    name: string;
    path: string;
    sizeText: string;
    cachedAtText: string;
    thumbnailPath?: string | null;
    isStale?: boolean;
  }

  export type FileSystemItem =
    | RootFolderItem
    | FolderEntryItem
    | FavoriteItem
    | CachedFileItem;

  interface Props {
    item: FileSystemItem;
    isOpeningCachedFile: boolean;
    isRemovingCachedFile: boolean;
    isClearingCache: boolean;
    viewMode?: "list" | "compact" | "grid";
    onToggleFolderSync?: (folderId: string) => void;
    onOpenFolderRoot?: (folderId: string) => void;
    onOpenDirectory?: (folderId: string, path: string) => void;
    onOpenFavorite?: (favorite: { folderId: string; path: string; kind: "folder" | "file" }) => void;
    onToggleFavorite?: (folderId: string, path: string, name: string, kind: "folder" | "file") => void;
    onRemoveFavorite?: (favorite: { key: string; folderId: string; path: string; name: string; kind: "folder" | "file" }) => void;
    onRetryFavorite?: (favorite: { folderId: string; path: string }) => void;
    onResolveFavoriteConflict?: (favorite: { folderId: string; path: string }, resolution: "keep-local" | "keep-remote") => void;
    isRetryingFavorite?: boolean;
    isResolvingFavorite?: boolean;
    onOpenCachedDirectory?: (folderId: string, path: string) => void;
    onOpenCachedFile?: (folderId: string, path: string) => void;
    onOpenCachedFileDirectory?: (folderId: string, path: string) => void;
    onRemoveCachedFile?: (folderId: string, path: string) => void;
    onDownloadFile?: (folderId: string, path: string, name: string) => void;
    onCancelDownload?: (folderId?: string, path?: string) => void;
    onOpenOrDownloadFile?: (folderId: string, path: string, name: string) => void;
    onOpenVersions?: (folderId: string, path: string, name: string) => void;
    onOpenFolderSettings?: (folderId: string) => void;
  }

  let {
    item,
    isOpeningCachedFile,
    isRemovingCachedFile,
    isClearingCache,
    viewMode = "list",
    onOpenFolderRoot = () => {},
    onOpenDirectory = () => {},
    onOpenFavorite = () => {},
    onToggleFavorite = () => {},
    onRemoveFavorite = () => {},
    onRetryFavorite = () => {},
    onResolveFavoriteConflict = () => {},
    isRetryingFavorite = false,
    isResolvingFavorite = false,
    onOpenCachedDirectory = () => {},
    onOpenCachedFile = () => {},
    onRemoveCachedFile = () => {},
    onDownloadFile = () => {},
    onCancelDownload = () => {},
    onOpenOrDownloadFile = () => {},
    onOpenVersions = () => {},
    onOpenFolderSettings,
    onToggleFolderSync = () => {},
  }: Props = $props();

  const rowTitle = (value: FileSystemItem) => {
    if (value.kind === "folder-entry" && value.entryType === "directory") {
      return `${value.name}/`;
    }
    return value.name;
  };

  const rootMetaText = (value: RootFolderItem) =>
    [value.readOnly ? "read-only" : "read-write", value.statsText].join(" · ");

  const syncToggleTitle = (value: RootFolderItem) => value.localDirectory
    ? "A local directory always mirrors the whole folder; pause it in folder settings"
    : value.wholeFolderSync ? "Syncing the whole folder; click to sync favorites only"
      : "Syncing favorites only; click to sync the whole folder";

  const itemTestId = (value: FileSystemItem) => {
    if (value.kind === "root-folder") return `folder-root-${value.folderId}`;
    if (value.kind === "folder-entry") return `folder-entry-${value.path}`;
    return undefined;
  };

  const canClickMain = (value: FileSystemItem) => {
    if (value.kind === "root-folder") return !value.locked || Boolean(onOpenFolderSettings) || value.canBrowseLocally;
    return true;
  };

  const handleMainClick = (value: FileSystemItem, event?: MouseEvent) => {
    const target = event?.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("button,input,select,textarea,label,a")) return;
    if (value.kind === "root-folder") {
      if (value.locked && onOpenFolderSettings) onOpenFolderSettings(value.folderId);
      else onOpenFolderRoot(value.folderId);
      return;
    }
    if (value.kind === "folder-entry") {
      if (value.entryType === "directory") {
        onOpenDirectory(value.folderId, value.path);
        return;
      }
      if (!value.invalid) onOpenOrDownloadFile(value.folderId, value.path, value.name);
      return;
    }
    if (value.kind === "favorite") {
      if (value.favoriteKind === "file") {
        if (value.connected) {
          onOpenOrDownloadFile(value.folderId, value.path, value.name);
          return;
        }
        if (value.isCached) {
          onOpenCachedFile(value.folderId, value.path);
          return;
        }
        onOpenFavorite({
          folderId: value.folderId,
          path: value.path,
          kind: value.favoriteKind,
        });
        return;
      }
      if (value.isCached) {
        onOpenCachedDirectory(value.folderId, value.path);
        return;
      }
      onOpenFavorite({
        folderId: value.folderId,
        path: value.path,
        kind: value.favoriteKind,
      });
      return;
    }
    if (value.kind === "cached-file") {
      onOpenCachedFile(value.folderId, value.path);
    }
  };

  const extensionOf = (name: string, path: string) => {
    const source = (path || name || "").split("/").pop() || "";
    const parts = source.toLowerCase().split(".");
    if (parts.length <= 1) return "";
    return parts.pop() || "";
  };

  const fileIconKind = (name: string, path: string) => {
    const ext = extensionOf(name, path);
    if (["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "ico", "heic"].includes(ext)) {
      return "image";
    }
    if (["mp3", "wav", "flac", "aac", "ogg", "m4a"].includes(ext)) {
      return "audio";
    }
    if (["mp4", "mkv", "mov", "avi", "webm", "m4v"].includes(ext)) {
      return "video";
    }
    if (["zip", "tar", "gz", "bz2", "xz", "7z", "rar"].includes(ext)) {
      return "archive";
    }
    if (["json", "jsonc", "geojson"].includes(ext)) {
      return "json";
    }
    if (
      [
        "ts",
        "tsx",
        "js",
        "jsx",
        "mjs",
        "cjs",
        "py",
        "rb",
        "go",
        "rs",
        "java",
        "c",
        "h",
        "cpp",
        "hpp",
        "cs",
        "swift",
        "kt",
        "kts",
        "php",
        "sh",
        "bash",
        "zsh",
      ].includes(ext)
    ) {
      return "code";
    }
    if (["csv", "tsv", "xls", "xlsx", "ods"].includes(ext)) {
      return "spreadsheet";
    }
    if (["txt", "md", "pdf", "rtf", "doc", "docx"].includes(ext)) {
      return "text";
    }
    return "generic";
  };

  const leadingKind = (value: FileSystemItem) => {
    if (value.kind === "root-folder") return "folder";
    if (value.kind === "folder-entry") {
      if (value.entryType === "directory") return "folder";
      if (value.entryType === "symlink") return "symlink";
      return fileIconKind(value.name, value.path);
    }
    if (value.kind === "favorite") {
      if (value.favoriteKind === "folder") return "folder";
      return fileIconKind(value.name, value.path);
    }
    return fileIconKind(value.name, value.path);
  };

  const localPathForThumbnail = (value: FileSystemItem) => {
    if (value.kind === "root-folder") return null;
    const thumbnailPath = value.thumbnailPath?.trim();
    if (!thumbnailPath) return null;
    try {
      return convertFileSrc(thumbnailPath);
    } catch {
      return null;
    }
  };

  const thumbnailSrc = (value: FileSystemItem) =>
    leadingKind(value) === "image" ? localPathForThumbnail(value) : null;

  const progressPercent = (value: FileSystemItem) => {
    if (
      (value.kind === "folder-entry" || value.kind === "favorite") &&
      value.isDownloadingActive
    ) {
      return Math.max(0, Math.min(100, value.downloadProgressPercent));
    }
    return 0;
  };
</script>

{#snippet rootSyncMeta(value: RootFolderItem)}
  {#if value.localOnly}
    <div class="item-meta">Local files retained · not offered by connected peer</div>
  {:else}
    <div class="item-meta root-sync-meta" data-testid={`folder-sync-status-${value.folderId}`}
      data-tone={value.syncStatus.tone}>
      <span class="sync-dot" aria-hidden="true"></span>
      <span class="sync-label" class:truncate={viewMode === "compact"}>{value.syncStatus.label}</span>
      <span class="sync-rest">· {rootMetaText(value)}</span>
    </div>
  {/if}
{/snippet}

<ListRow>
  {#if canClickMain(item)}
    <div
      class="item-main-hit item-main-hit-clickable"
      data-testid={itemTestId(item)}
      role="button"
      tabindex={0}
      onclick={(event) => handleMainClick(item, event)}
      onkeydown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          handleMainClick(item);
        }
      }}
    >
      {#if progressPercent(item) > 0}
        <span
          class="item-progress-fill"
          aria-hidden="true"
          style={`width: ${progressPercent(item)}%`}
        ></span>
      {/if}
      <div class="item-title-row">
      <span class={`item-icon ${viewMode === "grid" ? "item-icon-grid" : ""}`} aria-hidden="true">
        {#if item.kind === "root-folder" && item.wholeFolderSync}
          <FolderSync size={16} />
        {:else if leadingKind(item) === "folder"}
          <Folder size={16} />
        {:else if leadingKind(item) === "symlink"}
          <FileSymlink size={16} />
        {:else if leadingKind(item) === "image"}
          {@const imageSrc = thumbnailSrc(item)}
          {#if imageSrc}
            <img class="item-thumbnail" src={imageSrc} alt="" loading="lazy" />
          {:else}
            <FileImage size={16} />
          {/if}
        {:else if leadingKind(item) === "audio"}
          <FileAudio size={16} />
        {:else if leadingKind(item) === "video"}
          <FileVideo size={16} />
        {:else if leadingKind(item) === "archive"}
          <FileArchive size={16} />
        {:else if leadingKind(item) === "json"}
          <FileJson size={16} />
        {:else if leadingKind(item) === "code"}
          <FileCode2 size={16} />
        {:else if leadingKind(item) === "spreadsheet"}
          <FileSpreadsheet size={16} />
        {:else if leadingKind(item) === "text"}
          <FileText size={16} />
        {:else}
          <File size={16} />
        {/if}
      </span>
      <div class="item-title">{rowTitle(item)}</div>
      {#if (item.kind === "folder-entry" || item.kind === "cached-file") && item.isStale}
        <StatusChip tone="offline" small>Stale</StatusChip>
      {/if}

      {#if item.kind === "root-folder" && item.localOnly}
        <StatusChip tone="offline" small>No longer shared</StatusChip>
      {/if}
      {#if item.kind === "root-folder" && item.localDirectory}
      <StatusChip tone="online" small title="Files are stored in a real folder on this device">Local folder</StatusChip>
      {/if}
      {#if item.kind === "root-folder" && item.encrypted}
        <StatusChip tone={item.locked ? "offline" : "online"} small>{item.lockLabel}</StatusChip>
      {/if}
      </div>

      {#if item.kind === "root-folder"}
        {@render rootSyncMeta(item)}
        {#if item.encrypted && item.passwordError}
          <div class="item-meta">{item.passwordError}</div>
        {/if}
      {:else if item.kind === "folder-entry"}
        {#if item.entryType === "directory"}
          <div class="item-meta">{item.entryType} | {item.statsText}</div>
        {:else if item.isDownloadingActive && item.downloadProgressText}
          <div class="item-meta item-progress-text">Download: {item.downloadProgressText}</div>
        {:else}
          <div class="item-meta">{item.entryType} | {item.sizeText} | {item.modifiedText}</div>
        {/if}
        {#if item.invalid}
          <div class="item-meta">Unavailable on remote (invalid)</div>
        {/if}
        {#if item.ignoreReason}
          <div class="item-meta" data-testid={`ignored-reason-${item.path}`}>
            Ignored on this device: {item.ignoreReason}
          </div>
        {/if}
      {:else if item.kind === "favorite"}
        {#if item.isDownloadingActive && item.downloadProgressText}
          <div class="item-meta item-progress-text">Download: {item.downloadProgressText}</div>
        {:else}
          <div class="item-meta">{item.folderId}:{item.path || "/"}</div>
        {/if}
        {#if (!item.syncPhase || item.syncPhase === "synced") && item.syncMessage}
          <div class="item-meta">{item.syncMessage}</div>
        {/if}
        {#if item.syncPhase && item.syncPhase !== "synced"}
          <div class="item-meta" data-testid={`favorite-sync-${item.path}`}>
            {#if item.syncPhase === "conflict"}Conflict
            {:else if item.syncPhase === "error"}Sync error
            {:else if item.syncPhase === "downloading"}Downloading
            {:else if item.syncPhase === "uploading"}Uploading
            {:else if item.syncPhase === "deleting-remote"}Deleting on peer
            {:else}Removing locally{/if}
            {#if item.syncMessage}: {item.syncMessage}{/if}
            {#if item.syncRetryText} · retry {item.syncRetryText}{/if}
          </div>
        {/if}
      {:else}
        <div class="item-meta">{item.folderId}:{item.path}</div>
        <div class="item-meta">{item.sizeText} | Cached {item.cachedAtText}</div>
      {/if}
    </div>
  {:else}
    <div
      class="item-main-hit"
      data-testid={itemTestId(item)}
    >
    {#if progressPercent(item) > 0}
      <span
        class="item-progress-fill"
        aria-hidden="true"
        style={`width: ${progressPercent(item)}%`}
      ></span>
    {/if}
    <div class="item-title-row">
    <span class={`item-icon ${viewMode === "grid" ? "item-icon-grid" : ""}`} aria-hidden="true">
      {#if item.kind === "root-folder" && item.wholeFolderSync}
        <FolderSync size={16} />
      {:else if leadingKind(item) === "folder"}
        <Folder size={16} />
      {:else if leadingKind(item) === "symlink"}
        <FileSymlink size={16} />
      {:else if leadingKind(item) === "image"}
        {@const imageSrc = thumbnailSrc(item)}
        {#if imageSrc}
          <img class="item-thumbnail" src={imageSrc} alt="" loading="lazy" />
        {:else}
          <FileImage size={16} />
        {/if}
      {:else if leadingKind(item) === "audio"}
        <FileAudio size={16} />
      {:else if leadingKind(item) === "video"}
        <FileVideo size={16} />
      {:else if leadingKind(item) === "archive"}
        <FileArchive size={16} />
      {:else if leadingKind(item) === "json"}
        <FileJson size={16} />
      {:else if leadingKind(item) === "code"}
        <FileCode2 size={16} />
      {:else if leadingKind(item) === "spreadsheet"}
        <FileSpreadsheet size={16} />
      {:else if leadingKind(item) === "text"}
        <FileText size={16} />
      {:else}
        <File size={16} />
      {/if}
    </span>
    <div class="item-title">{rowTitle(item)}</div>
    {#if (item.kind === "folder-entry" || item.kind === "cached-file") && item.isStale}
      <StatusChip tone="offline" small>Stale</StatusChip>
    {/if}

    {#if item.kind === "root-folder" && item.localDirectory}
    <StatusChip tone="online" small title="Files are stored in a real folder on this device">Local folder</StatusChip>
    {/if}
    {#if item.kind === "root-folder" && item.encrypted}
      <StatusChip tone={item.locked ? "offline" : "online"} small>{item.lockLabel}</StatusChip>
    {/if}
    </div>

    {#if item.kind === "root-folder"}
      {@render rootSyncMeta(item)}
      {#if item.encrypted && item.passwordError}
        <div class="item-meta">{item.passwordError}</div>
      {/if}
    {:else if item.kind === "folder-entry"}
      {#if item.entryType === "directory"}
        <div class="item-meta">{item.entryType} | {item.statsText}</div>
      {:else if item.isDownloadingActive && item.downloadProgressText}
        <div class="item-meta item-progress-text">Download: {item.downloadProgressText}</div>
      {:else}
        <div class="item-meta">{item.entryType} | {item.sizeText} | {item.modifiedText}</div>
      {/if}
      {#if item.invalid}
        <div class="item-meta">Unavailable on remote (invalid)</div>
      {/if}
      {#if item.ignoreReason}
        <div class="item-meta" data-testid={`ignored-reason-${item.path}`}>
          Ignored on this device: {item.ignoreReason}
        </div>
      {/if}
    {:else if item.kind === "favorite"}
      {#if item.isDownloadingActive && item.downloadProgressText}
        <div class="item-meta item-progress-text">Download: {item.downloadProgressText}</div>
      {:else}
        <div class="item-meta">{item.folderId}:{item.path || "/"}</div>
      {/if}
      {#if (!item.syncPhase || item.syncPhase === "synced") && item.syncMessage}
        <div class="item-meta">{item.syncMessage}</div>
      {/if}
      {#if item.syncPhase && item.syncPhase !== "synced"}
        <div class="item-meta" data-testid={`favorite-sync-${item.path}`}>
          {#if item.syncPhase === "conflict"}Conflict
          {:else if item.syncPhase === "error"}Sync error
          {:else if item.syncPhase === "downloading"}Downloading
          {:else if item.syncPhase === "uploading"}Uploading
          {:else if item.syncPhase === "deleting-remote"}Deleting on peer
          {:else}Removing locally{/if}
          {#if item.syncMessage}: {item.syncMessage}{/if}
          {#if item.syncRetryText} · retry {item.syncRetryText}{/if}
        </div>
      {/if}
    {:else}
      <div class="item-meta">{item.folderId}:{item.path}</div>
      <div class="item-meta">{item.sizeText} | Cached {item.cachedAtText}</div>
    {/if}
    </div>
  {/if}

  <div slot="actions" class="actions-col">
    {#if item.kind === "root-folder"}
      {#if item.hasCachedRoot}
        <button
          class="row-action"
          onclick={() => onOpenCachedDirectory(item.folderId, "")}
          disabled={isOpeningCachedFile}
          aria-label="Open local cached folder"
        >
          <ExternalLink size={16} />
        </button>
      {/if}
      {#if !item.localOnly}
      <button
        class="row-action folder-sync-toggle"
        class:folder-sync-on={item.wholeFolderSync}
        data-testid={`folder-sync-${item.folderId}`}
        onclick={() => onToggleFolderSync(item.folderId)}
        disabled={item.localDirectory}
        aria-label="Sync whole folder"
        aria-pressed={item.wholeFolderSync}
        title={syncToggleTitle(item)}
      >
        {#if item.wholeFolderSync}
          <RefreshCw size={16} />
        {:else}
          <RefreshCwOff size={16} />
        {/if}
      </button>
      {/if}
    {:else if item.kind === "folder-entry"}
      {#if item.isDownloadingActive}
        <button
          class="row-action"
          onclick={() => onCancelDownload(item.folderId, item.path)}
          aria-label="Cancel download"
          title="Cancel download"
        >
          <X size={16} />
        </button>
      {:else if item.entryType === "directory"}
        {#if item.isCached}
          <button
            class="row-action"
            onclick={() => onOpenCachedDirectory(item.folderId, item.path)}
            disabled={isOpeningCachedFile}
            aria-label="Open local cached directory"
          >
            <ExternalLink size={16} />
          </button>
        {/if}
      {:else if !item.isCached}
        <button
          class="row-action"
          onclick={() => onDownloadFile(item.folderId, item.path, item.name)}
          disabled={item.isDownloadingActive || item.invalid}
          title={item.downloadLabel}
          aria-label={item.downloadLabel}
        >
          <Download size={16} />
        </button>
      {/if}
      <button
        class="row-action"
        onclick={() =>
          onToggleFavorite(
            item.folderId,
            item.path,
            item.name,
            item.entryType === "directory" ? "folder" : "file",
          )}
        aria-label="Toggle favorite"
        aria-pressed={item.isFavorite}
      >
        {#if item.isFavorite}
          <Star size={16} class="favorite-star-on" fill="currentColor" />
        {:else}
          <Star size={16} class="favorite-star-off" />
        {/if}
      </button>
      {#if item.entryType === "file" && (item.isFavorite || item.isCached)}
        <button class="row-action" onclick={() => onOpenVersions(item.folderId, item.path, item.name)}
          aria-label="View versions" title="View versions">
          <History size={16} />
        </button>
      {/if}
    {:else if item.kind === "favorite"}
      {#if item.isDownloadingActive}
        <button
          class="row-action"
          onclick={() => onCancelDownload(item.folderId, item.path)}
          aria-label="Cancel download"
          title="Cancel download"
        >
          <X size={16} />
        </button>
      {:else if item.favoriteKind === "file" && !item.isCached}
        <button
          class="row-action"
          onclick={() => onDownloadFile(item.folderId, item.path, item.name)}
          disabled={item.isDownloadingActive || !item.connected}
          title={item.downloadLabel}
          aria-label={item.downloadLabel}
        >
          <Download size={16} />
        </button>
      {/if}
      {#if item.syncPhase === "conflict" || item.syncPhase === "error"}
        <button
          class="row-action"
          data-testid={`retry-favorite-${item.path}`}
          onclick={() => onRetryFavorite({ folderId: item.folderId, path: item.path })}
          disabled={isRetryingFavorite}
          aria-label="Retry favorite sync"
          title="Retry favorite sync"
        >
          <RefreshCw size={16} />
        </button>
      {/if}
      {#if item.syncPhase === "conflict"}
        <button
          class="row-action"
          data-testid={`keep-local-favorite-${item.path}`}
          onclick={() =>
            onResolveFavoriteConflict({ folderId: item.folderId, path: item.path }, "keep-local")}
          disabled={isResolvingFavorite}
          aria-label="Keep the local copy"
          title="Keep the local copy and publish it"
        >
          <Upload size={16} />
        </button>
        <button
          class="row-action"
          data-testid={`keep-remote-favorite-${item.path}`}
          onclick={() =>
            onResolveFavoriteConflict({ folderId: item.folderId, path: item.path }, "keep-remote")}
          disabled={isResolvingFavorite}
          aria-label="Keep the peer copy"
          title="Replace the local copy with the peer copy"
        >
          <Download size={16} />
        </button>
      {/if}
      <button
        class="row-action"
        onclick={() =>
          onRemoveFavorite({
            key: item.key,
            folderId: item.folderId,
            path: item.path,
            name: item.name,
            kind: item.favoriteKind,
          })}
        aria-label="Remove favorite"
      >
        <Star size={16} class="favorite-star-on" fill="currentColor" />
      </button>
    {:else if item.kind === "cached-file"}
      {#if item.isStale}
        <button class="row-action" onclick={() => onOpenOrDownloadFile(item.folderId, item.path, item.name)}
          aria-label="Update stale download" title="Download current version">
          <Download size={16} />
        </button>
      {/if}
      <button
        class="row-action"
        onclick={() => onRemoveCachedFile(item.folderId, item.path)}
        disabled={isRemovingCachedFile || isClearingCache}
        aria-label="Drop cached file"
      >
        <Trash2 size={16} />
      </button>
    {/if}
  </div>
</ListRow>

<style>
  .item-main-hit {
    min-width: 0;
    border-radius: var(--radius-sm);
    overflow: hidden;
    position: relative;
    transition:
      background-color 120ms ease,
      box-shadow 120ms ease,
      transform 120ms ease;
  }

  .item-progress-fill {
    position: absolute;
    inset: 0 auto 0 0;
    border-radius: inherit;
    background: color-mix(in srgb, var(--color-secondary) 18%, transparent);
    pointer-events: none;
  }

  .item-progress-text {
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .item-title-row,
  .item-meta {
    position: relative;
  }

  .root-sync-meta {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    min-width: 0;
  }

  .sync-dot {
    flex: 0 0 auto;
    width: 0.48rem;
    height: 0.48rem;
    border-radius: 50%;
    background: var(--state-offline-text);
  }

  .root-sync-meta[data-tone="active"] .sync-dot {
    background: var(--color-secondary);
  }

  .root-sync-meta[data-tone="attention"] .sync-dot {
    background: var(--state-danger-text);
  }

  .root-sync-meta[data-tone="success"] .sync-dot {
    background: var(--state-success-dot);
  }

  .sync-label {
    flex: 0 0 auto;
  }

  .sync-label.truncate {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sync-rest {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .item-main-hit-clickable {
    cursor: pointer;
  }

  .item-main-hit-clickable:hover {
    background: var(--button-hover-bg);
  }

  .item-main-hit-clickable:active {
    transform: translateY(1px);
    box-shadow: inset 0 0 0 999px rgba(15, 74, 147, 0.08);
  }

  .item-main-hit-clickable:focus-visible {
    box-shadow: var(--focus-ring);
  }

  .item-title-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .item-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-muted);
    flex: 0 0 auto;
    width: 1.15rem;
    height: 1.15rem;
  }

  .item-icon-grid {
    width: 2.3rem;
    height: 2.3rem;
    border: 0;
    border-radius: var(--radius-xs);
    background: var(--button-hover-bg);
  }

  .item-thumbnail {
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: calc(var(--radius-xs) - 1px);
  }

  .actions-col {
    display: inline-flex;
    align-items: center;
    gap: 0.15rem;
    justify-content: flex-end;
    min-width: max-content;
  }

  .row-action {
    border: none;
    background: transparent;
    box-shadow: none;
    padding: 0.2rem;
    min-height: 1.9rem;
    min-width: 1.9rem;
    border-radius: var(--radius-xs);
    transition:
      background-color 120ms ease,
      transform 120ms ease,
      box-shadow 120ms ease;
  }

  .row-action:hover:not(:disabled) {
    background: var(--button-hover-bg);
    border-color: transparent;
  }

  .row-action:active:not(:disabled) {
    transform: translateY(1px);
    box-shadow: inset 0 0 0 999px rgba(15, 74, 147, 0.08);
  }

  .row-action:focus-visible {
    box-shadow: var(--focus-ring);
  }

  .favorite-star-off {
    color: var(--text-muted);
    fill: transparent;
  }

  .favorite-star-on {
    color: var(--state-star);
  }

  .folder-sync-toggle {
    color: var(--text-muted);
  }

  .folder-sync-on {
    color: var(--color-primary-strong);
  }

  .folder-sync-on:disabled {
    opacity: 1;
  }
  @media (pointer: coarse) {
    .row-action { min-width: 44px; min-height: 44px; }
    .actions-col { flex-wrap: wrap; min-width: 0; max-width: 88px; gap: 0; }
  }
</style>

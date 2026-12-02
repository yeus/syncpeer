<script lang="ts">
  import { classifyFavoritePath } from "@syncpeer/core/browser";
  import type {
    BreadcrumbSegment,
    CachedFileRecord,
    FileEntry,
    FolderInfo,
    FileEntrySortMode,
  } from "@syncpeer/core/browser";
  import { activeDownloadForFile, folderUnlockError, type AppState } from "../app/state.ts";
  import { directoryPlaceholder, folderRootEmptyNotice, shouldRenderFolderRootList } from "../app/connectionNotices.ts";
  import LayoutGrid from "lucide-svelte/icons/layout-grid";
  import List from "lucide-svelte/icons/list";
  import FolderOpen from "lucide-svelte/icons/folder-open";
  import type { FolderEntryItem, RootFolderItem } from "./FileSystemListItem.svelte";
  import Breadcrumbs from "./Breadcrumbs.svelte";
  import FileSystemListItem from "./FileSystemListItem.svelte";
  import Panel from "./Panel.svelte";
  import Filter from "lucide-svelte/icons/filter";
  import Settings from "lucide-svelte/icons/settings";

  interface Props {
    app: AppState;
    breadcrumbs: BreadcrumbSegment[];
    rootFolders: Array<{
      id: string;
      name: string;
      readOnly: boolean;
      stats?: FolderInfo["stats"];
    }>;
    localCopyFolders: Props["rootFolders"];
    favoriteKeys: Set<string>;
    onGoToRootView: () => void;
    onGoToBreadcrumb: (segment: BreadcrumbSegment) => void;
    onOpenFolderRoot: (folderId: string) => void;
    onOpenFolderSettings: (folderId: string) => void;
    onOpenDirectory: (path: string) => void;
    onSetDirectoryPage: (page: number) => void;
    onSetDirectoryPageSize: (size: number) => void;
    onSetDirectorySortMode: (mode: FileEntrySortMode) => void;
    onSetDirectoryNameFilter: (nameFilter: string) => void;
    onSetDirectoryViewMode: (mode: "list" | "grid") => void;
    onOpenCachedDirectory: (folderId: string, path: string) => void;
    onOpenCachedFile: (folderId: string, path: string) => void;
    onOpenCachedFileDirectory: (folderId: string, path: string) => void;
    onOpenOrDownloadFile: (folderId: string, path: string, name: string) => void;
    onOpenVersions: (folderId: string, path: string, name: string) => void;
    onDownloadFile: (folderId: string, path: string, name: string) => void;
    onCancelDownload: (folderId?: string, path?: string) => void;
    onCancelTransfers: () => void;
    onToggleFavorite: (folderId: string, path: string, name: string, kind: "folder" | "file") => void;
    isFolderLocked: (folderId: string) => boolean;
    folderLockLabel: (folderId: string) => string;
    folderState: (folderId: string) => FolderInfo | undefined;
    downloadButtonLabel: (folderId: string, path: string) => string;
    entries: FileEntry[];
    directoryPage: number;
    directoryTotalPages: number;
    directoryPageSize: number;
    directoryViewMode: "list" | "grid";
    directorySortMode: FileEntrySortMode;
    directoryNameFilter: string;
    formatBytes: (value: number) => string;
    formatModified: (value: number) => string;
    onHandleUploadClick: () => void;
    onHandleUploadSelected: (event: Event) => void;
  }

  let {
    app,
    breadcrumbs,
    rootFolders,
    favoriteKeys,
    localCopyFolders,
    onGoToRootView,
    onGoToBreadcrumb,
    onOpenFolderRoot,
    onOpenFolderSettings,
    onOpenDirectory,
    onSetDirectoryPage,
    onSetDirectoryPageSize,
    onSetDirectorySortMode,
    onSetDirectoryNameFilter,
    onSetDirectoryViewMode,
    onOpenCachedDirectory,
    onOpenCachedFile,
    onOpenCachedFileDirectory,
    onOpenOrDownloadFile,
    onOpenVersions,
    onDownloadFile,
    onCancelDownload,
    onCancelTransfers,
    onToggleFavorite,
    isFolderLocked,
    folderLockLabel,
    folderState,
    downloadButtonLabel,
    entries,
    directoryPage,
    directoryTotalPages,
    directoryPageSize,
    directoryViewMode,
    directorySortMode,
    directoryNameFilter,
    formatBytes,
    formatModified,
    onHandleUploadClick,
    onHandleUploadSelected,
  }: Props = $props();

  const hasCachedDirectory = (
    cachedFileKeys: Set<string>,
    folderId: string,
    path: string,
  ) => {
    const normalizedPath = path.trim();
    const exactKey = `${folderId}:${normalizedPath}`;
    if (cachedFileKeys.has(exactKey)) return true;
    if (!normalizedPath) {
      if (cachedFileKeys.has(`${folderId}:`)) return true;
      for (const key of cachedFileKeys) {
        if (key.startsWith(`${folderId}:`)) return true;
      }
      return false;
    }
    const prefix = `${folderId}:${normalizedPath}/`;
    for (const key of cachedFileKeys) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  const cachedLocalPathByKey = (files: CachedFileRecord[]) =>
    new Map(
      files
        .filter((file) => typeof file.localPath === "string" && file.localPath.trim() !== "")
        .map((file) => [`${file.folderId}:${file.path}`, file.localPath] as const),
    );
  let downloadedLocalPaths = $derived.by(() =>
    cachedLocalPathByKey(app.favorites.downloadedFiles),
  );

  const plural = (count: number, singular: string) =>
    `${count.toLocaleString()} ${singular}${count === 1 ? "" : "s"}`;

  const folderStatsText = (stats: FolderInfo["stats"]) => {
    if (!stats?.indexReceived) return "index pending";
    const parts = [
      plural(stats.fileCount, "file"),
      formatBytes(stats.totalBytes),
    ];
    if (stats.directoryCount > 0) {
      parts.push(plural(stats.directoryCount, "folder"));
    }
    if (stats.symlinkCount > 0) {
      parts.push(plural(stats.symlinkCount, "link"));
    }
    return parts.join(" | ");
  };

  let rootRows = $derived.by(() =>
    rootFolders.map(
      (folder): RootFolderItem => ({
        kind: "root-folder",
        folderId: folder.id,
        name: folder.name,
        readOnly: folder.readOnly,
        encrypted: Boolean(folderState(folder.id)?.encrypted),
        lockLabel: folderLockLabel(folder.id),
        passwordError: folderUnlockError(app, folder.id),
        locked: isFolderLocked(folder.id),
        canBrowseLocally: app.localFolders.some(local => local.id === folder.id),
        isFavorite: favoriteKeys.has(`folder:${folder.id}:`),
        hasCachedRoot: app.favorites.cachedFileKeys.has(`${folder.id}:`),
        statsText: folderStatsText(folder.stats),
      }),
    ),
  );
  let localCopyRows = $derived(localCopyFolders.map((folder): RootFolderItem => ({
    kind: "root-folder", folderId: folder.id, name: folder.name, readOnly: true,
    encrypted: Boolean(folderState(folder.id)?.encrypted),
    lockLabel: folderLockLabel(folder.id),
    passwordError: folderUnlockError(app, folder.id),
    locked: isFolderLocked(folder.id),
    canBrowseLocally: true, isFavorite: false, localOnly: true,
    hasCachedRoot: app.favorites.cachedFileKeys.has(`${folder.id}:`),
    statsText: folderStatsText(folder.stats),
  })));
  let showLocalCopies = $state(false);

  let entryRows = $derived.by(() =>
    entries.map(
      (entry): FolderEntryItem => {
        const activeDownload = activeDownloadForFile(
          app,
          app.session.currentFolderId,
          entry.path,
        );
        const favoriteState = classifyFavoritePath({
          folderId: app.session.currentFolderId,
          path: entry.path,
          kind: entry.type === "directory" ? "folder" : "file",
        }, app.favorites.items, app.favorites.exclusions,
        app.favorites.ignorePatternsByFolder[app.session.currentFolderId]);
        return {
          kind: "folder-entry",
          folderId: app.session.currentFolderId,
          name: entry.name,
          path: entry.path,
          entryType: entry.type,
          statsText: folderStatsText(entry.stats),
          sizeText: formatBytes(entry.size),
          modifiedText: formatModified(entry.modifiedMs),
          invalid: Boolean(entry.invalid),
          isFavorite: favoriteState.status === "favorite",
          ignoreReason: favoriteState.status === "ignored"
            ? favoriteState.reason === "pattern"
              ? `matches pattern “${favoriteState.rule}”`
              : `excluded path “${favoriteState.rule}”`
            : undefined,
          isCached: app.favorites.cachedFileKeys.has(`${app.session.currentFolderId}:${entry.path}`),
          isStale: app.favorites.staleFileKeys.has(`${app.session.currentFolderId}:${entry.path}`),
          thumbnailPath: downloadedLocalPaths.get(`${app.session.currentFolderId}:${entry.path}`) ?? null,
          downloadLabel: app.favorites.staleFileKeys.has(`${app.session.currentFolderId}:${entry.path}`)
            ? "Update" : downloadButtonLabel(app.session.currentFolderId, entry.path),
          isDownloadingActive: Boolean(activeDownload),
          downloadProgressText: activeDownload?.text ?? "",
          downloadProgressPercent: activeDownload?.progressPercent ?? 0,
        };
      },
    ),
  );

  const openDirectoryFromItem = (folderId: string, path: string) => {
    if (folderId !== app.session.currentFolderId) return;
    onOpenDirectory(path);
  };

  let canOpenCurrentDirectoryLocally = $derived.by(() => {
    if (!app.session.currentFolderId) return false;
    return hasCachedDirectory(
      app.favorites.cachedFileKeys,
      app.session.currentFolderId,
      app.session.currentPath,
    );
  });

  let directoryStatusText = $derived.by(() => {
    const status = app.session.directory?.status;
    if (!app.session.currentFolderId) return "";
    if (app.session.isRefreshing) return "Refreshing folder contents...";
    if (status === "loading" || app.session.isLoadingDirectory) return "Loading folder contents...";
    if (status === "stale") return "Refreshing folder contents...";
    if (status === "error") return app.session.directory?.error || "Could not load folder contents.";
    if (status === "locked") return "Folder is locked and needs a password.";
    return "";
  });

  let showDirectoryUpdating = $derived.by(() => {
    if (!app.session.currentFolderId) return false;
    const status = app.session.directory?.status;
    return app.session.isRefreshing || app.session.isLoadingDirectory || status === "loading" || status === "stale";
  });

  let directoryPlaceholderText = $derived(directoryPlaceholder({
    hasEntries: entryRows.length > 0,
    loading: app.session.isLoadingDirectory,
    status: app.session.directory.status,
    error: app.session.directory.error,
    filtered: Boolean(directoryNameFilter.trim()),
    locked: Boolean(app.session.currentFolderId && isFolderLocked(app.session.currentFolderId) && !app.session.isLocalDirectory),
  }));

  let showFilters = $state(false);

  let rootEmptyNotice = $derived(
    folderRootEmptyNotice(app.session.isConnected, rootRows.length + localCopyRows.length),
  );
</script>
<Panel>
  {#if !shouldRenderFolderRootList(app.session.isConnected, rootRows.length + localCopyRows.length)}
    <p class="empty" data-testid="folder-root-empty-notice">{rootEmptyNotice}</p>
  {:else}
    <Breadcrumbs
      currentFolderId={app.session.currentFolderId}
      segments={breadcrumbs}
      onRoot={onGoToRootView}
      onSelect={onGoToBreadcrumb}
    />


    {#if app.session.currentFolderId}
      {#if showFilters}
      <div class="directory-tools">
        <label>
          Filter by name
          <input
            data-testid="folder-name-filter"
            type="search"
            value={directoryNameFilter}
            placeholder="Search this folder"
            oninput={(event) => onSetDirectoryNameFilter(event.currentTarget.value)}
          />
        </label>
        <label>
          Sort by
          <select
            data-testid="folder-sort-mode"
            value={directorySortMode}
            onchange={(event) =>
              onSetDirectorySortMode(event.currentTarget.value as FileEntrySortMode)}
          >
            <option value="name">Name</option>
            <option value="modified">Date changed</option>
            <option value="size">Size</option>
            <option value="type">Type</option>
          </select>
        </label>
      </div>
      {/if}
      <div class="actions">
        <input id="folder-upload-input" class="upload-input" type="file" multiple onchange={onHandleUploadSelected} />
        <button class="primary" onclick={onHandleUploadClick}>
          Upload
        </button>
        <button
          class="ghost"
          onclick={() => onOpenCachedDirectory(app.session.currentFolderId, app.session.currentPath)}
          disabled={!canOpenCurrentDirectoryLocally || app.favorites.isOpeningCachedFile}
          title="Open current directory from local cache"
        >
          <FolderOpen size={16} />
          Open Local
        </button>
        <button class="ghost compact-toggle" data-testid="folder-filter-toggle" aria-label="Filter and sort" title="Filter and sort" aria-expanded={showFilters} class:active={showFilters || Boolean(directoryNameFilter.trim()) || directorySortMode !== "name"} onclick={() => { showFilters = !showFilters; }}><Filter size={18} /></button>
        <div class="view-toggle" role="group" aria-label="Directory view mode">
          <button
            class={`ghost compact-toggle ${directoryViewMode === "list" ? "active" : ""}`}
            onclick={() => onSetDirectoryViewMode("list")}
            aria-pressed={directoryViewMode === "list"}
            title="List view"
          >
            <List size={15} />
            List
          </button>
          <button
            class={`ghost compact-toggle ${directoryViewMode === "grid" ? "active" : ""}`}
            onclick={() => onSetDirectoryViewMode("grid")}
            aria-pressed={directoryViewMode === "grid"}
            title="Grid view"
          >
            <LayoutGrid size={15} />
            Grid
          </button>
        </div>
        <!-- Folder settings stay reachable at any depth, not only from the root list. -->
        <button
          class="ghost compact-toggle"
          data-testid={`folder-settings-${app.session.currentFolderId}`}
          aria-label="Folder settings"
          title="Folder settings"
          onclick={() => {
            const folderId = app.session.currentFolderId;
            if (folderId) onOpenFolderSettings(folderId);
          }}
        >
          <Settings size={18} />
        </button>
      </div>
      {#if app.ui.uploadProgressActive}
        <div class="upload-progress-wrap">
          <progress max="100" value={app.ui.uploadProgressPercent}></progress>
          <span class="item-meta">
            {app.ui.uploadProgressPercent}%{app.ui.uploadProgressRate ? ` · ${app.ui.uploadProgressRate}` : ""}
            {app.ui.uploadProgressEta ? ` · ETA ${app.ui.uploadProgressEta}` : ""}
          </span>
          <button class="ghost" onclick={onCancelTransfers}>Cancel</button>
        </div>
      {/if}
      {#if app.ui.uploadMessage}
        <div class="hint">{app.ui.uploadMessage}</div>
      {/if}
    {/if}

    {#if !app.session.currentFolderId}
      <ul class="list">
        {#if rootRows.length === 0}
          <li class="empty" data-testid="folder-root-empty-notice">
            {rootEmptyNotice ?? "No folders available."}
          </li>
        {:else}
          {#each rootRows as item (item.folderId)}
            <FileSystemListItem
              {item}
              isOpeningCachedFile={app.favorites.isOpeningCachedFile}
              isRemovingCachedFile={app.favorites.isRemovingCachedFile}
              isClearingCache={app.favorites.isClearingCache}
              {onOpenFolderRoot}
              {onOpenFolderSettings}
              onOpenCachedDirectory={onOpenCachedDirectory}
              onToggleFavorite={onToggleFavorite}
            />
          {/each}
        {/if}
      </ul>
      {#if localCopyRows.length}
        <button type="button" class="ghost" data-testid="local-copies-toggle"
          aria-expanded={showLocalCopies} onclick={() => { showLocalCopies = !showLocalCopies; }}>
          Local copies ({localCopyRows.length}) · {showLocalCopies ? "Hide" : "Show"}
        </button>
        {#if showLocalCopies}
          <p class="hint">Not shared by the connected peer. Local files and pending changes are preserved; automatic sync is unavailable.</p>
          <ul class="list" data-testid="local-copies-list">
            {#each localCopyRows as item (item.folderId)}
              <FileSystemListItem {item}
                isOpeningCachedFile={app.favorites.isOpeningCachedFile}
                isRemovingCachedFile={app.favorites.isRemovingCachedFile}
                isClearingCache={app.favorites.isClearingCache}
                {onOpenFolderRoot} {onOpenFolderSettings}
                onOpenCachedDirectory={onOpenCachedDirectory} />
            {/each}
          </ul>
        {/if}
      {/if}
    {:else}
      <div class="directory-progress-slot" aria-live="polite">
        {#if showDirectoryUpdating}
          <div class="directory-live-indicator">
            <span class="spinner" aria-hidden="true"></span>
            <span>Updating directory…</span>
          </div>
        {:else if directoryStatusText}
          <span class="directory-status-inline">{directoryStatusText}</span>
        {/if}
      </div>
      <ul class={`list ${directoryViewMode === "grid" ? "list-grid" : ""}`}>
        {#if directoryPlaceholderText}
          <li class="empty">{directoryPlaceholderText}</li>
        {:else}
          {#each entryRows as item (item.path)}
            <FileSystemListItem
              {item}
              isOpeningCachedFile={app.favorites.isOpeningCachedFile}
              isRemovingCachedFile={app.favorites.isRemovingCachedFile}
              isClearingCache={app.favorites.isClearingCache}
              onOpenDirectory={openDirectoryFromItem}
              onOpenCachedDirectory={onOpenCachedDirectory}
              onOpenCachedFile={onOpenCachedFile}
              onOpenCachedFileDirectory={onOpenCachedFileDirectory}
              onOpenOrDownloadFile={onOpenOrDownloadFile}
              onOpenVersions={onOpenVersions}
              onDownloadFile={onDownloadFile}
              onCancelDownload={onCancelDownload}
              onToggleFavorite={onToggleFavorite}
              viewMode={directoryViewMode}
            />
          {/each}
        {/if}
      </ul>

      {#if entryRows.length > 0}
        <div class="actions">
          <label>
            Files per page
            <input
              type="number"
              min="10"
              max="2000"
              value={directoryPageSize}
              oninput={(event) => {
                const next =
                  event.currentTarget instanceof HTMLInputElement
                    ? Number(event.currentTarget.value)
                    : Number.NaN;
                onSetDirectoryPageSize(next);
              }}
            />
          </label>
          <button
            class="ghost"
            onclick={() => onSetDirectoryPage(directoryPage - 1)}
            disabled={directoryPage <= 1}
          >
            Previous
          </button>
          <span class="item-meta">Page {directoryPage} of {directoryTotalPages}</span>
          <button
            class="ghost"
            onclick={() => onSetDirectoryPage(directoryPage + 1)}
            disabled={directoryPage >= directoryTotalPages}
          >
            Next
          </button>
        </div>
      {/if}

    {/if}
  {/if}
</Panel>

<style>
  .list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 0.15rem;
  }


  .directory-tools {
    display: grid;
    grid-template-columns: minmax(10rem, 1fr) minmax(8rem, 0.4fr);
    gap: 0.55rem;
    margin-bottom: 0.55rem;
  }

  .directory-tools label {
    display: grid;
    gap: 0.25rem;
    color: var(--text-secondary);
    font-size: 0.78rem;
  }

  @media (max-width: 520px) {
    .directory-tools {
      grid-template-columns: 1fr;
    }
  }

  .actions {
    display: flex;
    gap: 0.45rem;
    margin-top: 0.45rem;
    align-items: center;
    flex-wrap: wrap;
  }

  .view-toggle {
    display: inline-flex;
    gap: 0.15rem;
    padding: 0.2rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-muted);
    margin-left: auto;
  }

  .compact-toggle {
    min-height: 2rem;
    padding: 0.35rem 0.6rem;
    gap: 0.3rem;
  }

  .compact-toggle.active {
    background: var(--color-primary-soft);
    border-color: transparent;
    color: var(--color-primary-strong);
  }

  .list-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10.5rem, 1fr));
    gap: 0.45rem;
    border: none;
    background: transparent;
    overflow: visible;
  }

  .list-grid :global(.list-item) {
    grid-template-columns: minmax(0, 1fr) auto;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-soft);
    padding: 0.45rem;
    min-height: 6.2rem;
  }

  .list-grid :global(.item-actions) {
    align-self: start;
    padding-top: 0.1rem;
  }

  .list-grid :global(.item-title) {
    font-size: 0.95rem;
    line-height: 1.2;
    word-break: break-word;
  }

  .list-grid :global(.item-meta) {
    font-size: 0.78rem;
    line-height: 1.2;
  }

  @media (min-width: 900px) {
    .list-grid {
      grid-template-columns: repeat(auto-fill, minmax(12.5rem, 1fr));
    }
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .upload-input {
    display: none;
  }

  .upload-progress-wrap {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin-top: 0.35rem;
    max-width: 22rem;
  }

  .upload-progress-wrap progress {
    width: 100%;
  }

  .directory-progress-slot {
    display: flex;
    align-items: center;
    min-height: 2.25rem;
    height: 2.25rem;
    margin-bottom: 0.2rem;
  }

  .directory-status-inline {
    color: var(--text-secondary);
    font-size: 0.83rem;
  }

  .directory-live-indicator {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.6rem;
    border-radius: 0.6rem;
    background: color-mix(in srgb, var(--bg-surface) 86%, var(--color-secondary) 14%);
    color: var(--text-primary);
    font-size: 0.82rem;
    font-weight: 600;
  }

  .spinner {
    width: 0.72rem;
    height: 0.72rem;
    border-radius: 999px;
    border: 2px solid color-mix(in srgb, var(--color-secondary) 28%, transparent);
    border-top-color: var(--color-secondary);
    animation: spin 0.9s linear infinite;
  }

  @media (pointer: coarse) {
    .compact-toggle { min-height: 44px; }
  }

  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
</style>

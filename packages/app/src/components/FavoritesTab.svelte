<script lang="ts">
  import type { CachedFileRecord, FavoriteRecord } from "@syncpeer/core/browser";
  import { activeDownloadForFile, type AppState } from "../app/state.ts";
  import type { CachedFileItem, FavoriteItem } from "./FileSystemListItem.svelte";
  import FileSystemListItem from "./FileSystemListItem.svelte";
  import Panel from "./Panel.svelte";

  interface Props {
    app: AppState;
    onOpenDownloadedFilesPanel: () => void;
    onOpenFavorite: (favorite: Pick<FavoriteRecord, "folderId" | "path" | "kind">) => void;
    onOpenCachedFile: (folderId: string, path: string) => void;
    onOpenCachedFileDirectory: (folderId: string, path: string) => void;
    onOpenCachedDirectory: (folderId: string, path: string) => void;
    onRemoveCachedFile: (folderId: string, path: string) => void;
    onOpenOrDownloadFile: (folderId: string, path: string, name: string) => void;
    onDownloadFile: (folderId: string, path: string, name: string) => void;
    onCancelDownload: (folderId?: string, path?: string) => void;
    onRemoveFavorite: (favorite: FavoriteRecord) => void;
    onRetryFavorite: (favorite: { folderId: string; path: string }) => void;
    onResolveFavoriteConflict: (
      favorite: { folderId: string; path: string },
      resolution: "keep-local" | "keep-remote",
    ) => void;
    onClearAllCache: () => void;
    formatBytes: (value: number) => string;
    formatModified: (value: number) => string;
  }

  let {
    app,
    onOpenDownloadedFilesPanel,
    onOpenFavorite,
    onOpenCachedFile,
    onOpenCachedFileDirectory,
    onOpenCachedDirectory,
    onRemoveCachedFile,
    onOpenOrDownloadFile,
    onDownloadFile,
    onCancelDownload,
    onRemoveFavorite,
    onRetryFavorite,
    onResolveFavoriteConflict,
    onClearAllCache,
    formatBytes,
    formatModified,
  }: Props = $props();

  const downloadLabel = (folderId: string, path: string) => {
    const activeDownload = activeDownloadForFile(app, folderId, path);
    return activeDownload
      ? activeDownload.text || "Downloading..."
      : "Download";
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

  const formatRetryDelay = (remainingMs: number) => {
    const seconds = Math.ceil(remainingMs / 1000);
    if (seconds < 60) return `in ${seconds}s`;
    return `in ${Math.ceil(seconds / 60)}m`;
  };

  let favoriteRows = $derived.by(() =>
    app.favorites.items.map(
      (favorite): FavoriteItem => {
        const activeDownload = activeDownloadForFile(
          app,
          favorite.folderId,
          favorite.path,
        );
        const syncState = app.sync.favoriteSyncStates[`${favorite.folderId}:${favorite.path}`];
        const retryInMs = syncState ? syncState.nextAttemptMs - Date.now() : 0;
        return {
          kind: "favorite",
          key: favorite.key,
          folderId: favorite.folderId,
          name: favorite.name,
          path: favorite.path,
          favoriteKind: favorite.kind,
          connected: app.session.isConnected,
          isCached: app.favorites.cachedFileKeys.has(`${favorite.folderId}:${favorite.path}`),
          thumbnailPath: downloadedLocalPaths.get(`${favorite.folderId}:${favorite.path}`) ?? null,
          downloadLabel: downloadLabel(favorite.folderId, favorite.path),
          isDownloadingActive: Boolean(activeDownload),
          downloadProgressText: activeDownload?.text ?? "",
          downloadProgressPercent: activeDownload?.progressPercent ?? 0,
          syncPhase: syncState?.phase,
          syncMessage: syncState?.message ?? (app.favorites.pausedFolderIds.has(favorite.folderId)
            ? "Folder synchronization paused"
            : !app.session.isConnected ? "Waiting for peer connection"
            : app.localFolders.some(folder => folder.id === favorite.folderId && folder.browseOnly)
              ? "Local storage released; reconnect folder storage to sync"
              : favorite.kind === "folder" ? "Selected for recursive synchronization"
              : syncState?.phase === "synced" && app.favorites.cachedFileKeys.has(`${favorite.folderId}:${favorite.path}`)
                ? "Synchronized"
                : "Waiting for synchronization"),
          syncRetryText: retryInMs > 0 ? formatRetryDelay(retryInMs) : "",
        };
      },
    ),
  );

  let downloadedRows = $derived.by(() =>
    app.favorites.downloadedFiles.map(
      (file): CachedFileItem => ({
        kind: "cached-file",
        key: file.key,
        folderId: file.folderId,
        name: file.name,
        path: file.path,
        sizeText: formatBytes(file.sizeBytes),
        cachedAtText: formatModified(file.cachedAtMs),
        thumbnailPath: file.localPath ?? null,
        isStale: file.stale === true,
      }),
    ),
  );
</script>

<Panel title="Favorites">
  <div class="actions">
    <button
      class="ghost"
      onclick={onOpenDownloadedFilesPanel}
      disabled={app.favorites.isLoadingDownloadedFiles}
    >
      {app.favorites.isLoadingDownloadedFiles ? "Loading cached downloads..." : app.favorites.showDownloadedFiles ? "Hide cached downloads" : "Show cached downloads"}
    </button>
  </div>
  {#if !app.session.isConnected}
    <p class="empty">Connect to open favorites and sync folder state.</p>
  {/if}

  <ul class="list">
    {#if favoriteRows.length === 0}
      <li class="empty">No favorites yet. Tap a star on folders/files to add them.</li>
    {:else}
      {#each favoriteRows as item (item.key)}
        <FileSystemListItem
          {item}
          isOpeningCachedFile={app.favorites.isOpeningCachedFile}
          isRemovingCachedFile={app.favorites.isRemovingCachedFile}
          isClearingCache={app.favorites.isClearingCache}
          onOpenFavorite={onOpenFavorite}
          onOpenCachedFile={onOpenCachedFile}
          onOpenCachedFileDirectory={onOpenCachedFileDirectory}
          onOpenCachedDirectory={onOpenCachedDirectory}
          onRemoveCachedFile={onRemoveCachedFile}
          onOpenOrDownloadFile={onOpenOrDownloadFile}
          onDownloadFile={onDownloadFile}
          onCancelDownload={onCancelDownload}
          onRemoveFavorite={onRemoveFavorite}
          onRetryFavorite={onRetryFavorite}
          onResolveFavoriteConflict={onResolveFavoriteConflict}
          isRetryingFavorite={app.sync.isRetryingFavorite}
          isResolvingFavorite={app.sync.isResolvingFavorite}
        />
      {/each}
    {/if}
  </ul>

  {#if app.favorites.showDownloadedFiles}
    <div class="heading-row">
      <h3 class="heading">Cached downloads</h3>
      <button
        class="ghost"
        onclick={onClearAllCache}
        disabled={app.favorites.isClearingCache || app.favorites.isRemovingCachedFile}
      >
        {app.favorites.isClearingCache ? "Clearing..." : "Clear downloaded cache"}
      </button>
    </div>
    <ul class="list">
      {#if downloadedRows.length === 0}
        <li class="empty">No downloaded files in local cache yet.</li>
      {:else}
        {#each downloadedRows as item (item.key)}
          <FileSystemListItem
            {item}
            isOpeningCachedFile={app.favorites.isOpeningCachedFile}
            isRemovingCachedFile={app.favorites.isRemovingCachedFile}
            isClearingCache={app.favorites.isClearingCache}
            onOpenCachedFile={onOpenCachedFile}
            onOpenCachedFileDirectory={onOpenCachedFileDirectory}
            onOpenOrDownloadFile={onOpenOrDownloadFile}
            onRemoveCachedFile={onRemoveCachedFile}
          />
        {/each}
      {/if}
    </ul>
  {/if}
</Panel>

<style>
  .actions {
    display: flex;
    gap: 0.45rem;
    margin-bottom: 0.45rem;
    flex-wrap: wrap;
  }

  .heading-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin: 0.6rem 0 0.45rem;
    flex-wrap: wrap;
  }
</style>

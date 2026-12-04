import assert from "node:assert/strict";
import test from "node:test";
import { remoteFavoriteNeedsDownload } from "../packages/app/src/app/favoriteSyncPolicies.ts";
import { createInitialState } from "../packages/app/src/app/state.ts";
import { createDirectoryActions } from "../packages/app/src/app/directoryActions.ts";
import { createStarredActions } from "../packages/app/src/app/starredActions.ts";
import { folderSyncStatus, syncOverview } from "../packages/app/src/lib/folderSyncStatus.ts";
import type { FavoriteSyncSummary } from "../packages/core/src/sync/documentFavoriteState.ts";

test("keeps experimental PIM synchronization disabled by default", () => {
  assert.equal(createInitialState(null).pim.enabled, false);
});

test("detects a remote favorite update from persisted cache metadata", () => {
  assert.equal(
    remoteFavoriteNeedsDownload(
      { sizeBytes: 12, modifiedMs: 200 },
      undefined,
      { sizeBytes: 12, modifiedMs: 100 },
    ),
    true,
  );
});

test("uses the live sync baseline before persisted cache metadata", () => {
  assert.equal(
    remoteFavoriteNeedsDownload(
      { sizeBytes: 12, modifiedMs: 200 },
      { lastRemoteSizeBytes: 12, lastRemoteModifiedMs: 200 },
      { sizeBytes: 8, modifiedMs: 100 },
    ),
    false,
  );
  assert.equal(
    remoteFavoriteNeedsDownload(
      { sizeBytes: 13, modifiedMs: 200 },
      { lastRemoteSizeBytes: 12, lastRemoteModifiedMs: 200 },
      undefined,
    ),
    true,
  );
});

test("does not invent a remote change without a comparable baseline", () => {
  assert.equal(
    remoteFavoriteNeedsDownload(
      { sizeBytes: 12, modifiedMs: 200 },
      undefined,
      { sizeBytes: 12 },
    ),
    false,
  );
});

test("marking an uncached file favorite immediately downloads it", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  const content = new TextEncoder().encode("favorite content\n");
  const events: string[] = [];
  let cachedBytes: Uint8Array | undefined;
  const remoteFs = {
    readDir: async () => [{
      name: "favorite.txt",
      path: "favorite.txt",
      type: "file" as const,
      size: content.length,
      modifiedMs: 10,
    }],
    readFileFully: async () => {
      events.push("download");
      return content;
    },
  } as unknown as NonNullable<typeof state.session.remoteFs>;
  state.session.remoteFs = remoteFs;
  const client = {
    upsertFavorite: async (favorite: unknown) => {
      events.push("favorite");
      return [favorite];
    },
    getCachedStatuses: async () => [{ path: "favorite.txt", available: false }],
    listCachedFiles: async () => [],
    cacheFile: async (_folderId: string, _path: string, _name: string, bytes: Uint8Array) => {
      cachedBytes = bytes;
      events.push("cached");
    },
  } as unknown as Parameters<typeof createDirectoryActions>[0]["client"];
  const transfers = {
    begin: async () => undefined,
    update: () => undefined,
    finish: async () => undefined,
  } as unknown as Parameters<typeof createStarredActions>[0]["transfers"];
  const starred = createStarredActions({ state, client, transfers });
  const actions = createDirectoryActions({
    state,
    client,
    sessionStore: {} as Parameters<typeof createDirectoryActions>[0]["sessionStore"],
    refreshActiveView: async () => undefined,
    syncStarredFiles: starred.syncStarredFiles,
  });

  await actions.toggleFavorite("fixture-folder", "favorite.txt", "favorite.txt", "file");

  assert.deepEqual(events, ["favorite", "download", "cached"]);
  assert.deepEqual(cachedBytes, content);
  assert.equal(state.favorites.items.length, 1);
  assert.equal(state.favorites.cachedFileKeys.has("fixture-folder:favorite.txt"), true);
});

test("desktop whole-folder sync downloads content without any favorite", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [];
  state.favorites.wholeFolderSyncIds = new Set(["fixture-folder"]);
  const events: string[] = [];
  state.session.remoteFs = {
    readDir: async (_folderId: string, path: string) => path === ""
      ? [{ name: "whole.txt", path: "whole.txt", type: "file" as const, size: 4, modifiedMs: 10 }]
      : [],
    readFileFully: async () => { events.push("download"); return Uint8Array.of(1, 2, 3, 4); },
  } as unknown as NonNullable<typeof state.session.remoteFs>;
  const client = {
    listCachedFiles: async () => [],
    cacheFile: async () => { events.push("cache"); },
  } as unknown as Parameters<typeof createStarredActions>[0]["client"];
  const starred = createStarredActions({
    state, client,
    transfers: { begin: async () => undefined, update: () => undefined, finish: async () => undefined } as unknown as Parameters<typeof createStarredActions>[0]["transfers"],
  });

  await starred.syncStarredFiles();

  assert.deepEqual(events, ["download", "cache"]);
  assert.equal(state.sync.folderSummaries["fixture-folder"]?.phase, "synced");
  assert.equal(state.sync.folderSummaries["fixture-folder"]?.pending, 0);
  assert.equal(state.sync.folderSummaries["fixture-folder"]?.problems, 0);
});

test("desktop sync marks a folder that needs attention", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [{ key: "file:favorite.txt", folderId: "folder",
    path: "favorite.txt", name: "favorite.txt", kind: "file" }];
  state.session.remoteFs = {
    readDir: async () => [{ name: "favorite.txt", path: "favorite.txt", type: "file", size: 4, modifiedMs: 10 }],
  } as unknown as NonNullable<typeof state.session.remoteFs>;
  const client = {
    listCachedFiles: async () => [{ key: "folder:favorite.txt", folderId: "folder",
      path: "favorite.txt", name: "favorite.txt", sizeBytes: 4, cachedAtMs: 10,
      syncBaselineRequired: true }],
  } as unknown as Parameters<typeof createStarredActions>[0]["client"];
  const starred = createStarredActions({
    state, client,
    transfers: { begin: async () => undefined, update: () => undefined, finish: async () => undefined } as unknown as Parameters<typeof createStarredActions>[0]["transfers"],
  });

  await starred.syncStarredFiles();

  assert.equal(state.sync.folderSummaries.folder?.phase, "attention");
  assert.equal(state.sync.folderSummaries.folder?.problems, 1);
  assert.match(state.ui.recentError ?? "", /verified remote baseline/i);
});

test("uses native cached digests to accept remote-only updates without reading unchanged local content", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [{ key: "file:favorite.txt", folderId: "fixture-folder", path: "favorite.txt", name: "favorite.txt", kind: "file" }];
  state.sync.starredFileSyncState["fixture-folder:favorite.txt"] = {
    lastLocalHash: "same-hash",
    lastRemoteModifiedMs: 10,
    lastRemoteSizeBytes: 4,
    lastSyncAtMs: 10,
    lastDirection: "baseline",
  };
  let remoteModifiedMs = 10;
  const events: string[] = [];
  state.session.remoteFs = {
    readDir: async () => [{ name: "favorite.txt", path: "favorite.txt", type: "file", size: 4, modifiedMs: remoteModifiedMs }],
    readFileFully: async () => { events.push("download"); return Uint8Array.of(1, 2, 3, 4); },
  } as unknown as NonNullable<typeof state.session.remoteFs>;
  const client = {
    listCachedFiles: async () => [{
      key: "fixture-folder:favorite.txt", folderId: "fixture-folder", path: "favorite.txt", name: "favorite.txt",
      sizeBytes: 4, cachedAtMs: 10, syncBaselineRequired: true,
      syncBaseline: { hash: "same-hash", sizeBytes: 4, modifiedMs: 10 },
    }],
    digestCachedFiles: async () => [{ folderId: "fixture-folder", path: "favorite.txt", hash: "same-hash" }],
    readBinaryFile: async () => { throw new Error("unchanged content should stay native"); },
    cacheFile: async () => { events.push("cache"); },
  } as unknown as Parameters<typeof createStarredActions>[0]["client"];
  const starred = createStarredActions({
    state,
    client,
    transfers: { begin: async () => undefined, update: () => undefined, finish: async () => undefined } as unknown as Parameters<typeof createStarredActions>[0]["transfers"],
  });

  await starred.syncStarredFiles();
  assert.equal(state.sync.starredFileSyncState["fixture-folder:favorite.txt"].lastLocalHash, "same-hash");
  remoteModifiedMs = 20;
  await starred.syncStarredFiles();
  assert.deepEqual(events, ["download", "cache"]);
});

test("preserves a cached file when its remote baseline is unverified", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [{ key: "file:favorite.txt", folderId: "fixture-folder", path: "favorite.txt", name: "favorite.txt", kind: "file" }];
  let downloads = 0;
  state.session.remoteFs = {
    readDir: async () => [{ name: "favorite.txt", path: "favorite.txt", type: "file", size: 4, modifiedMs: 20 }],
    readFileFully: async () => { downloads++; return Uint8Array.of(5, 6, 7, 8); },
  } as unknown as NonNullable<typeof state.session.remoteFs>;
  const client = {
    listCachedFiles: async () => [{ key: "fixture-folder:favorite.txt", folderId: "fixture-folder",
      path: "favorite.txt", name: "favorite.txt", localPath: "/synthetic/favorite.txt",
      sizeBytes: 4, modifiedMs: 10, cachedAtMs: 10 }],
    readBinaryFile: async () => Uint8Array.of(1, 2, 3, 4),
  } as unknown as Parameters<typeof createStarredActions>[0]["client"];
  const starred = createStarredActions({ state, client,
    transfers: { begin: async () => undefined, update: () => undefined, finish: async () => undefined } as unknown as Parameters<typeof createStarredActions>[0]["transfers"],
  });

  await starred.syncStarredFiles();
  assert.equal(downloads, 0, "An unverified local copy must never be overwritten automatically");
  assert.match(state.ui.recentError ?? "", /changed|conflict|verified/i);
});

test("reads changed SAF-backed favorites through the native cache boundary before upload", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [{ key: "file:favorite.txt", folderId: "fixture-folder", path: "favorite.txt", name: "favorite.txt", kind: "file" }];
  state.sync.starredFileSyncState["fixture-folder:favorite.txt"] = {
    lastLocalHash: "old-hash",
    lastRemoteModifiedMs: 10,
    lastRemoteSizeBytes: 4,
    lastSyncAtMs: 10,
    lastDirection: "baseline",
  };
  const events: string[] = [];
  state.session.remoteFs = {
    readDir: async () => [{ name: "favorite.txt", path: "favorite.txt", type: "file", size: 4, modifiedMs: 10 }],
    writeFileFully: async () => { events.push("upload"); },
  } as unknown as NonNullable<typeof state.session.remoteFs>;
  const client = {
    listCachedFiles: async () => [{
      key: "fixture-folder:favorite.txt", folderId: "fixture-folder", path: "favorite.txt", name: "favorite.txt",
      sizeBytes: 4, cachedAtMs: 10,
    }],
    digestCachedFiles: async () => [{ folderId: "fixture-folder", path: "favorite.txt", hash: "new-hash" }],
    readCachedFile: async () => { events.push("read"); return new Uint8Array([1, 2, 3, 4]); },
    cacheFile: async () => { events.push("acknowledge"); },
  } as unknown as Parameters<typeof createStarredActions>[0]["client"];
  const starred = createStarredActions({
    state,
    client,
    transfers: { begin: async () => undefined, update: () => undefined, finish: async () => undefined } as unknown as Parameters<typeof createStarredActions>[0]["transfers"],
  });

  await starred.syncStarredFiles();
  assert.deepEqual(events, ["read", "upload", "acknowledge"]);
});

test("Android service-owned favorites never start a competing WebView transfer", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [{ key: "file:keepass.kdbx", folderId: "folder", path: "keepass.kdbx",
    name: "keepass.kdbx", kind: "file" }];
  const events: string[] = [];
  state.session.remoteFs = { readDir: async () => { events.push("readDir"); return []; } } as never;
  const starred = createStarredActions({
    state,
    androidServiceOwned: true,
    client: { listCachedFiles: async () => { events.push("listCachedFiles"); return []; } } as never,
    transfers: { begin: async () => { events.push("transferBegin"); },
      update: () => {}, finish: async () => {} } as never,
  });
  await starred.syncStarredFiles();
  assert.deepEqual(events, [], "Only the native service may synchronize Android favorites.");
  assert.equal(state.sync.isSyncingStarredFiles, false);
});

test("Android retry and conflict-resolution actions delegate without a second WebView sync", async () => {
  const state = createInitialState(null);
  state.ui.isAppVisible = true;
  state.session.isConnected = true;
  state.favorites.items = [{ key: "file:keepass.kdbx", folderId: "folder", path: "keepass.kdbx",
    name: "keepass.kdbx", kind: "file" }];
  const calls: string[] = [];
  state.session.remoteFs = { readDir: async () => { calls.push("unexpected-ui-read"); return []; } } as never;
  const actions = createStarredActions({ state, androidServiceOwned: true,
    client: {
      retryFavoriteSync: async () => { calls.push("native-retry"); },
      resolveFavoriteConflict: async () => { calls.push("native-resolution"); },
      listFavoriteSyncStates: async () => { calls.push("native-status"); return []; },
      listCachedFiles: async () => { calls.push("unexpected-ui-cache"); return []; },
    } as never,
    transfers: { begin: async () => { calls.push("unexpected-ui-transfer"); },
      update: () => {}, finish: async () => {} } as never,
  });
  await actions.retryFavorite({ folderId: "folder", path: "keepass.kdbx" });
  await actions.resolveFavoriteConflict({ folderId: "folder", path: "keepass.kdbx" }, "keep-remote");
  assert.deepEqual(calls, ["native-retry", "native-status", "native-resolution", "native-status"]);
  assert.equal(state.sync.isSyncingStarredFiles, false);
});

const summary = (overrides: Partial<FavoriteSyncSummary> = {}): FavoriteSyncSummary =>
  ({ phase: "synced", pending: 0, problems: 0, checkedAtMs: 1000, ...overrides });
const connectedFolder = { paused: false, locked: false, connected: true };

test("labels every folder sync state for the folder list", () => {
  assert.deepEqual(folderSyncStatus(undefined, connectedFolder), { label: "Not checked yet", tone: "muted" });
  assert.deepEqual(folderSyncStatus(summary(), connectedFolder), { label: "Up to date", tone: "success" });
  assert.deepEqual(folderSyncStatus(summary({ pending: 12 }), connectedFolder),
    { label: "12 to sync", tone: "active" });
  assert.deepEqual(folderSyncStatus(summary({ phase: "syncing", pending: 12 }), connectedFolder),
    { label: "Syncing · 12 left", tone: "active" });
  assert.deepEqual(folderSyncStatus(summary({ problems: 2, phase: "attention" }), connectedFolder),
    { label: "2 need attention", tone: "attention" });
  assert.deepEqual(folderSyncStatus(summary({ problems: 1, phase: "attention" }), connectedFolder),
    { label: "1 needs attention", tone: "attention" });
  assert.deepEqual(folderSyncStatus(summary({ phase: "attention" }), connectedFolder),
    { label: "Needs attention", tone: "attention" });
  assert.deepEqual(folderSyncStatus(summary({ phase: "waiting" }), connectedFolder),
    { label: "Waiting for peer", tone: "muted" });
  assert.deepEqual(folderSyncStatus(summary({ phase: "checking" }), connectedFolder),
    { label: "Not checked yet", tone: "muted" });
  assert.deepEqual(folderSyncStatus(summary(), { ...connectedFolder, paused: true }),
    { label: "Paused", tone: "muted" });
  assert.deepEqual(folderSyncStatus(summary(), { ...connectedFolder, locked: true }),
    { label: "Not checked yet", tone: "muted" });
  assert.deepEqual(folderSyncStatus(summary(), { ...connectedFolder, connected: false }),
    { label: "Waiting for peer", tone: "muted" });
});

test("shows a busy-only sync overview in the header", () => {
  assert.equal(syncOverview({}, null), null);
  assert.equal(syncOverview({ a: summary(), b: summary() }, null), null);
  assert.deepEqual(syncOverview({ a: summary({ phase: "syncing", pending: 10 }),
    b: summary({ phase: "syncing", pending: 5 }) }, null),
    { text: "Syncing 2 folders · 15 files left", percent: null, tone: "active" });
  assert.deepEqual(syncOverview({ a: summary({ pending: 1 }) }, null),
    { text: "Syncing 1 folder · 1 file left", percent: null, tone: "active" });
  assert.deepEqual(syncOverview({ a: summary({ phase: "attention", problems: 2 }) }, null),
    { text: "2 files need attention", percent: null, tone: "attention" });
  assert.deepEqual(syncOverview({ a: summary({ phase: "attention", problems: 1 }) }, null),
    { text: "1 file needs attention", percent: null, tone: "attention" });
  assert.deepEqual(syncOverview({ a: summary({ phase: "waiting" }) }, null),
    { text: "1 folder is waiting for a peer", percent: null, tone: "muted" });
  assert.deepEqual(syncOverview({ a: summary({ phase: "waiting" }), b: summary({ phase: "waiting" }) }, null),
    { text: "2 folders are waiting for a peer", percent: null, tone: "muted" });
  assert.deepEqual(syncOverview({ a: summary({ phase: "syncing", pending: 4 }) },
    { label: "2 downloads: 40%", percent: 40 }),
    { text: "2 downloads: 40%", percent: 40, tone: "active" });
});

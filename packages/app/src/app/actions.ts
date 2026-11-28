import {
  type SyncpeerBrowserClient,
  type SyncpeerSessionStore,
} from "@syncpeer/core/browser";
import { getAppBuildInfo } from "../lib/appInfo.ts";
import {
  cacheFileKeyExists,
  favoriteEntryKey,
  formatBytes,
  formatModified,
  isSavedDeviceConnected,
  withdrawnLocalFolderEntries,
  rootFolderEntries,
  persistState,
  type AppState,
} from "./state.ts";
import { restoreOfflineSnapshot } from "./syncPolicies.ts";
import { createConnectionActions } from "./connectionActions.ts";
import { createDirectoryActions } from "./directoryActions.ts";
import { createDeviceActions } from "./deviceActions.ts";
import { createFileActions } from "./fileActions.ts";
import { createPageActions } from "./pageActions.ts";
import { createStarredActions } from "./starredActions.ts";
import type { SessionLogFilePort } from "./sessionLogs.ts";
import type { TransferRuntime } from "./transferRuntime.ts";
import { clearDirectoryView } from "./actionSupport.ts";

export const createAppActions = (args: {
  readonly state: AppState;
  readonly client: SyncpeerBrowserClient;
  readonly sessionStore: SyncpeerSessionStore;
  readonly transfers: TransferRuntime;
  readonly savePasswords?: (values: Record<string, string>) => Promise<void>;
  readonly logFile?: SessionLogFilePort;
}) => {
  const { state, client, sessionStore, transfers } = args;
  const appInfo = getAppBuildInfo();
  const starred = createStarredActions({ state, client, transfers,
    androidServiceOwned: appInfo.runtimeSurface === "android-ui" });
  const connection = createConnectionActions({
    state,
    client,
    sessionStore,
    transfers,
    syncStarredFiles: starred.syncStarredFiles,
    loadFavoriteSyncStates: starred.loadFavoriteSyncStates,
    appInfo,
    logFile: args.logFile,
  });
  const directory = createDirectoryActions({
    state,
    client,
    sessionStore,
    refreshActiveView: connection.refreshActiveView,
    syncStarredFiles: starred.syncStarredFiles,
  });
  const files = createFileActions({
    state,
    client,
    sessionStore,
    transfers,
    ensureConnectedForTransfer: connection.ensureConnectedForTransfer,
    openCachedFile: directory.openCachedFile,
  });
  const devices = createDeviceActions({
    savePasswords: args.savePasswords,
    state,
    client,
    sessionStore,
    refreshOverview: connection.refreshOverview,
    refreshActiveView: connection.refreshActiveView,
    refreshCurrentDeviceId: connection.refreshCurrentDeviceId,
    connectToDevice: connection.connect,
    discoverLocalDevices: connection.discoverLocalDevices,
    disconnectPeer: connection.disconnect,
    onConfiguredPeersChanged: connection.scheduleConnectionSettingsApply,
  });
  const page = createPageActions({
    state,
    sessionStore,
    discoverLocalDevices: connection.discoverLocalDevices,
    connect: connection.connect,
  });

  return {
    ...connection,
    ...directory,
    ...files,
    ...devices,
    ...page,
    starredSync: starred.syncStarredFiles,
    loadFavoriteSyncStates: starred.loadFavoriteSyncStates,
    retryFavorite: starred.retryFavorite,
    resolveFavoriteConflict: starred.resolveFavoriteConflict,
    persist: () => persistState(state),
    restoreOfflineSnapshot: (deviceId?: string, reason?: string) =>
      restoreOfflineSnapshot(state, clearDirectoryView, deviceId, reason),
  };
};

export type AppActions = ReturnType<typeof createAppActions>;

export {
  cacheFileKeyExists,
  favoriteEntryKey,
  formatBytes,
  formatModified,
  isSavedDeviceConnected,
  withdrawnLocalFolderEntries,
  rootFolderEntries,
};

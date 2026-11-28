import {
  FOLDER_PASSWORD_SCOPE_SEPARATOR,
  folderPasswordScopedKey,
  getDefaultDiscoveryServer,
  isValidSyncthingDeviceId,
  normalizeDeviceId,
  observePeer,
  sameDeviceId,
  type SyncpeerBrowserClient,
  type SyncpeerSessionStore,
} from "@syncpeer/core/browser";
import { reportActionError } from "./actionErrors.ts";
import {
  activeFolderPasswordScopeDeviceId,
  activeFolderPasswords,
  type advertisedDevices,
  type advertisedFolders,
  applySessionState,
  connectionDetails,
  pushSessionLog,
  type AppState,
} from "./state.ts";
import {
  clearDirectoryView,
  copyText,
  loadDirectorySideEffects,
  saveCurrentOfflineState,
} from "./actionSupport.ts";
import { restoreOfflineSnapshot, setRemoteApprovalPending } from "./syncPolicies.ts";
import { suggestedClientName } from "./suggestedNames.ts";
import { directTcpEndpointForPeer, preferredConnectionForDevice, suggestedSavedDeviceName, upsertSavedDevice } from "./devicePolicies.ts";

type DeviceActionArgs = {
  readonly state: AppState;
  readonly client: SyncpeerBrowserClient;
  readonly sessionStore: SyncpeerSessionStore;
  readonly refreshOverview: () => Promise<void>;
  readonly refreshActiveView: () => Promise<void>;
  readonly refreshCurrentDeviceId: () => Promise<void>;
  readonly connectToDevice: (deviceId: string) => Promise<void>;
  readonly discoverLocalDevices: (options?: { timeoutMs?: number }) => Promise<void>;
  readonly disconnectPeer?: () => Promise<void>;
  readonly savePasswords?: (values: Record<string, string>) => Promise<void>;
  readonly onConfiguredPeersChanged?: () => void;
};

class DeviceActionsRuntime {
  constructor(
    private readonly state: AppState,
    private readonly client: SyncpeerBrowserClient,
    private readonly sessionStore: SyncpeerSessionStore,
    private readonly refreshOverview: () => Promise<void>,
    private readonly refreshActiveView: () => Promise<void>,
    private readonly refreshCurrentDeviceId: () => Promise<void>,
    private readonly connectToDevice: (deviceId: string) => Promise<void>,
    private readonly discoverLocalDevices: (options?: { timeoutMs?: number }) => Promise<void>,
    private readonly disconnectPeer?: () => Promise<void>,
    private readonly savePasswords?: (values: Record<string, string>) => Promise<void>,
    private readonly onConfiguredPeersChanged?: () => void,
  ) {}

  private passwordChanges: Promise<void> = Promise.resolve();
  private updateFolderPasswordDraft = (folderId: string, password: string) => {
    this.state.passwords.drafts = {
      ...this.state.passwords.drafts,
      [folderId]: password,
    };
  };

  private changeFolderPassword = (folderId: string, password: string) => {
    const scope = activeFolderPasswordScopeDeviceId(this.state);
    const scopedKey = folderPasswordScopedKey(scope, folderId);
    const statusKey = `${scope}:${folderId}`;
    this.state.passwords.unlockStatusByFolder = {
      ...this.state.passwords.unlockStatusByFolder,
      [statusKey]: { phase: password ? "unlocking" : "waiting-for-peer", message: "" },
    };
    // Serialize rapid retries. Never persist a candidate password before the
    // authenticated BEP session has verified it against the folder token.
    const task = this.passwordChanges.then(async () => {
      const original = { ...this.state.passwords.saved };
      const next = { ...original };
      delete next[folderId];
      if (scopedKey) delete next[scopedKey];
      const needsVerification = Boolean(password && password !== activeFolderPasswords(this.state)[folderId]);
      if (password) next[scopedKey || folderId] = password;
      const verified = activeFolderPasswords({ ...this.state,
        passwords: { ...this.state.passwords, saved: next },
      });
      try {
        if (!this.savePasswords) throw new Error("Protected credential storage is unavailable.");
        if (needsVerification && !this.state.session.isConnected) {
          this.state.passwords.unlockStatusByFolder[statusKey] = {
            phase: "waiting-for-peer", message: "Connect to the peer to verify this password before saving it.",
          };
          return;
        }
        if (needsVerification) {
          // The trial is performed and rolled back inside the already-open
          // authenticated session. No background handoff or peer dial occurs.
          await this.client.verifyFolderPassword(folderId, verified);
        }
        await this.savePasswords(next);
        this.state.passwords.saved = next;
        if (!password) this.state.passwords.drafts = { ...this.state.passwords.drafts, [folderId]: "" };
        await this.sessionStore.actions.setFolderPasswords(activeFolderPasswords(this.state));
        // This is an in-place metadata refresh; no peer disconnect is needed.
        if (this.state.session.isConnected) {
          try {
            await this.sessionStore.actions.refreshOverview(connectionDetails(this.state));
            applySessionState(this.state, this.sessionStore.getState());
            saveCurrentOfflineState(this.state, scope);
          } catch (error) {
            pushSessionLog(this.state, "warning", "folder_password.overview.retry",
              "Credential was updated; folder metadata will refresh on the next connection.",
              { category: error instanceof Error ? error.name : "other" });
          }
        }
        this.state.passwords.unlockStatusByFolder[statusKey] = {
          phase: password && this.state.session.isConnected ? "unlocked" : "waiting-for-peer", message: "",
        };
        if (password && this.state.session.currentFolderId === folderId && this.state.session.isConnected) {
          await this.sessionStore.actions.reloadCurrentDirectory(connectionDetails(this.state))
            .then(() => {
              applySessionState(this.state, this.sessionStore.getState());
              return loadDirectorySideEffects(this.state, this.client);
            }).catch(() => undefined);
        }
      } catch (error) {
        this.state.passwords.unlockStatusByFolder[statusKey] = {
          phase: "error", message: error instanceof Error ? error.message : String(error),
        };
        reportActionError(this.state, "folder_password.save.failed", error, { folderId });
        throw error;
      }
    });
    this.passwordChanges = task.then(() => undefined, () => undefined);
    return task;
  };

  private addSavedDevice = () => {
    if (this.state.ui.storageUnavailable) {
      this.state.ui.recentError =
        "Encrypted local storage is unavailable. Recover the vault before adding a peer.";
      pushSessionLog(this.state, "warning", "peer.add.blocked_local_storage",
        "The discovered peer was not saved because encrypted peer settings cannot be opened.");
      return;
    }
    const normalized = normalizeDeviceId(this.state.devices.newSavedDeviceId);
    if (!normalized) {
      this.state.ui.recentError = "Device ID is required.";
      return;
    }
    if (!isValidSyncthingDeviceId(normalized)) {
      this.state.ui.recentError =
        "Device ID looks invalid. Expected 52 or 56 base32 chars (A-Z, 2-7), usually shown as grouped with dashes.";
      return;
    }
    const customName = this.state.devices.newSavedDeviceCustomName.trim();
    upsertSavedDevice(this.state, normalized, customName || suggestedSavedDeviceName(this.state, normalized), {
      customName: customName !== "",
      isIntroducer: this.state.devices.newSavedDeviceIsIntroducer,
    });
    this.state.devices.selectedSavedDeviceId = normalized;
    Object.assign(this.state.connection, preferredConnectionForDevice(this.state.connection, normalized));
    this.state.devices.newSavedDeviceId = "";
    this.state.devices.newSavedDeviceCustomName = "";
    this.state.devices.newSavedDeviceIsIntroducer = false;
    this.state.ui.recentError = null;
    this.state.devices.peerDiscovery = observePeer(this.state.devices.peerDiscovery, normalized,
      { kind: "manual", lastSeenAtMs: Date.now() });
    pushSessionLog(this.state, "info", "peer.added", "Peer saved locally; attempting first authenticated connection.", { peerId: normalized });
    void this.connectToDevice(normalized).catch(error =>
      reportActionError(this.state, "device.add.failed", error));
  };

  private editSavedDeviceName = (deviceId: string) => {
    const normalized = normalizeDeviceId(deviceId);
    if (!normalized) return;
    const initial = suggestedSavedDeviceName(this.state, normalized);
    const updated =
      typeof window !== "undefined"
        ? window.prompt("Edit device name:", initial)
        : initial;
    if (updated === null) return;
    if (!updated.trim()) {
      this.state.ui.recentError = "Device name cannot be empty.";
      return;
    }
    upsertSavedDevice(this.state, normalized, updated.trim(), { customName: true });
    this.state.ui.recentError = null;
  };

  private useSavedDevice = (deviceId: string) => {
    const normalized = normalizeDeviceId(deviceId);
    if (!normalized || !isValidSyncthingDeviceId(normalized)) return;
    if (!this.state.devices.savedDevices.some(device => sameDeviceId(device.id, normalized))) {
      // Add peer explicitly, regardless of which discovery source found it.
      if (!this.state.devices.peerDiscovery[normalized] &&
        !this.state.devices.lanDiscoveryByDeviceId[normalized]) return;
      upsertSavedDevice(this.state, normalized, suggestedSavedDeviceName(this.state, normalized));
      this.state.devices.peerDiscovery = observePeer(this.state.devices.peerDiscovery, normalized,
        { kind: "manual", lastSeenAtMs: Date.now() });
    }
    // The same peer may be selected repeatedly while a native connect is
    // pending. Do not repeatedly restore folders or enqueue another connect:
    // doing so hid the original progress and thrashed offline snapshots.
    const alreadyActive = sameDeviceId(
      this.state.session.activeConnectDeviceId || this.state.session.remoteDevice?.id ||
        this.state.connection.remoteId, normalized);
    if (alreadyActive && (this.state.session.isConnecting || this.state.session.isConnected)) {
      this.state.devices.selectedSavedDeviceId = normalized;
      return;
    }
    this.state.devices.selectedSavedDeviceId = normalized;
    Object.assign(this.state.connection, preferredConnectionForDevice(this.state.connection, normalized));
    if (!this.state.session.isConnected) {
      restoreOfflineSnapshot(this.state, clearDirectoryView, normalized, "use_saved_device");
    }
    // Use is an explicit connect intent, even if an earlier attempt is pending.
    void this.connectToDevice(normalized).catch(error => {
      reportActionError(this.state, "device.use.failed", error);
    });
  };

  /** One-click direct TCP for an existing peer. Discovery is used only to
   * look up an address if none was remembered; the actual dial is direct TCP.
   */
  private connectSavedDeviceDirectTcp = async (deviceId: string) => {
    const id = normalizeDeviceId(deviceId);
    if (!id || !this.state.devices.savedDevices.some(peer => sameDeviceId(peer.id, id)) ||
        this.state.devices.directTcpPreparingDeviceId) return;
    this.state.devices.directTcpPreparingDeviceId = id;
    this.state.devices.directTcpNotice = "";
    try {
      let endpoint = directTcpEndpointForPeer(this.state, id);
      if (!endpoint) {
        // Scan for this peer's own authenticated device ID, never use an
        // anonymous LAN endpoint or another peer's saved host.
        await this.discoverLocalDevices({ timeoutMs: 2000 });
        endpoint = directTcpEndpointForPeer(this.state, id);
      }
      this.state.devices.selectedSavedDeviceId = id;
      Object.assign(this.state.connection, {
        remoteId: id,
        discoveryMode: "direct" as const,
        quicOnly: false,
        host: endpoint?.host ?? "",
        port: endpoint?.port ?? 22000,
      });
      if (!endpoint) {
        this.state.devices.directTcpNotice =
          "No recent LAN IPv4 address for this peer. Enter its host below; its device ID is already selected.";
        return;
      }
      this.state.ui.recentError = null;
      if (!this.state.session.isConnected) {
        restoreOfflineSnapshot(this.state, clearDirectoryView, id, "direct_tcp");
      }
      await this.connectToDevice(id);
    } catch (error) {
      reportActionError(this.state, "device.direct_tcp.failed", error);
    } finally {
      this.state.devices.directTcpPreparingDeviceId = "";
    }
  };

  private setSavedDeviceIntroducer = (deviceId: string, isIntroducer: boolean) => {
    upsertSavedDevice(this.state, deviceId, suggestedSavedDeviceName(this.state, deviceId), {
      customName:
        this.state.devices.savedDevices.find((item) => sameDeviceId(item.id, deviceId))
          ?.customName ?? false,
      isIntroducer,
    });
  };

  private removeSavedDevice = (deviceId: string) => {
    const normalized = normalizeDeviceId(deviceId);
    const active = sameDeviceId(this.state.session.remoteDevice?.id ||
      this.state.session.activeConnectDeviceId || this.state.connection.remoteId, normalized);
    setRemoteApprovalPending(this.state, normalized, false);
    if (sameDeviceId(this.state.approvals.pendingApprovalPromptDeviceId, normalized)) {
      this.state.approvals.pendingApprovalPromptDeviceId = "";
    }
    this.state.devices.savedDevices = this.state.devices.savedDevices.filter(
      (item) => !sameDeviceId(item.id, normalized),
    );
    this.state.devices.confirmedPeerIds = new Set(
      [...this.state.devices.confirmedPeerIds].filter(id => !sameDeviceId(id, normalized)));
    const observed = this.state.devices.peerDiscovery[normalized];
    if (observed) this.state.devices.peerDiscovery = {
      ...this.state.devices.peerDiscovery,
      [normalized]: { ...observed, sources: observed.sources.filter(source => source.kind !== "manual") },
    };
    if (sameDeviceId(this.state.connection.remoteId, normalized)) {
      this.state.connection.remoteId = "";
    }
    if (active) {
      this.state.ui.autoConnectPaused = true;
      void (this.disconnectPeer?.() ?? this.sessionStore.actions.disconnect()).catch(error =>
        reportActionError(this.state, "device.remove.disconnect_failed", error));
    }
    this.state.approvals.syncApprovedFolderKeys = new Set(
      [...this.state.approvals.syncApprovedFolderKeys].filter(
        (key) => !key.startsWith(`${normalized}:`),
      ),
    );
    const scopedPrefix = `${normalized}${FOLDER_PASSWORD_SCOPE_SEPARATOR}`;
    this.state.passwords.saved = Object.fromEntries(
      Object.entries(this.state.passwords.saved).filter(
        ([key]) => !key.startsWith(scopedPrefix),
      ),
    );
    this.state.offline.snapshots = Object.fromEntries(
      Object.entries(this.state.offline.snapshots).filter(
        ([key]) => !sameDeviceId(key, normalized),
      ),
    );
    // Rebuild the incoming allowlist when revoking an unselected peer. A socket
    // already admitted under the old snapshot must not remain authorized.
    if (!active && this.state.session.isConnected) this.onConfiguredPeersChanged?.();
  };

  private approveAdvertisedDevice = (device: ReturnType<typeof advertisedDevices>[number]) => {
    if (!isValidSyncthingDeviceId(device.id)) {
      this.state.ui.recentError = `Advertised device ID is invalid and cannot be approved: ${device.id}`;
      return;
    }
    upsertSavedDevice(this.state, device.id, device.name, { customName: false });
    this.state.devices.selectedSavedDeviceId = device.id;
    Object.assign(this.state.connection, preferredConnectionForDevice(this.state.connection, device.id));
    this.state.ui.recentError = null;
    this.state.devices.peerDiscovery = observePeer(this.state.devices.peerDiscovery, device.id,
      { kind: "manual", lastSeenAtMs: Date.now() });
    void this.connectToDevice(device.id).catch(error =>
      reportActionError(this.state, "device.approve.failed", error));
  };

  private approveFolderSync = (folder: ReturnType<typeof advertisedFolders>[number]) => {
    const next = new Set(this.state.approvals.syncApprovedFolderKeys);
    next.add(folder.key);
    this.state.approvals.syncApprovedFolderKeys = next;
    this.state.ui.recentError = null;
  };
  private revokeFolderSync = (folder: ReturnType<typeof advertisedFolders>[number]) => {
    const next = new Set(this.state.approvals.syncApprovedFolderKeys);
    next.delete(folder.key);
    this.state.approvals.syncApprovedFolderKeys = next;
    if (this.state.session.currentFolderId === folder.folderId) this.state.session.currentFolderId = "";
  };


  private resetDiscoveryServer = () => {
    this.state.connection.discoveryServer = getDefaultDiscoveryServer();
  };

  private clearOfflineFolderState = () => {
    this.state.offline.snapshots = {};
    if (!this.state.session.isConnected) {
      this.state.session.folders = [];
      this.state.session.folderSyncStates = [];
      this.state.session.remoteDevice = null;
      this.state.session.connectionPath = "";
      this.state.session.connectionTransport = "";
      clearDirectoryView(this.state);
    }
    pushSessionLog(
      this.state,
      "info",
      "offline.snapshot.cleared",
      "Cleared all persisted offline folder snapshots.",
    );
  };

  private regenerateDeviceId = async () => {
    if (this.state.devices.isRegeneratingDeviceId) return;
    const confirmed =
      typeof window !== "undefined"
        ? window.confirm(
            "Generate a new device ID now? Other peers will treat this as a new device until approved again.",
          )
        : true;
    if (!confirmed) return;
    this.state.devices.isRegeneratingDeviceId = true;
    try {
      this.state.devices.currentDeviceId = await this.client.regenerateDefaultIdentity();
      this.state.devices.identityNotice = "New device ID generated.";
      this.state.devices.identityRecoverySecret = "";
      this.state.ui.showRestoreFromBackup = false;
    } catch (error) {
      reportActionError(this.state, "device_id.regenerate.failed", error);
    } finally {
      this.state.devices.isRegeneratingDeviceId = false;
    }
  };

  private editLocalDeviceName = () => {
    const initial = this.state.connection.deviceName.trim() || suggestedClientName();
    const updated =
      typeof window !== "undefined"
        ? window.prompt("Edit this device name (advertised to peers):", initial)
        : initial;
    if (updated === null) return;
    if (!updated.trim()) {
      this.state.ui.recentError = "Device name is required.";
      return;
    }
    this.state.connection.deviceName = updated.trim();
    this.state.ui.deviceNameConfirmed = true;
    this.state.devices.identityNotice = "Advertised device name updated.";
    this.state.ui.recentError = null;
  };

  private copyIdentityBackupSecret = async () => {
    if (this.state.devices.isExportingIdentityRecovery) return;
    this.state.devices.isExportingIdentityRecovery = true;
    try {
      const exported = await this.client.exportIdentityRecovery();
      await copyText(exported.recoverySecret);
      this.state.devices.currentDeviceId = exported.deviceId;
      this.state.devices.identityNotice = "Backup secret copied. Keep it in a safe place.";
    } catch (error) {
      reportActionError(this.state, "identity_backup.copy_secret.failed", error);
    } finally {
      this.state.devices.isExportingIdentityRecovery = false;
    }
  };

  private restoreIdentityRecovery = async () => {
    if (this.state.devices.isRestoringIdentityRecovery) return;
    if (!this.state.devices.identityRecoverySecret.trim()) {
      this.state.ui.recentError = "Backup secret is required.";
      return;
    }
    this.state.devices.isRestoringIdentityRecovery = true;
    try {
      await this.client.restoreIdentityRecovery(this.state.devices.identityRecoverySecret.trim());
      await this.refreshCurrentDeviceId();
      this.state.devices.identityRecoverySecret = "";
      this.state.ui.showRestoreFromBackup = false;
      this.state.devices.identityNotice = "Device identity restored from backup secret.";
    } catch (error) {
      reportActionError(this.state, "identity_backup.restore.failed", error);
    } finally {
      this.state.devices.isRestoringIdentityRecovery = false;
    }
  };

  private saveFolderPassword = (folderId: string) => this.changeFolderPassword(folderId,
    (this.state.passwords.drafts[folderId] ?? activeFolderPasswords(this.state)[folderId] ?? "").trim());

  private clearFolderPassword = (folderId: string) => this.changeFolderPassword(folderId, "");

  api() {
    return {
      updateFolderPasswordDraft: this.updateFolderPasswordDraft,
      saveFolderPassword: this.saveFolderPassword,
      clearFolderPassword: this.clearFolderPassword,
      addSavedDevice: this.addSavedDevice,
      editSavedDeviceName: this.editSavedDeviceName,
      useSavedDevice: this.useSavedDevice,
      connectSavedDeviceDirectTcp: this.connectSavedDeviceDirectTcp,
      setSavedDeviceIntroducer: this.setSavedDeviceIntroducer,
      removeSavedDevice: this.removeSavedDevice,
      approveAdvertisedDevice: this.approveAdvertisedDevice,
      approveFolderSync: this.approveFolderSync,
      revokeFolderSync: this.revokeFolderSync,
      resetDiscoveryServer: this.resetDiscoveryServer,
      clearOfflineFolderState: this.clearOfflineFolderState,
      regenerateDeviceId: this.regenerateDeviceId,
      editLocalDeviceName: this.editLocalDeviceName,
      copyIdentityBackupSecret: this.copyIdentityBackupSecret,
      restoreIdentityRecovery: this.restoreIdentityRecovery,
    };
  }
}

export const createDeviceActions = (args: DeviceActionArgs) =>
  new DeviceActionsRuntime(
    args.state,
    args.client,
    args.sessionStore,
    args.refreshOverview,
    args.refreshActiveView,
    args.refreshCurrentDeviceId,
    args.connectToDevice,
    args.discoverLocalDevices,
    args.disconnectPeer,
    args.savePasswords,
    args.onConfiguredPeersChanged,
  ).api();

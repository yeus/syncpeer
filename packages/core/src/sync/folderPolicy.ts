import type { SyncpeerFolderSettings, SyncpeerProfileSettings } from "./profileSettings.js";

/** The network and power policy that actually applies to one folder. */
export interface EffectiveFolderPolicy {
  allowMetered: boolean;
  requireCharging: boolean;
  /** Explicit folder pause; a paused replica never syncs. */
  paused: boolean;
  /** True for values taken from the profile instead of a folder override. */
  inherited: { allowMetered: boolean; requireCharging: boolean };
}

/** Observed connectivity and power state; shells report it, core decides. */
export interface TransferPolicyState {
  available: boolean;
  metered: boolean;
  charging: boolean;
}

export const resolveFolderPolicy = (
  settings: SyncpeerProfileSettings,
  folderId: string,
): EffectiveFolderPolicy => {
  const folder: SyncpeerFolderSettings | undefined = settings.folders[folderId];
  return {
    allowMetered: folder?.allowMetered ?? settings.profile.allowMetered,
    requireCharging: folder?.requireCharging ?? settings.profile.requireCharging === true,
    paused: folder?.paused === true,
    inherited: {
      allowMetered: folder?.allowMetered === undefined,
      requireCharging: folder?.requireCharging === undefined,
    },
  };
};

/** Same wording as the Android background policy so both gates read alike. */
export const folderPolicyPauseReason = (
  policy: EffectiveFolderPolicy,
  state: TransferPolicyState,
  globalPaused = false,
): string | null => {
  if (globalPaused) return "Synchronization is paused.";
  if (!state.available) return "Waiting for a network connection.";
  if (policy.paused) return "Folder synchronization is paused.";
  if (state.metered && !policy.allowMetered) return "Waiting for an unmetered network.";
  if (policy.requireCharging && !state.charging) return "Waiting for external power.";
  return null;
};

export const folderTransferAllowed = (
  policy: EffectiveFolderPolicy,
  state: TransferPolicyState,
  globalPaused = false,
): boolean => folderPolicyPauseReason(policy, state, globalPaused) === null;

/**
 * A single session serves every folder. It must stay connected while at least
 * one folder may transfer, so the session policy is the permissive union and
 * each folder is admitted individually.
 */
export const sessionPolicyFor = (
  settings: SyncpeerProfileSettings,
  folderIds: readonly string[],
): { allowMetered: boolean; requireCharging: boolean } => {
  if (!folderIds.length) {
    return { allowMetered: settings.profile.allowMetered, requireCharging: settings.profile.requireCharging === true };
  }
  const policies = folderIds.map(folderId => resolveFolderPolicy(settings, folderId)).filter(policy => !policy.paused);
  const active = policies.length ? policies : folderIds.map(folderId => resolveFolderPolicy(settings, folderId));
  return {
    allowMetered: active.some(policy => policy.allowMetered),
    requireCharging: active.every(policy => policy.requireCharging),
  };
};

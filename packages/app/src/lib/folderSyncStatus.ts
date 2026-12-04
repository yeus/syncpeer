import type { FavoriteSyncSummary } from "@syncpeer/core/browser";

export type FolderSyncTone = "muted" | "active" | "attention" | "success";

export type FolderSyncStatus = {
  label: string;
  tone: FolderSyncTone;
};

/** What a folder row says about its own sync state.
 * `locked` and a missing summary both mean "not checked yet" rather than an error.
 */
export const folderSyncStatus = (
  summary: FavoriteSyncSummary | undefined,
  state: { paused: boolean; locked: boolean; connected: boolean },
): FolderSyncStatus => {
  if (state.paused) return { label: "Paused", tone: "muted" };
  if (state.locked) return { label: "Not checked yet", tone: "muted" };
  if (!state.connected) return { label: "Waiting for peer", tone: "muted" };
  if (!summary) return { label: "Not checked yet", tone: "muted" };
  if (summary.problems > 0) return {
    label: summary.problems === 1 ? "1 needs attention" : `${summary.problems} need attention`,
    tone: "attention",
  };
  if (summary.phase === "attention") return { label: "Needs attention", tone: "attention" };
  if (summary.phase === "waiting") return { label: "Waiting for peer", tone: "muted" };
  if (summary.pending > 0) return summary.phase === "syncing"
    ? { label: `Syncing · ${summary.pending} left`, tone: "active" }
    : { label: `${summary.pending} to sync`, tone: "active" };
  if (summary.phase === "synced") return { label: "Up to date", tone: "success" };
  return { label: "Not checked yet", tone: "muted" };
};

export type SyncOverview = {
  text: string;
  /** Known only for byte-measured transfers; null means indeterminate. */
  percent: number | null;
  tone: FolderSyncTone;
};

/** The busy-only header summary. Null means nothing needs the user's attention. */
export const syncOverview = (
  summaries: Readonly<Record<string, FavoriteSyncSummary>>,
  activeDownloads: { label: string; percent: number } | null,
): SyncOverview | null => {
  if (activeDownloads) {
    return { text: activeDownloads.label, percent: activeDownloads.percent, tone: "active" };
  }
  const values = Object.values(summaries);
  const problems = values.reduce((total, summary) => total + summary.problems, 0);
  if (problems > 0) return {
    text: problems === 1 ? "1 file needs attention" : `${problems} files need attention`,
    percent: null,
    tone: "attention",
  };
  const pending = values.reduce((total, summary) => total + (summary.pending > 0 ? summary.pending : 0), 0);
  if (pending > 0) {
    const folders = values.filter(summary => summary.pending > 0).length;
    return {
      text: `Syncing ${folders} ${folders === 1 ? "folder" : "folders"} · ${pending} ${pending === 1 ? "file" : "files"} left`,
      percent: null,
      tone: "active",
    };
  }
  const waiting = values.filter(summary => summary.phase === "waiting").length;
  if (waiting > 0) return {
    text: `${waiting} ${waiting === 1 ? "folder is" : "folders are"} waiting for a peer`,
    percent: null,
    tone: "muted",
  };
  return null;
};

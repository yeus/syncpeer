package dev.syncpeer.plugin.android

/** Path-free notification body for the service-owned favorite sync. */
internal data class FavoriteSyncNotification(
  val text: String,
  val progressPercent: Int?,
)

/**
 * Build the session notification text from counts only. Folder names, paths,
 * file names and peer identities never reach the lock screen.
 */
internal fun favoriteSyncNotification(
  stage: String,
  folderOrdinal: Int,
  folderCount: Int,
  pendingCount: Int,
  itemOrdinal: Int,
  itemCount: Int,
  problemCount: Int,
  waitingCount: Int,
): FavoriteSyncNotification {
  if (stage == "completed" || stage == "complete") {
    return FavoriteSyncNotification(when {
      problemCount > 0 -> "Selected files need attention in Syncpeer."
      waitingCount > 0 -> "Some files are waiting for the peer."
      else -> "All folders up to date."
    }, null)
  }
  if (stage == "failed") return FavoriteSyncNotification("Syncpeer could not finish this sync.", null)
  val folder = if (folderCount > 0 && folderOrdinal > 0) {
    "Syncing folder $folderOrdinal of $folderCount"
  } else {
    "Checking for changes"
  }
  val remaining = when {
    pendingCount > 0 -> " · $pendingCount ${if (pendingCount == 1) "file" else "files"} left"
    itemCount > 0 && itemOrdinal in 1..itemCount -> " · $itemOrdinal of $itemCount"
    else -> ""
  }
  val percent = if (itemCount > 0) (itemOrdinal * 100 / itemCount).coerceIn(0, 100) else null
  return FavoriteSyncNotification(folder + remaining, percent)
}

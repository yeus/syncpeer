package dev.syncpeer.plugin.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FavoriteSyncNotificationTest {
  @Test fun syncingNamesOnlyRelativeCounts() {
    assertEquals(FavoriteSyncNotification("Syncing folder 2 of 3 · 15 files left", 21),
      favoriteSyncNotification("processing", 2, 3, 15, 4, 19, 0, 0))
    assertEquals(FavoriteSyncNotification("Syncing folder 1 of 1 · 1 file left", 0),
      favoriteSyncNotification("processing", 1, 1, 1, 0, 1, 0, 0))
  }

  @Test fun fallsBackToItemCountsWhenNoPendingEstimateIsKnown() {
    assertEquals(FavoriteSyncNotification("Syncing folder 2 of 3 · 5 of 20", 25),
      favoriteSyncNotification("processing", 2, 3, 0, 5, 20, 0, 0))
    assertEquals(FavoriteSyncNotification("Checking for changes", null),
      favoriteSyncNotification("index", 0, 0, 0, 0, 0, 0, 0))
  }

  @Test fun completionExplainsTheOutcome() {
    assertEquals(FavoriteSyncNotification("All folders up to date.", null),
      favoriteSyncNotification("completed", 3, 3, 0, 0, 0, 0, 0))
    assertEquals(FavoriteSyncNotification("Selected files need attention in Syncpeer.", null),
      favoriteSyncNotification("completed", 3, 3, 0, 9, 9, 2, 0))
    assertEquals(FavoriteSyncNotification("Some files are waiting for the peer.", null),
      favoriteSyncNotification("complete", 3, 3, 0, 9, 9, 0, 1))
    assertEquals(FavoriteSyncNotification("Syncpeer could not finish this sync.", null),
      favoriteSyncNotification("failed", 3, 3, 0, 0, 0, 1, 0))
  }

  @Test fun progressIsBoundedAndNeverCarriesPaths() {
    assertEquals(25, favoriteSyncNotification("processing", 1, 2, 0, 5, 20, 0, 0).progressPercent)
    assertEquals(100, favoriteSyncNotification("processing", 1, 2, 0, 40, 20, 0, 0).progressPercent)
    assertNull(favoriteSyncNotification("completed", 2, 2, 0, 0, 0, 0, 0).progressPercent)
    val text = favoriteSyncNotification("processing", 1, 2, 7, 3, 10, 0, 0).text
    assertTrue(text, !text.contains("/"))
  }
}

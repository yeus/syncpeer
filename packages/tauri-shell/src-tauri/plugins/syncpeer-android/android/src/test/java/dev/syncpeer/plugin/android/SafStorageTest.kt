package dev.syncpeer.plugin.android

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files

class SafStorageTest {
  data class Doc(var name: String, var deleted: Boolean = false)

  @Test fun successfulReplacementRetainsNewDocument() {
    val temp = Doc("temp")
    val old = Doc("file")
    finishDocumentReplacement(temp, old, "file", "backup",
      { doc, name -> doc.name = name; true }, { doc -> doc.deleted = true; true })
    assertEquals("file", temp.name)
    assertFalse(temp.deleted)
    assertTrue(old.deleted)
  }

  @Test fun failedReplacementRestoresPreviousDocument() {
    val temp = Doc("temp")
    val old = Doc("file")
    try {
      finishDocumentReplacement(temp, old, "file", "backup",
        { doc, name -> if (doc === temp) false else { doc.name = name; true } },
        { doc -> doc.deleted = true; true })
      fail("Expected replacement failure")
    } catch (_: IllegalStateException) {}
    assertEquals("file", old.name)
    assertFalse(old.deleted)
    assertTrue(temp.deleted)
  }

  @Test fun safDocumentIdsRejectExactAndNestedMappingsButNotSiblings() {
    assertTrue(safDocumentIdsOverlap("primary:DCIM/Camera", "primary:DCIM/Camera"))
    assertTrue(safDocumentIdsOverlap("primary:DCIM", "primary:DCIM/Camera"))
    assertTrue(safDocumentIdsOverlap("primary:DCIM/Camera", "primary:DCIM"))
    assertFalse(safDocumentIdsOverlap("primary:DCIM/Camera", "primary:DCIM/Camera2"))
    assertTrue(safDocumentIdsOverlap("primary:", "primary:DCIM/Camera"))
    assertFalse(safDocumentIdsOverlap("primary:DCIM/Camera", "secondary:DCIM/Camera"))
  }

  @Test fun directPathsRejectExactAndNestedMappingsButNotSiblings() {
    assertTrue(directPathsOverlap("/tmp/syncpeer-camera", "/tmp/syncpeer-camera"))
    assertTrue(directPathsOverlap("/tmp/syncpeer-camera", "/tmp/syncpeer-camera/DCIM"))
    assertTrue(directPathsOverlap("/tmp/syncpeer-camera/DCIM", "/tmp/syncpeer-camera"))
    assertFalse(directPathsOverlap("/tmp/syncpeer-camera", "/tmp/syncpeer-camera2"))
  }

  @Test fun directDirectoryListingListsOnlyReadableVisibleDirectoriesUnderTheRoot() {
    val root = Files.createTempDirectory("syncpeer-direct-list").toFile()
    val outside = Files.createTempDirectory("syncpeer-direct-outside").toFile()
    try {
      File(root, "Download").mkdirs()
      File(root, "Documents").mkdirs()
      File(root, ".hidden").mkdirs()
      File(root, "file.txt").writeText("synthetic")
      val listing = directDirectoryListing(root, "")
      assertEquals(root.absolutePath, listing["path"])
      assertNull(listing["parent"])
      @Suppress("UNCHECKED_CAST")
      val directories = listing["directories"] as List<Map<String, String>>
      assertEquals(listOf("Documents", "Download"), directories.map { it["name"] })
      val child = directDirectoryListing(root, File(root, "Download").absolutePath)
      assertEquals(root.absolutePath, child["parent"])
      assertThrows(SecurityException::class.java) {
        directDirectoryListing(root, outside.absolutePath)
      }
      assertThrows(IllegalArgumentException::class.java) {
        directDirectoryListing(root, File(root, "missing").absolutePath)
      }
    } finally {
      root.deleteRecursively()
      outside.deleteRecursively()
    }
  }

  @Test fun rangesBeyondOldEndAreCacheMisses() {
    val digests = digestAvailableSafRanges({ ByteArrayInputStream(byteArrayOf(1,2,3)) }, listOf(0L to 2L, 2L to 3L, 8L to 2L))
    assertEquals(1, digests.size)
    assertEquals(0L, digests[0].first)
    assertEquals(2L, digests[0].second)
  }

  @Test fun fullDigestReadsTheCurrentFileLength() {
    val digest = digestSafFile { ByteArrayInputStream(byteArrayOf(1, 2, 3)) }
    assertArrayEquals(
      byteArrayOf(0x03, 0x90.toByte(), 0x58, 0xC6.toByte(), 0xF2.toByte(), 0xC0.toByte(), 0xCB.toByte(), 0x49,
        0x2C, 0x53, 0x3B, 0x0A, 0x4D, 0x14, 0xEF.toByte(), 0x77,
        0xCC.toByte(), 0x0F, 0x78, 0xAB.toByte(), 0xCC.toByte(), 0xCE.toByte(), 0xD5.toByte(), 0x28,
        0x7D, 0x84.toByte(), 0xA1.toByte(), 0xA2.toByte(), 0x01, 0x1C, 0xFB.toByte(), 0x81.toByte()),
      digest,
    )
  }

  @Test fun directPathsMapToTheSharedStorageDocumentTheyNameOrNothing() {
    val root = Files.createTempDirectory("syncpeer-direct-view").toFile()
    val outside = Files.createTempDirectory("syncpeer-direct-view-outside").toFile()
    try {
      File(root, "Download/Camera").mkdirs()
      assertEquals("primary:Download", directPathDocumentId(root, File(root, "Download").path, ""))
      assertEquals("primary:Download/Camera",
        directPathDocumentId(root, File(root, "Download").path, "Camera"))
      assertEquals("primary:", directPathDocumentId(root, root.path, ""))
      assertNull("paths outside shared storage have no document",
        directPathDocumentId(root, outside.path, ""))
      assertNull("a relative path cannot escape the folder",
        directPathDocumentId(root, File(root, "Download").path, "../Documents"))
    } finally {
      root.deleteRecursively()
      outside.deleteRecursively()
    }
  }
}

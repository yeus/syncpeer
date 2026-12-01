package dev.syncpeer.plugin.android

import android.content.Intent
import org.junit.Assert.assertEquals
import org.junit.Test

class SafOpenWithPermissionsTest {
  private fun has(flags: Int, flag: Int) = flags and flag != 0

  @Test fun writableFilesGrantPersistableReadAndWrite() {
    val flags = safOpenWithFlags(isDirectory = false, canWrite = true, treeGrant = false)
    assertEquals(true, has(flags, Intent.FLAG_GRANT_READ_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION))
  }

  @Test fun remoteOnlyFilesGrantReadOnly() {
    val flags = safOpenWithFlags(isDirectory = false, canWrite = false, treeGrant = false)
    assertEquals(true, has(flags, Intent.FLAG_GRANT_READ_URI_PERMISSION))
    assertEquals(false, has(flags, Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION))
  }

  @Test fun treeGrantAddsPrefixWithoutChangingWriteScope() {
    val flags = safOpenWithFlags(isDirectory = false, canWrite = true, treeGrant = true)
    assertEquals(true, has(flags, Intent.FLAG_GRANT_PREFIX_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_READ_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION))
  }

  @Test fun documentOnlyGrantHasNoPrefix() {
    val flags = safOpenWithFlags(isDirectory = false, canWrite = true, treeGrant = false)
    assertEquals(false, has(flags, Intent.FLAG_GRANT_PREFIX_URI_PERMISSION))
  }

  @Test fun directoriesNeverGrantWrite() {
    val flags = safOpenWithFlags(isDirectory = true, canWrite = true, treeGrant = false)
    assertEquals(true, has(flags, Intent.FLAG_GRANT_READ_URI_PERMISSION))
    assertEquals(false, has(flags, Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
    assertEquals(true, has(flags, Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION))
  }
}

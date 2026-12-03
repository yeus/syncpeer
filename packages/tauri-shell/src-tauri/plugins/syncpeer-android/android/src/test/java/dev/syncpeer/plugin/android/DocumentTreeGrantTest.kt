package dev.syncpeer.plugin.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DocumentTreeGrantTest {
  @Test fun fileUsesItsImmediateParent() {
    assertEquals("folder/", treeDocumentId("folder/file.kdbx", false))
    assertEquals("folder/Apps/", treeDocumentId("folder/Apps/file.kdbx", false))
    assertEquals("folder/a/b/", treeDocumentId("folder/a/b/file.kdbx", false))
  }

  @Test fun directoryIsItsOwnTreeRoot() {
    assertEquals("folder/", treeDocumentId("folder/", true))
    assertEquals("folder/Apps/", treeDocumentId("folder/Apps", true))
    assertEquals("folder/Apps/", treeDocumentId("folder/Apps/", true))
  }

  @Test fun localScopeIsPreserved() {
    assertEquals("local/folder/", treeDocumentId("local/folder/file.kdbx", false))
    assertEquals("local/folder/Apps/", treeDocumentId("local/folder/Apps/file.kdbx", false))
    assertEquals("local/folder/Apps/", treeDocumentId("local/folder/Apps/", true))
  }

  @Test fun encodedFolderIdsArePreserved() {
    assertEquals("team%2Fshared/", treeDocumentId("team%2Fshared/file.kdbx", false))
    assertEquals("my%20folder/", treeDocumentId("my%20folder/file.kdbx", false))
  }

  @Test fun virtualRootsHaveNoTreeGrant() {
    assertNull(treeDocumentId("syncpeer-root", false))
    assertNull(treeDocumentId("syncpeer-root", true))
    assertNull(treeDocumentId("syncpeer-local-root", false))
    assertNull(treeDocumentId("local/syncpeer-local-root", true))
  }

  @Test fun malformedIdsHaveNoTreeGrant() {
    assertNull(treeDocumentId("", false))
    assertNull(treeDocumentId("folder", false))
    assertNull(treeDocumentId("/file.kdbx", false))
    assertNull(treeDocumentId("local/", false))
    assertNull(treeDocumentId("local/", true))
  }

  @Test fun folderRelativePathDropsScopeFolderAndTrailingSlash() {
    assertEquals("", documentFolderRelativePath("folder/"))
    assertEquals("Apps/Photos", documentFolderRelativePath("folder/Apps/Photos/"))
    assertEquals("Apps", documentFolderRelativePath("local/folder/Apps"))
    assertNull(documentFolderRelativePath("syncpeer-root"))
    assertNull(documentFolderRelativePath("local/syncpeer-local-root"))
  }
}

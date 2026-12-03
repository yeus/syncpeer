package dev.syncpeer.plugin.android

import java.io.FileNotFoundException
import org.junit.Assert.assertEquals
import org.junit.Test

class DocumentProviderFailureMessagesTest {
  @Test fun staleAndClosedRuntimeHaveDistinctCategories() {
    assertEquals("stale",
      documentStorageFailureCategory(IllegalStateException("Document is stale. Update it in Syncpeer.")))
    assertEquals("runtime-closed",
      documentStorageFailureCategory(FileNotFoundException("Document runtime closed.")))
  }

  @Test fun providerMessagesStayPrecise() {
    assertEquals("Document is stale. Update it in Syncpeer.",
      documentProviderFailureMessage(IllegalStateException("Document is stale. Update it in Syncpeer.")))
    assertEquals("Syncpeer's local storage service restarted. Try again in a moment.",
      documentProviderFailureMessage(FileNotFoundException("Document runtime closed.")))
  }

  @Test fun runtimeCategoriesReachTheCommandMessage() {
    // Every category the JS isolate may emit must survive the native allow-list;
    // a dropped category collapses into the misleading vault/WebView fallback.
    for (category in listOf("folder-unavailable", "open-documents", "migration-missing",
      "migration-changed", "backend-migration-required")) {
      assert(category in documentRuntimeFailureCategories) { category }
      val message = documentCommandFailureMessage(
        IllegalStateException(DOCUMENT_FAILURE_CODE_PREFIX + category))
      assert(!message.contains("Android System WebView")) { "$category: $message" }
    }
    assertEquals("Close this folder's files that are open in other apps, then try again.",
      documentCommandFailureMessage(IllegalStateException(DOCUMENT_FAILURE_CODE_PREFIX + "open-documents")))
  }

  @Test fun everyTextCategoryIsAllowed() {
    val missing = listOf("vault-locked", "folder-not-open", "folder-credentials", "replica-unavailable",
      "document-unavailable", "stale", "remote-only", "invalid-document-id", "too-many-open",
      "permission", "storage-request").filterNot { it in documentRuntimeFailureCategories }
    assertEquals(emptyList<String>(), missing)
  }
}

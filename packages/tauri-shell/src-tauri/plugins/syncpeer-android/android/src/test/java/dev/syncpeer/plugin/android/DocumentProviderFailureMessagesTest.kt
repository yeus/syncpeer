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
    assertEquals(DOCUMENT_RUNTIME_RESTARTING_MESSAGE,
      documentProviderFailureMessage(FileNotFoundException("Document runtime closed.")))
  }

  @Test fun everyRuntimeShutdownSpellingIsRuntimeClosed() {
    // The host emits three different shutdown sentences; all mean the same
    // transient restart and must not collapse into "other".
    for (message in listOf("Document runtime is closed.", "Document runtime closed before replying.",
      "Document runtime is closing.")) {
      assertEquals(message, "runtime-closed", documentStorageFailureCategory(IllegalStateException(message)))
    }
  }

  @Test fun providerFailuresKeepTheirSentenceAtTheCommandBridge() {
    // The provider already chose a fixed, path-free sentence. The plugin must
    // not classify that text again: 2026-12-03 field logs showed a
    // runtime-closed failure arriving as "other" and reaching the user as
    // "Check the vault and Android System WebView".
    val causes = listOf(
      IllegalStateException("Document vault is locked"),
      IllegalStateException("Document is stale. Update it in Syncpeer."),
      IllegalStateException("Too many open documents"),
      IllegalStateException("permission denied"),
      IllegalStateException("Document runtime closed before replying."),
      IllegalStateException("Document runtime is closed."),
      IllegalStateException("Document runtime is closing."),
      java.util.concurrent.ExecutionException(IllegalStateException("Document runtime is closed.")),
    )
    for (cause in causes) {
      val failure = DocumentProviderFailure(documentProviderFailureMessage(cause))
      assertEquals(failure.message, documentCommandRejectionMessage(failure))
      assert(!documentCommandRejectionMessage(failure).contains("Android System WebView")) {
        failure.message.orEmpty()
      }
    }
  }

  @Test fun runtimeClosedKeepsAPreciseFallbackSentence() {
    // If the provider error is re-created across a process boundary the type is
    // lost; the text fallback must stay actionable instead of blaming the vault.
    val providerText = documentProviderFailureMessage(FileNotFoundException("Document runtime closed."))
    assertEquals(DOCUMENT_RUNTIME_RESTARTING_MESSAGE,
      documentCommandFailureMessage(FileNotFoundException(providerText)))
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

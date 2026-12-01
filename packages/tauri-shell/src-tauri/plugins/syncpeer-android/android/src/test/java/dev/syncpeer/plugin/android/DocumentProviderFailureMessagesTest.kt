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
}

package dev.syncpeer.plugin.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DocumentProviderLifecycleTest {
  @Test fun shutdownIsDeferredWhileADocumentIsOpen() {
    val lifecycle = DocumentProviderLifecycle()
    lifecycle.documentOpened()
    assertFalse("An open proxy descriptor still needs the runtime", lifecycle.requestShutdown())
    assertEquals(1, lifecycle.openCount())
  }

  @Test fun theLastReleaseCompletesADeferredShutdown() {
    val lifecycle = DocumentProviderLifecycle()
    lifecycle.documentOpened()
    assertFalse(lifecycle.requestShutdown())
    assertTrue("Closing the last document may release the runtime", lifecycle.documentReleased())
    assertEquals(0, lifecycle.openCount())
  }

  @Test fun openingAgainCancelsADeferredShutdown() {
    val lifecycle = DocumentProviderLifecycle()
    assertTrue(lifecycle.requestShutdown())
    lifecycle.documentOpened()
    assertFalse("A new open keeps the runtime alive", lifecycle.documentReleased())
    assertEquals(0, lifecycle.openCount())
  }

  @Test fun anIdleShutdownIsImmediate() {
    val lifecycle = DocumentProviderLifecycle()
    assertTrue(lifecycle.requestShutdown())
  }
}

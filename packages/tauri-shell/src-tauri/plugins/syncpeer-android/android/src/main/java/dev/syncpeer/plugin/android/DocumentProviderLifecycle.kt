package dev.syncpeer.plugin.android

/**
 * Decides when the DocumentsProvider may release its runtime and I/O thread.
 * A provider shutdown must not invalidate proxy descriptors that another app
 * still holds; keep the runtime until the last document is released.
 */
internal class DocumentProviderLifecycle {
  private var openDocuments = 0
  private var shutdownRequested = false

  @Synchronized fun documentOpened() {
    openDocuments += 1
    shutdownRequested = false
  }

  @Synchronized fun documentReleased(): Boolean {
    if (openDocuments > 0) openDocuments -= 1
    return shutdownRequested && openDocuments == 0
  }

  @Synchronized fun requestShutdown(): Boolean {
    shutdownRequested = true
    return openDocuments == 0
  }

  @Synchronized fun openCount(): Int = openDocuments
}

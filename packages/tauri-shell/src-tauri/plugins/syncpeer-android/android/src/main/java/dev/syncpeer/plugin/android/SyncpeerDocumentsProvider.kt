package dev.syncpeer.plugin.android

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.database.Cursor
import android.database.MatrixCursor
import android.os.Build
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.os.IBinder
import android.os.Binder
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.system.ErrnoException
import android.system.OsConstants
import android.provider.DocumentsContract
import android.os.SystemClock
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import java.io.FileNotFoundException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.json.JSONArray

internal fun safeReleaseFailureReason(error: Throwable): String? {
  val messages = generateSequence(error as Throwable?) { it.cause }.mapNotNull { it.message }.toList()
  return when {
    messages.any { it.contains("No peer connected to the Android background service for safe release") } ->
      "No live peer session is available for safe release; the local copy was kept."
    messages.any { it.contains("a connected holder's complete folder manifest differs from this device") } ->
      "The connected holder's complete folder differs from this device; safe release was cancelled."
    messages.any { it.contains("a connected holder could not provide every verified file block") } ->
      "The connected holder could not provide every verified file block; safe release was cancelled."
    messages.any { it.contains("a named holder is not connected with its authenticated identity") } ->
      "A named copy holder is not connected with its approved identity; safe release was cancelled."
    messages.any { it.contains("Safe release needs more online verified complete copies") } ->
      "Safe release needs more online verified complete copies."
    messages.any { it.contains("Folder or trusted settings changed during release verification") } ->
      "The folder or trusted settings changed during verification; safe release was cancelled."
    messages.any { it.contains("Close this folder's open documents before releasing its local copy") } ->
      "Close this folder's open documents before releasing its local copy."
    else -> null
  }
}

class SyncpeerDocumentsProvider : DocumentsProvider() {
  @Volatile private var runtimeSummary = "Starting document access…"
  private var bound = false
  private var ready = CompletableFuture<DocumentRuntimeService.RuntimeBinder>()
  private var ioThread: HandlerThread? = null
  private val lifecycle = DocumentProviderLifecycle()
  @Volatile private var tearingDown = false
  @Volatile private var runtime: DocumentRuntimeService.RuntimeBinder? = null
  private val connection = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName, service: IBinder) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val owner = service as DocumentRuntimeService.RuntimeBinder
      runtime = owner
      ready.complete(owner)
      owner.status().thenAccept { status ->
        runtimeSummary = status.summary
        notifyRoots()
        if (status.phase == "locked") owner.command(JSONObject().put("operation", "status")).thenAccept {
          runtimeSummary = owner.status().getNow(status).summary
          notifyRoots()
        }
      }
    }
    override fun onServiceDisconnected(name: ComponentName) {
      runtime = null
      ready.completeExceptionally(FileNotFoundException("Document runtime disconnected."))
      ready = CompletableFuture()
      bound = false
      runtimeSummary = "Document runtime is restarting."
      notifyRoots()
      if (!tearingDown) ensureRuntime()
    }
    override fun onNullBinding(name: ComponentName) = onServiceDisconnected(name)
    override fun onBindingDied(name: ComponentName) = onServiceDisconnected(name)
  }

  override fun onCreate(): Boolean = true

  @Synchronized private fun ensureRuntime() {
    if (bound || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val app = context?.applicationContext ?: return
    bound = app.bindService(Intent(app, DocumentRuntimeService::class.java), connection, Context.BIND_AUTO_CREATE)
    if (!bound) {
      runtimeSummary = "Document runtime could not start."
    }
  }

  @Synchronized override fun shutdown() {
    if (lifecycle.requestShutdown()) teardownRuntime()
    else context?.let { app -> DiagnosticLogJournal.recordNative(app, "native.provider.shutdown_deferred", "info",
      JSONObject().put("openDocuments", lifecycle.openCount())) }
    super.shutdown()
  }

  @Synchronized private fun ioHandler(): Handler {
    val thread = ioThread?.takeIf { it.isAlive } ?: HandlerThread("SyncpeerDocumentsIO").also {
      it.start(); ioThread = it
    }
    return Handler(thread.looper)
  }

  /** Release runtime resources only after the last proxy descriptor is gone. */
  @Synchronized private fun teardownRuntime() {
    tearingDown = true
    try {
      if (bound) runCatching { context?.applicationContext?.unbindService(connection) }
      bound = false
      runtime = null
      ioThread?.quitSafely()
      ioThread = null
      ready.completeExceptionally(FileNotFoundException("Document runtime closed."))
      ready = CompletableFuture()
      runtimeSummary = "Document runtime is restarting."
    } finally { tearingDown = false }
  }

  private fun notifyRoots() {
    val app = context ?: return
    app.contentResolver.notifyChange(DocumentsContract.buildRootsUri("${app.packageName}.documents"), null)
  }

  override fun queryRoots(projection: Array<out String>?): Cursor {
    ensureRuntime()
    val columns = projection ?: arrayOf(
      Root.COLUMN_ROOT_ID,
      Root.COLUMN_DOCUMENT_ID,
      Root.COLUMN_TITLE,
      Root.COLUMN_SUMMARY,
      Root.COLUMN_FLAGS,
      Root.COLUMN_MIME_TYPES,
      Root.COLUMN_AVAILABLE_BYTES,
      Root.COLUMN_ICON,
    )
    val cursor = MatrixCursor(columns)
    // Core owns the root model; the provider only renders it.
    val roots = runCatching {
      command(JSONObject().put("operation", "providerRoots")) as JSONArray
    }.getOrNull() ?: JSONArray()
    if (roots.length() == 0) {
      // The runtime may still be starting. DocumentsUI drops a provider with no
      // roots, so fall back to the two known roots instead of showing nothing.
      addRootRow(cursor, LOCAL_ROOT_ID, LOCAL_ROOT_DOCUMENT_ID, "Syncpeer")
      addRootRow(cursor, ROOT_ID, ROOT_DOCUMENT_ID, "Syncpeer (all files)")
      return cursor
    }
    for (index in 0 until roots.length()) {
      val root = roots.getJSONObject(index)
      cursor.newRow().apply {
        add(Root.COLUMN_ROOT_ID, root.getString("rootId"))
        add(Root.COLUMN_DOCUMENT_ID, root.getString("documentId"))
        add(Root.COLUMN_TITLE, root.getString("title"))
        add(Root.COLUMN_SUMMARY, summary())
        // DocumentsUI filters ACTION_CREATE_DOCUMENT roots by this flag.
        // The virtual root itself remains non-creatable; attached folders accept writes.
        add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_IS_CHILD or Root.FLAG_SUPPORTS_CREATE)
        add(Root.COLUMN_MIME_TYPES, "*/*")
        add(Root.COLUMN_AVAILABLE_BYTES, null)
        add(Root.COLUMN_ICON, applicationIcon())
      }
    }
    return cursor
  }

  override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
    val cursor = MatrixCursor(documentColumns(projection))
    if (documentId == ROOT_DOCUMENT_ID || documentId == LOCAL_ROOT_DOCUMENT_ID) addRootDocument(cursor, documentId)
    else addDocument(cursor, command(JSONObject().put("operation", "providerStat").put("id", documentId)) as JSONObject)
    return cursor
  }

  override fun queryChildDocuments(
    parentDocumentId: String,
    projection: Array<out String>?,
    sortOrder: String?,
  ): Cursor {
    val cursor = MatrixCursor(documentColumns(projection))
    val values = command(JSONObject().put("operation", "providerList").put("id", parentDocumentId)) as JSONArray
    for (index in 0 until values.length()) addDocument(cursor, values.getJSONObject(index))
    cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildRootsUri("${context!!.packageName}.documents"))
    return cursor
  }

  /** The first slash separates the stable encoded Syncthing folder ID from its path. */
  private fun splitDocumentId(id: String): Pair<String, String> {
    val separator = id.indexOf('/')
    if (separator <= 0) throw FileNotFoundException("Invalid document ID.")
    return id.substring(0, separator) to id.substring(separator + 1)
  }

  override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
    if (documentId == ROOT_DOCUMENT_ID || documentId == LOCAL_ROOT_DOCUMENT_ID) return false
    // Scope (Local vs All files) and subtree authority belong to core, not to
    // string prefixes guessed by a shell.
    return command(JSONObject().put("operation", "providerIsChild")
      .put("parentId", parentDocumentId).put("childId", documentId)) as Boolean
  }

  override fun findDocumentPath(parentDocumentId: String?, childDocumentId: String): DocumentsContract.Path {
    // DocumentsUI needs the real provider hierarchy to launch directly into a
    // directory (and to restore a previously selected SAF document).
    val child = if (childDocumentId == ROOT_DOCUMENT_ID) childDocumentId else
      (command(JSONObject().put("operation", "providerStat").put("id", childDocumentId)) as JSONObject).getString("id")
    val scope = if (child.startsWith(LOCAL_SCOPE_PREFIX)) LOCAL_SCOPE_PREFIX else ""
    val rootDocumentId = if (scope.isEmpty()) ROOT_DOCUMENT_ID else LOCAL_ROOT_DOCUMENT_ID
    val rootId = if (scope.isEmpty()) ROOT_ID else LOCAL_ROOT_ID
    val ids = mutableListOf(rootDocumentId)
    if (child != rootDocumentId) {
      val (folderId, path) = splitDocumentId(child.removePrefix(scope))
      val prefixes = listOf("") + path.split('/').filter { it.isNotEmpty() }
        .runningReduce { prefix, segment -> "$prefix/$segment" }
      for (prefix in prefixes) {
        val id = scope + "$folderId/$prefix"
        // Resolve each prefix through the core, preserving its canonical document ID.
        val metadata = command(JSONObject().put("operation", "providerStat").put("id", id)) as JSONObject
        ids.add(metadata.getString("id"))
      }
    }
    if (parentDocumentId == null) return DocumentsContract.Path(rootId, ids)
    val index = ids.indexOf(parentDocumentId)
    if (index < 0) throw FileNotFoundException("Document is outside the requested tree.")
    return DocumentsContract.Path(null, ids.subList(index, ids.size))
  }

  override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
    val result = command(JSONObject().put("operation", "create").put("id", parentDocumentId)
      .put("name", displayName).put("directory", mimeType == Document.MIME_TYPE_DIR)) as JSONObject
    return result.getString("id")
  }

  override fun renameDocument(documentId: String, displayName: String): String {
    val result = command(JSONObject().put("operation", "rename").put("id", documentId).put("name", displayName)) as JSONObject
    return result.getString("id")
  }

  override fun deleteDocument(documentId: String) {
    if (command(JSONObject().put("operation", "remove").put("id", documentId)) != true) {
      throw FileNotFoundException("Document is unavailable.")
    }
  }

  /** Configuration is private to Syncpeer; a document URI grant never grants vault control. */
  override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
    if (method != "syncpeerDocumentCommand" && method != "syncpeerReleaseLocalCopy" && method != "syncpeerSessionCommand") return super.call(method, arg, extras)
    check(Binder.getCallingUid() == context!!.applicationInfo.uid) { "Vault control is private to Syncpeer." }
    val result = if (method == "syncpeerSessionCommand") {
      val raw = checkNotNull(arg)
      check(raw.length <= 1024 * 1024) { "Session request exceeds the IPC limit." }
      val request = JSONObject(raw)
      ensureRuntime()
      if (!bound) throw FileNotFoundException(summary())
      // Same-UID caller only. Delegate to the already-running TypeScript session,
      // not another socket opened in the Activity's WebView.
      val owner = ready.get(30, TimeUnit.SECONDS)
      try {
        owner.sessionCommand(request).get(75, TimeUnit.SECONDS)
          .opt("result").takeUnless { it == JSONObject.NULL }
      } catch (error: Exception) {
        // Keep the service's plain session reason instead of replacing it with
        // an unexplained "peer session unavailable" at the plugin boundary.
        // The operation's own failure is authoritative; the last background
        // reason is only a fallback.
        val reason = sessionFailureReason(
          owner.backgroundSessionStatus().optString("error").takeIf { it.isNotBlank() && it != "null" },
          error,
        )
        // Log only the fixed, sanitized failure category, never the raw exception.
        if (context!!.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
          android.util.Log.w("SyncpeerRuntime", "session.command.failed reason=" + safeSessionError(error))
        }
        throw IllegalStateException(prefixedSessionFailure(reason), error)
      }
    } else if (method == "syncpeerReleaseLocalCopy") {
      val request = JSONObject(checkNotNull(arg))
      check(request.optString("operation") == "releaseLocalCopy") { "Invalid local release operation." }
      ensureRuntime()
      if (Build.VERSION.SDK_INT < 26 || !bound) throw FileNotFoundException(summary())
      val owner = ready.get(30, TimeUnit.SECONDS)
      try {
        if (request.optString("mode") == "safe") waitForSafeReleaseSession(owner)
        owner.sessionCommand(request).get().opt("result").takeUnless { it == JSONObject.NULL }
      } catch (error: Exception) {
        val status = owner.backgroundSessionStatus()
        val phase = status.optString("phase", "unknown")
        val reason = status.optString("error").takeIf { it.isNotBlank() && it != "null" }
        val verification = if (request.optString("mode") == "safe") safeReleaseFailureReason(error) else null
        throw IllegalStateException(verification ?: "Local copy release did not complete while the background peer " +
          "session was $phase${reason?.let { ": $it" } ?: ""}; check the folder's current state.", error)
      }
    } else command(JSONObject(checkNotNull(arg)))
    return Bundle().apply { putString("result", JSONObject().put("result", result ?: JSONObject.NULL).toString()) }
  }

  private fun waitForSafeReleaseSession(owner: DocumentRuntimeService.RuntimeBinder) {
    val deadline = SystemClock.elapsedRealtime() + 45_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val status = owner.backgroundSessionStatus()
      if (status.optBoolean("active")) return
      val phase = status.optString("phase", "unknown")
      val reason = status.optString("error").takeIf { it.isNotBlank() && it != "null" }
      if (phase == "error" || phase == "waiting") {
        throw IllegalStateException("Background peer session is $phase${reason?.let { ": $it" } ?: ""}.")
      }
      Thread.sleep(100)
    }
    throw IllegalStateException("Background peer session did not connect before safe release.")
  }

  override fun openDocument(
    documentId: String,
    mode: String,
    signal: CancellationSignal?,
  ): ParcelFileDescriptor {
    signal?.throwIfCanceled()
    if (Build.VERSION.SDK_INT < 26) throw FileNotFoundException(summary())
    val handle = (command(JSONObject().put("operation", "providerOpen").put("id", documentId).put("mode", mode)) as Number).toInt()
    val lease = Any()
    val owner = runtime
    owner?.retainDocumentLease(lease)
    val callback = object : ProxyFileDescriptorCallback() {
      private var released = false
      private fun request(operation: String, offset: Long = 0, size: Int = 0, data: ByteArray? = null): Any? {
        try {
          // Cancellation belongs to openDocument, not to the lifetime of an
          // already-returned proxy descriptor held by another application.
          val input = JSONObject().put("operation", operation).put("handle", handle).put("offset", offset).put("size", size)
          if (operation == "read") input.put("encoding", "base64")
          if (data != null) {
            input.put("encoding", "base64")
            input.put("bytes", android.util.Base64.encodeToString(data, 0, size, android.util.Base64.NO_WRAP))
          }
          return command(input)
        } catch (error: Exception) {
          context?.let { app ->
            DiagnosticLogJournal.recordNative(app, "native.provider.io_failed", "warning",
              JSONObject().put("operation", operation).put("errorType", error.javaClass.simpleName.take(48)))
          }
          throw ErrnoException(operation, OsConstants.EIO)
        }
      }
      override fun onGetSize(): Long = (request("size") as Number).toLong()
      override fun onRead(offset: Long, size: Int, data: ByteArray): Int {
        val bytes = android.util.Base64.decode(request("read", offset, minOf(size, 131072)) as String, android.util.Base64.NO_WRAP)
        try {
          if (bytes.size > minOf(size, data.size)) throw ErrnoException("read", OsConstants.EIO)
          bytes.copyInto(data)
          return bytes.size
        } finally { bytes.fill(0) }
      }
      override fun onWrite(offset: Long, size: Int, data: ByteArray): Int {
        // Core durably journals encrypted changed blocks before acknowledging this write.
        // Whole-file publication is deferred to fsync/close and recovered after process death.
        return (request("write", offset, minOf(size, 131072), data) as Number).toInt()
      }
      override fun onFsync() { request("flush") }
      override fun onRelease() {
        if (released) return
        released = true
        try { command(JSONObject().put("operation", "release").put("handle", handle)) }
        catch (error: Exception) {
          context?.let { app -> DiagnosticLogJournal.recordNative(app, "native.provider.release_failed", "warning",
            JSONObject().put("errorType", error.javaClass.simpleName.take(48))) }
        } finally {
          owner?.releaseDocumentLease(lease)
          if (lifecycle.documentReleased()) teardownRuntime()
        }
      }
    }
    try {
      signal?.throwIfCanceled()
      // Truncation is already durable in the core journal.
      val manager = context!!.getSystemService(Context.STORAGE_SERVICE) as StorageManager
      val descriptor = manager.openProxyFileDescriptor(ParcelFileDescriptor.parseMode(mode), callback, ioHandler())
      lifecycle.documentOpened()
      return descriptor
    } catch (error: Exception) {
      try { command(JSONObject().put("operation", "release").put("handle", handle).put("abort", true)) }
      finally { owner?.releaseDocumentLease(lease) }
      throw error
    }
  }

  private fun command(input: JSONObject): Any? {
    ensureRuntime()
    if (Build.VERSION.SDK_INT < 26 || !bound) {
      throw FileNotFoundException(documentRuntimeFailureMessage(summary()))
    }
    val owner = try {
      ready.get(30, TimeUnit.SECONDS)
    } catch (error: Exception) {
      throw FileNotFoundException(documentRuntimeFailureMessage(error.message.orEmpty()))
    }
    val status = try {
      // Allow the bounded 30s WebView startup plus storage/bootstrap overhead.
      owner.status().get(45, TimeUnit.SECONDS)
    } catch (error: Exception) {
      throw FileNotFoundException(documentRuntimeFailureMessage(error.message.orEmpty()))
    }
    if (status.phase == "error" || status.summary.contains(PRIVATE_STORAGE_UNRECOGNIZED)) {
      throw FileNotFoundException(documentRuntimeFailureMessage(status.summary))
    }
    return try {
      owner.command(input).get().opt("result").takeUnless { it == JSONObject.NULL }
    } catch (error: Exception) {
      context?.let { app ->
        DiagnosticLogJournal.recordNative(app, "native.provider.command_failed", "warning",
           JSONObject().put("operation", input.optString("operation").take(32))
             .put("errorType", error.javaClass.simpleName.take(48))
             .put("causeTypes", generateSequence(error as Throwable?) { it.cause }.take(4)
               .joinToString(",") { it.javaClass.simpleName.take(48) })
             .put("failureCategory", documentStorageFailureCategory(error))
             .put("runtimePhase", status.phase.take(24)))
      }
      if (context!!.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
        android.util.Log.w("SyncpeerRuntime", "provider ${input.optString("operation")} failed: " +
          generateSequence(error as Throwable?) { it.cause }.take(4)
            .joinToString(">") { it.javaClass.simpleName })
      }
      throw FileNotFoundException(documentProviderFailureMessage(error))
    }
  }

  private fun addDocument(cursor: MatrixCursor, value: JSONObject) {
    val directory = value.getBoolean("directory")
    val name = value.getString("name")
    // Best-effort availability hint; filenames and MIME types never change for it.
    val available = value.optBoolean("available", true)
    cursor.newRow().apply {
      add(Document.COLUMN_DOCUMENT_ID, value.getString("id"))
      add(Document.COLUMN_DISPLAY_NAME, name)
      add(Document.COLUMN_MIME_TYPE, if (directory) Document.MIME_TYPE_DIR else guessMimeType(name))
      add(Document.COLUMN_FLAGS, when {
        directory -> Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_SUPPORTS_DELETE
        !available -> Document.FLAG_PARTIAL or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
        else -> Document.FLAG_SUPPORTS_WRITE or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
      })
      add(Document.COLUMN_SIZE, if (directory) null else value.getLong("size"))
      add(Document.COLUMN_LAST_MODIFIED, value.getLong("modifiedMs"))
      add(Document.COLUMN_SUMMARY, if (!available && !directory) "Remote only" else null)
    }
  }

  private fun addRootRow(cursor: MatrixCursor, rootId: String, documentId: String, title: String) {
    cursor.newRow().apply {
      add(Root.COLUMN_ROOT_ID, rootId)
      add(Root.COLUMN_DOCUMENT_ID, documentId)
      add(Root.COLUMN_TITLE, title)
      add(Root.COLUMN_SUMMARY, summary())
      add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_IS_CHILD or Root.FLAG_SUPPORTS_CREATE)
      add(Root.COLUMN_MIME_TYPES, "*/*")
      add(Root.COLUMN_AVAILABLE_BYTES, null)
      add(Root.COLUMN_ICON, applicationIcon())
    }
  }

  private fun addRootDocument(cursor: MatrixCursor, documentId: String) {
    cursor.newRow().apply {
      add(Document.COLUMN_DOCUMENT_ID, documentId)
      add(Document.COLUMN_DISPLAY_NAME,
        if (documentId == LOCAL_ROOT_DOCUMENT_ID) "Syncpeer" else "Syncpeer (all files)")
      add(Document.COLUMN_MIME_TYPE, Document.MIME_TYPE_DIR)
      add(Document.COLUMN_FLAGS, 0)
      add(Document.COLUMN_SIZE, null)
      add(Document.COLUMN_LAST_MODIFIED, 0)
      add(Document.COLUMN_SUMMARY, summary())
    }
  }

  private fun documentColumns(projection: Array<out String>?) = projection ?: arrayOf(
    Document.COLUMN_DOCUMENT_ID,
    Document.COLUMN_DISPLAY_NAME,
    Document.COLUMN_MIME_TYPE,
    Document.COLUMN_FLAGS,
    Document.COLUMN_SIZE,
    Document.COLUMN_LAST_MODIFIED,
    Document.COLUMN_SUMMARY,
  )

  /**
   * DocumentsUI draws nothing for icon resource 0. Reuse the launcher icon, which the
   * build generates from icon.svg, so the artwork stays in one place.
   */
  private fun applicationIcon(): Int =
    runCatching { context?.applicationInfo?.icon ?: 0 }.getOrDefault(0)

  private fun summary(): String = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
    "Android document access requires API 26 or newer."
  } else {
    // queryRoots must never throw: DocumentsUI drops a provider whose root query
    // fails, which would hide the whole Shared-storage entry from every picker.
    runCatching { runtime?.status()?.getNow(null)?.summary }.getOrNull() ?: runtimeSummary
  }

  companion object {
    private const val ROOT_ID = "syncpeer"
    private const val ROOT_DOCUMENT_ID = "syncpeer-root"
    private const val LOCAL_ROOT_ID = "syncpeer-local"
    private const val LOCAL_ROOT_DOCUMENT_ID = "syncpeer-local-root"
    private const val LOCAL_SCOPE_PREFIX = "local/"
  }
}

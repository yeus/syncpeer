package dev.syncpeer.plugin.android

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.database.ContentObserver
import android.os.IBinder
import android.os.SystemClock
import android.provider.DocumentsContract
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.Assume.assumeTrue
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.io.File

/** Starts the runtime from an application Context; no Activity or visible interface is created. */
@RunWith(AndroidJUnit4::class)
class DocumentRuntimeServiceTest {
  /** Independent of the document runtime: DocumentsUI draws no icon for icon resource 0. */
  @Test fun providerRootReusesTheLauncherIcon() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val roots = DocumentsContract.buildRootsUri("${context.packageName}.documents")
    context.contentResolver.query(roots, null, null, null, null)!!.use { cursor ->
      assertTrue(cursor.moveToFirst())
      assertEquals("Syncpeer", cursor.getString(cursor.getColumnIndexOrThrow(DocumentsContract.Root.COLUMN_TITLE)))
      val icon = cursor.getInt(cursor.getColumnIndexOrThrow(DocumentsContract.Root.COLUMN_ICON))
      // Single icon source: the launcher icon generated from icon.svg, never a second copy.
      assertEquals("the root must reuse the application icon", context.applicationInfo.icon, icon)
      val flags = cursor.getInt(cursor.getColumnIndexOrThrow(DocumentsContract.Root.COLUMN_FLAGS))
      assertTrue("Save As must include the Syncpeer root",
        flags and DocumentsContract.Root.FLAG_SUPPORTS_CREATE != 0)
      if (icon != 0) assertNotNull(context.resources.getDrawable(icon, null))
    }
  }

  @Test fun pickerUsesRegisteredEncryptedFilesAndKeystoreWithoutAnActivity() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      assumeTrue(runtime.status().get(30, TimeUnit.SECONDS).phase == "locked")
      fun command(operation: String, values: JSONObject = JSONObject()): Any? =
        runtime.command(values.put("operation", operation)).get(30, TimeUnit.SECONDS).opt("result")
      val status = command("status") as JSONObject
      val initialPhase = status.getJSONObject("vault").getString("phase")
      if (initialPhase == "unlocked") {
        // Automatic setup must have persisted a device-protected secret before publishing the vault.
        assertTrue(VaultSecretStore(context).isDeviceUnlocked())
        assertFalse(VaultSecretStore(context).execute("documents", "load", null).toString().isEmpty())
        command("changeMasterPassword", JSONObject().put("password", "synthetic-master"))
      }
      when (status.getJSONObject("vault").getString("phase")) {
        "uninitialized" -> command("createVault", JSONObject().put("password", "synthetic-master").put("remember", true))
        "locked" -> command("unlock", JSONObject().put("password", "synthetic-master"))
      }
      if ((command("status") as JSONObject).getJSONArray("folders").length() == 0) {
        command("register", JSONObject().put("id", "fixture-folder").put("label", "Fixture").put("password", "synthetic-folder-password"))
      }
      val folder = (command("list", JSONObject().put("id", "syncpeer-root")) as JSONArray).getJSONObject(0).getString("id")
      assertTrue("Document root must use the stable folder/path ID", folder.endsWith("/") && !folder.startsWith("["))
      val authority = "${context.packageName}.documents"
      val folderUri = DocumentsContract.buildDocumentUri(authority, folder)
      val resolver = context.contentResolver
      val uri = DocumentsContract.createDocument(resolver, folderUri, "application/octet-stream", "sample-${System.nanoTime()}.bin")!!
      assertTrue("Document URI must be under its Syncthing folder", DocumentsContract.getDocumentId(uri).startsWith(folder))
      // Exercise large-file I/O once; restart phases focus on persistence, not throughput.
      val expectedSize = if (InstrumentationRegistry.getArguments().getString("documentsRestartPhase") == "seed") 131075 else 4 * 1024 * 1024 + 3
      val expected = ByteArray(expectedSize) { (it % 251).toByte() }
      resolver.openFileDescriptor(uri, "rwt")!!.use { descriptor ->
        java.io.FileOutputStream(descriptor.fileDescriptor).use { output ->
          output.write(expected)
          output.flush()
          output.fd.sync()
        }
      }
      resolver.openInputStream(uri)!!.use { assertArrayEquals(expected, it.readBytes()) }
      command("attachDownloads", JSONObject().put("id", "fixture-folder"))
      val cached = command("cachedFiles") as JSONArray
      assertTrue((0 until cached.length()).any { cached.getJSONObject(it).getLong("sizeBytes") == expected.size.toLong() })
      val statuses = command("cachedStatuses", JSONObject().put("folderId", "fixture-folder")
        .put("paths", JSONArray(listOf("sample.bin")))) as JSONArray
      assertEquals(1, statuses.length())
      assertTrue((command("favoriteSyncState", JSONObject().put("folderId", "fixture-folder")) as JSONObject)
        .has("entries"))
      val downloaded = (command("beginDownload", JSONObject().put("folderId", "fixture-folder")
        .put("path", "downloaded.bin").put("size", 4).put("modifiedMs", 1000).put("encrypted", false)) as Number).toInt()
      command("write", JSONObject().put("handle", downloaded).put("offset", 0).put("bytes", JSONArray(listOf(1, 2, 3, 4))))
      command("finishDownload", JSONObject().put("handle", downloaded))
      val files = command("list", JSONObject().put("id", folder)) as JSONArray
      val downloadedId = (0 until files.length()).map { files.getJSONObject(it) }.first { it.getString("name") == "downloaded.bin" }.getString("id")
      assertEquals(folder + "downloaded.bin", downloadedId)
      val downloadUri = DocumentsContract.buildDocumentUri(authority, downloadedId)
      resolver.openInputStream(downloadUri)!!.use { assertArrayEquals(byteArrayOf(1, 2, 3, 4), it.readBytes()) }
      assertTrue("SAF parent-child lookup must use canonical folder/path IDs", DocumentsContract.isChildDocument(resolver, folderUri, downloadUri))
      // A tree-based document URI is the durable-grant form used by Open with.
      val treeUri = DocumentsContract.buildTreeDocumentUri(authority, folder)
      assertEquals(folder, DocumentsContract.getTreeDocumentId(treeUri))
      val treeDownloadUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, downloadedId)
      assertEquals(downloadedId, DocumentsContract.getDocumentId(treeDownloadUri))
      resolver.openInputStream(treeDownloadUri)!!.use { assertArrayEquals(byteArrayOf(1, 2, 3, 4), it.readBytes()) }
      val treeChildren = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, folder)
      resolver.query(treeChildren, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID), null, null, null)!!.use { cursor ->
        val ids = mutableListOf<String>()
        while (cursor.moveToNext()) ids.add(cursor.getString(0))
        assertTrue("Tree child listing must contain the canonical document ID", ids.contains(downloadedId))
      }
      // Regression: opening a downloaded document from a third-party editor must
      // not remove it from DocumentsProvider or invalidate its encrypted copy.
      resolver.openFileDescriptor(downloadUri, "rw")!!.use { descriptor ->
        java.io.FileInputStream(descriptor.fileDescriptor).use { input ->
          assertArrayEquals(byteArrayOf(1, 2, 3, 4), input.readBytes())
        }
      }
      val afterOpen = command("list", JSONObject().put("id", folder)) as JSONArray
      assertTrue("Opening the downloaded document must not hide or delete it",
        (0 until afterOpen.length()).any { afterOpen.getJSONObject(it).getString("id") == downloadedId })
      // The open request's cancellation signal must not revoke an acquired FD.
      val signal = android.os.CancellationSignal()
      resolver.openFileDescriptor(downloadUri, "r", signal)!!.use { descriptor ->
        signal.cancel()
        assertEquals(4L, descriptor.statSize)
        java.io.FileInputStream(descriptor.fileDescriptor).use {
          assertArrayEquals(byteArrayOf(1, 2, 3, 4), it.readBytes())
        }
      }
      resolver.openInputStream(downloadUri)!!.use { assertArrayEquals(byteArrayOf(1, 2, 3, 4), it.readBytes()) }
      // A clean nonfavorite download may become stale without being deleted.
      // The stable SAF URI must stop resolving for external applications, while
      // encrypted bytes remain available for a one-shot read-only preview and
      // later block-aware refresh.
      val stalePath = "stale-" + System.nanoTime() + ".bin"
      val staleId = folder + stalePath
      val staleUri = DocumentsContract.buildDocumentUri(authority, staleId)
      val staleDownload = (command("beginDownload", JSONObject()
        .put("folderId", "fixture-folder").put("path", stalePath)
        .put("size", 4).put("modifiedMs", 1000).put("encrypted", false)) as Number).toInt()
      command("write", JSONObject().put("handle", staleDownload).put("offset", 0)
        .put("bytes", JSONArray(listOf(4, 5, 6, 7))))
      command("finishDownload", JSONObject().put("handle", staleDownload))
      resolver.openInputStream(staleUri)!!.use {
        assertArrayEquals(byteArrayOf(4, 5, 6, 7), it.readBytes())
      }
      command("updateCacheFreshness", JSONObject().put("folderId", "fixture-folder")
        .put("observed", JSONArray().put(JSONObject().put("path", stalePath)
          .put("sizeBytes", 4).put("modifiedMs", 2000))))
      val staleStatus = (command("cachedStatuses", JSONObject().put("folderId", "fixture-folder")
        .put("paths", JSONArray().put(stalePath))) as JSONArray).getJSONObject(0)
      assertTrue("Invalidated download must be marked stale", staleStatus.getBoolean("stale"))
      assertFalse("Stale bytes must not count as an available download", staleStatus.getBoolean("available"))
      val retained = command("cachedFiles") as JSONArray
      assertTrue("Stale ciphertext must remain available for later delta reuse",
        (0 until retained.length()).any {
          val record = retained.getJSONObject(it)
          record.optString("path") == stalePath && record.optBoolean("stale")
        })
      val childrenUri = DocumentsContract.buildChildDocumentsUri(authority, folder)
      resolver.query(childrenUri, null, null, null, null)!!.use { children ->
        val idColumn = children.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
        while (children.moveToNext()) {
          assertNotEquals("Stale document must be absent from SAF directory listings",
            staleId, children.getString(idColumn))
        }
      }
      assertTrue("A previously granted stale URI must refuse external opens",
        runCatching { resolver.openInputStream(staleUri)?.use { it.readBytes() } }.isFailure)
      command("grantStalePreview", JSONObject().put("id", staleId))
      resolver.openInputStream(staleUri)!!.use {
        assertArrayEquals(byteArrayOf(4, 5, 6, 7), it.readBytes())
      }
      assertTrue("The stale preview must be one-shot",
        runCatching { resolver.openInputStream(staleUri)?.use { it.readBytes() } }.isFailure)
      val refreshed = (command("beginDownload", JSONObject()
        .put("folderId", "fixture-folder").put("path", stalePath)
        .put("size", 4).put("modifiedMs", 2000).put("encrypted", false)) as Number).toInt()
      command("write", JSONObject().put("handle", refreshed).put("offset", 0)
        .put("bytes", JSONArray(listOf(4, 5, 6, 8))))
      command("finishDownload", JSONObject().put("handle", refreshed))
      resolver.openInputStream(staleUri)!!.use {
        assertArrayEquals(byteArrayOf(4, 5, 6, 8), it.readBytes())
      }
      val currentStatus = (command("cachedStatuses", JSONObject().put("folderId", "fixture-folder")
        .put("paths", JSONArray().put(stalePath))) as JSONArray).getJSONObject(0)
      assertTrue(currentStatus.getBoolean("available"))
      assertFalse(currentStatus.getBoolean("stale"))
      DocumentsContract.deleteDocument(resolver, staleUri)
      val renamedUri = DocumentsContract.renameDocument(resolver, downloadUri, "renamed.bin")!!
      resolver.openInputStream(renamedUri)!!.use { assertArrayEquals(byteArrayOf(1, 2, 3, 4), it.readBytes()) }
      DocumentsContract.deleteDocument(resolver, renamedUri)
      val afterDelete = command("list", JSONObject().put("id", folder)) as JSONArray
      assertFalse((0 until afterDelete.length()).map { afterDelete.getJSONObject(it) }.any { it.getString("name") == "renamed.bin" })
      val openReader = resolver.openFileDescriptor(uri, "r")!!
      assertTrue(VaultSecretStore(context).execute("documents", "load", null) == "synthetic-master")
      command("lock")
      assertEquals("locked", (command("status") as JSONObject).getJSONObject("vault").getString("phase"))
      try {
        java.io.FileInputStream(openReader.fileDescriptor).use {
          try { it.read(); fail("Locked document remained readable") } catch (_: java.io.IOException) { }
        }
      } finally { openReader.close() }
      command("unlock", JSONObject().put("password", "synthetic-master"))
      resolver.openInputStream(uri)!!.use { assertArrayEquals(expected, it.readBytes()) }
      if (InstrumentationRegistry.getArguments().getString("documentsRestartPhase") == "seed") {
        val interrupted = DocumentsContract.createDocument(resolver, folderUri, "application/octet-stream", "interrupted.bin")!!
        val id = DocumentsContract.getDocumentId(interrupted)
        val pending = (command("open", JSONObject().put("id", id).put("mode", "rwt")) as Number).toInt()
        command("write", JSONObject().put("handle", pending).put("offset", 0).put("bytes", JSONArray(listOf(7, 8, 9))))
        assertEquals(0, (command("stat", JSONObject().put("id", id)) as JSONObject).getInt("size"))
        // No subsequent lock/unlock, fsync or release may recover this in the same runtime.
        // The runner kills the process before opening the next phase.
      }
    } finally { context.unbindService(client.first) }
  }

  @Test fun biometricPolicyIsScopedAndDoesNotExposeTheUnlockSecret() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val store = VaultSecretStore(context)
    val disabled = store.execute("documents", "setBiometricEnabled", "false") as Map<*, *>
    assertEquals(false, disabled["enabled"])
    val status = store.biometricStatus("documents")
    assertEquals(false, status["enabled"])
    assertEquals(false, store.biometricStatus("other-profile")["enabled"])
    assumeTrue("Synthetic secure-store test requires an unlocked device", store.isDeviceUnlocked())
    store.execute("documents", "save", "synthetic-biometric-secret")
    store.execute("documents", "remove", null)
    assertNull(store.execute("documents", "load", null))
    assertEquals(false, store.biometricStatus("documents")["enabled"])
    if (status["available"] == true) {
      val enabled = store.execute("documents", "setBiometricEnabled", "true") as Map<*, *>
      assertEquals(true, enabled["enabled"])
      assertEquals(false, enabled.containsKey("secret"))
      store.execute("documents", "setBiometricEnabled", "false")
    }
  }

  @Test fun rememberedSecretSurvivesRebootPhase() {
    val phase = InstrumentationRegistry.getArguments().getString("vaultRebootPhase") ?: return
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val store = VaultSecretStore(context)
    assumeTrue("Keystore reboot test requires an unlocked device", store.isDeviceUnlocked())
    when (phase) {
      "seed" -> {
        store.execute("reboot-fixture", "remove", null)
        store.execute("reboot-fixture", "save", "synthetic-reboot-secret")
        assertEquals("synthetic-reboot-secret", store.execute("reboot-fixture", "load", null))
      }
      "load" -> try {
        assertEquals("synthetic-reboot-secret", store.execute("reboot-fixture", "load", null))
      } finally {
        store.execute("reboot-fixture", "remove", null)
      }
      else -> fail("Unknown Keystore reboot phase: $phase")
    }
  }

  @Test fun backgroundSessionRequestIsEncryptedAndCanBeReloadedByAnotherServiceInstance() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val store = BackgroundSessionStore(context)
    assumeTrue("Background-session persistence requires an unlocked device", VaultSecretStore(context).isDeviceUnlocked())
    val request = JSONObject()
      .put("operation", "connect")
      .put("options", JSONObject().put("host", "synthetic.invalid").put("port", 22000))
      .toString()
    val file = File(syncpeerPrivateStorageRoot(context.noBackupFilesDir),
      "syncpeer.vault.background-session.secret")
    try {
      store.clear()
      store.save(request)
      assertEquals(request, BackgroundSessionStore(context).load())
      if (file.exists()) {
        assertFalse("The persisted request must not be plaintext", String(file.readBytes(), Charsets.UTF_8).contains("synthetic.invalid"))
      }
    } finally {
      store.clear()
    }
    assertNull(store.load())
  }

  @Test fun supersededBackgroundSessionStopsStillSettle() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      // Wait for the document runtime so the stops take the service-worker path instead of
      // the "runtime not started" shortcut, then issue two overlapping stop requests.
      runtime.status().get(30, TimeUnit.SECONDS)
      val first = runtime.stopBackgroundSession()
      val second = runtime.stopBackgroundSession()
      // A superseded stop that leaves its future pending pinned the WebView foreground
      // handoff and kept the app from resuming its session.
      first.get(20, TimeUnit.SECONDS)
      second.get(20, TimeUnit.SECONDS)
    } finally {
      context.unbindService(client.first)
    }
  }

  @Test fun supersededBackgroundSessionStartsStillSettle() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    val release = CountDownLatch(1)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      assertTrue(runtime.blockSessionWorkerForTesting(release).await(3, TimeUnit.SECONDS))
      val first = runtime.startBackgroundSession(JSONObject().put("operation", "connect")
        .put("options", JSONObject().put("host", "synthetic-first.invalid").put("port", 22000)))
      val second = runtime.startBackgroundSession(JSONObject().put("operation", "connect")
        .put("options", JSONObject().put("host", "synthetic-second.invalid").put("port", 22000)))
      val stopped = runtime.stopBackgroundSession()
      // Supersession must complete both futures before the blocked worker executes.
      first.get(3, TimeUnit.SECONDS)
      second.get(3, TimeUnit.SECONDS)
      release.countDown()
      stopped.get(20, TimeUnit.SECONDS)
      assertNull(BackgroundSessionStore(context).load())
    } finally {
      release.countDown()
      context.unbindService(client.first)
    }
  }

  @Test fun uiConnectAcknowledgesImmediatelyWhileNativeWorkerIsBusy() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    val release = CountDownLatch(1)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      assertTrue(runtime.blockSessionWorkerForTesting(release).await(3, TimeUnit.SECONDS))
      val request = JSONObject().put("operation", "connect")
        .put("options", JSONObject().put("host", "synthetic.invalid").put("port", 22000))
      val reply = runtime.sessionCommand(request).get(2, TimeUnit.SECONDS)
      assertEquals("starting", reply.getJSONObject("result").getString("phase"))
    } finally {
      release.countDown()
      client.second.get(15, TimeUnit.SECONDS).sessionCommand(
        JSONObject().put("operation", "disconnect")).get(30, TimeUnit.SECONDS)
      context.unbindService(client.first)
    }
  }

  @Test fun nativeSessionStatusBypassesBlockedDocumentWorker() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    val release = CountDownLatch(1)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      assertTrue(runtime.blockSessionWorkerForTesting(release).await(3, TimeUnit.SECONDS))
      val request = JSONObject().put("operation", "status").put("protocolVersion", 1)
      val started = SystemClock.elapsedRealtime()
      val reply = runtime.sessionCommand(request).get(1, TimeUnit.SECONDS).getJSONObject("result")
      assertTrue("Native session status should bypass the blocked JS runtime",
        SystemClock.elapsedRealtime() - started < 1000)
      assertEquals(runtime.backgroundSessionStatus().getString("phase"), reply.getString("phase"))
      assertEquals(runtime.backgroundSessionStatus().getBoolean("active"), reply.getBoolean("active"))
      assertTrue("Status includes current authenticated peer state", reply.has("peerPhase"))
      assertTrue("Status must be revisioned", reply.has("revision"))
    } finally {
      release.countDown()
      context.unbindService(client.first)
    }
  }

  @Test fun pendingPeerConnectionDoesNotStarveDocumentStatus() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      runtime.command(JSONObject().put("operation", "status")).get(30, TimeUnit.SECONDS)
      val entered = CountDownLatch(1)
      val pending = runtime.pendingSessionEvaluationForTesting(entered)
      assertTrue("The network evaluation must start", entered.await(10, TimeUnit.SECONDS))
      val reply = runtime.command(JSONObject().put("operation", "status"))
        .get(3, TimeUnit.SECONDS)
      assertTrue(reply.getJSONObject("result").has("vault"))
      assertFalse("Network evaluation should still be pending", pending.isDone)
      assertEquals("completed", pending.get(8, TimeUnit.SECONDS))
    } finally {
      context.unbindService(client.first)
    }
  }

  @Test fun pendingFavoriteSyncDoesNotStarveDocumentStatus() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      runtime.command(JSONObject().put("operation", "status")).get(30, TimeUnit.SECONDS)
      val entered = CountDownLatch(1)
      val pending = runtime.pendingFavoriteSyncEvaluationForTesting(entered)
      assertTrue("Favorite directory walk must start", entered.await(10, TimeUnit.SECONDS))
      val reply = runtime.command(JSONObject().put("operation", "status")).get(3, TimeUnit.SECONDS)
      assertTrue(reply.getJSONObject("result").has("vault"))
      assertFalse("Favorite scan still pending", pending.isDone)
      assertEquals("completed", pending.get(8, TimeUnit.SECONDS))
    } finally {
      context.unbindService(client.first)
    }
  }

  @Test fun sessionStatusBusReplaysLatestSnapshotWithMonotonicRevisions() {
    val events = java.util.concurrent.CopyOnWriteArrayList<SessionStatusSnapshot>()
    val unsubscribe = SessionStatusBus.subscribe { events.add(it) }
    try {
      val revision = (events.lastOrNull()?.revision ?: 0L) + 1
      SessionStatusBus.publish(SessionStatusSnapshot(
        revision = revision,
        phase = "connected",
        active = true,
        foreground = true,
        error = null,
        peerPhase = "reconnecting",
        peerError = "Peer is reconnecting.",
        updatedAtMs = System.currentTimeMillis(),
        sync = FavoriteSyncSnapshot(runId = 3, stage = "download", folderOrdinal = 1,
          folderCount = 2, itemOrdinal = 3, itemCount = 5, elapsedMs = 12200),
      ))
      assertEquals(revision, events.last().revision)
      assertEquals("reconnecting", events.last().peerPhase)
      val telemetry = events.last().toEvent()["sync"] as Map<*, *>
      assertEquals("download", telemetry["stage"])
      assertEquals(3L, telemetry["runId"])
      assertFalse("Paths and peer identifiers must not be exported", telemetry.containsKey("path"))
      assertFalse(telemetry.containsKey("folderId"))
      assertEquals("Peer is reconnecting.", SessionStatusBus.current()?.peerError)
    } finally {
      unsubscribe()
    }
  }

  @Test fun sessionStatusRevisionsAdvanceWhenTheServiceChangesPhase() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      val before = runtime.backgroundSessionStatus().getLong("revision")
      runtime.sessionCommand(JSONObject().put("operation", "disarmBackground"))
        .get(20, TimeUnit.SECONDS)
      val after = runtime.backgroundSessionStatus()
      assertTrue("service status revisions must advance", after.getLong("revision") > before)
      assertTrue(after.getBoolean("foreground") == false)
    } finally {
      context.unbindService(client.first)
    }
  }

  @Test fun transferProgressWithUuidIdDoesNotCrashDocumentRuntime() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      runtime.status().get(30, TimeUnit.SECONDS)
      val result = runtime.evaluate("""
        const port = await android.getNamedPort("network");
        const reply = await new Promise((resolve, reject) => {
          port.onmessage = message => resolve(JSON.parse(message.data ?? message.string));
          port.postMessage(JSON.stringify({
            __portId: 73,
            operation: "transferJobProgress",
            id: "6a6867aa-005e-4749-aad1-a188e176bad5",
            phase: "queued",
            transferredBytes: 0,
            totalBytes: 1
          }));
        });
        if (reply.id !== 73 || !("result" in reply)) throw Error("Transfer request was not acknowledged");
        return "acknowledged";
      """.trimIndent(), ByteArray(0)).get(30, TimeUnit.SECONDS)
      assertEquals("acknowledged", result)
    } finally {
      context.unbindService(client.first)
    }
  }

  @Test fun vaultReopensAfterProcessRestart() {
    val phase = InstrumentationRegistry.getArguments().getString("documentsRestartPhase") ?: return
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      fun command(operation: String, values: JSONObject = JSONObject()) =
        runtime.command(values.put("operation", operation)).get(30, TimeUnit.SECONDS).getJSONObject("result")
      val status = command("status")
      assertEquals(if (phase == "locked") "locked" else "unlocked", status.getJSONObject("vault").getString("phase"))
      assertEquals(1, status.getJSONArray("folders").length())
      if (phase != "locked") {
        val folders = runtime.command(JSONObject().put("operation", "list").put("id", "syncpeer-root"))
          .get(30, TimeUnit.SECONDS).getJSONArray("result")
        val files = runtime.command(JSONObject().put("operation", "list").put("id", folders.getJSONObject(0).getString("id")))
          .get(30, TimeUnit.SECONDS).getJSONArray("result")
        assertTrue(files.length() > 0)
        val sample = (0 until files.length()).map { files.getJSONObject(it) }.first { it.getString("name").startsWith("sample-") }
        assertEquals(folders.getJSONObject(0).getString("id") + sample.getString("name"), sample.getString("id"))
        val uri = DocumentsContract.buildDocumentUri("${context.packageName}.documents", sample.getString("id"))
        context.contentResolver.openInputStream(uri)!!.use { input ->
          assertArrayEquals(ByteArray(131075) { (it % 251).toByte() }, input.readBytes())
        }
        val interrupted = (0 until files.length()).map { files.getJSONObject(it) }.first { it.getString("name") == "interrupted.bin" }
        val recoveredUri = DocumentsContract.buildDocumentUri("${context.packageName}.documents", interrupted.getString("id"))
        context.contentResolver.openInputStream(recoveredUri)!!.use { assertArrayEquals(byteArrayOf(7, 8, 9), it.readBytes()) }
      }
      if (phase == "lock") command("lock")
      if (phase == "locked") command("unlock", JSONObject().put("password", "synthetic-master"))
    } finally { context.unbindService(client.first) }
  }

  @Test fun sharedCoreEncryptsAndReadsAcrossBlocksWithoutAnActivity() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      val status = runtime.status().get(30, TimeUnit.SECONDS)
      assumeTrue("Document runtime unavailable: ${status.phase}", status.phase == "locked")
      val content = ByteArray(131075) { (it % 251).toByte() }
      val hashes = JSONArray(listOf(content.copyOfRange(0, 131072), content.copyOfRange(131072, content.size))
        .map { chunk -> JSONArray(MessageDigest.getInstance("SHA-256").digest(chunk).map { it.toInt() and 255 }) })
      val input = JSONObject().put("hashes", hashes).toString().toByteArray(Charsets.UTF_8)
      val result = runtime.evaluate("""
        const core = globalThis.syncpeerDocumentsCore;
        const folder = await core.deriveUntrustedFolderCrypto("fixture-folder", "synthetic-password");
        const bytes = new Uint8Array(131075).map((_, i) => i % 251);
        const fileInfo = { name: "synthetic-file", type: 0, size: bytes.length,
          blocks: [0, 131072].map((offset, i) => ({offset, size: Math.min(131072, bytes.length-offset), hash: new Uint8Array(input.hashes[i])})) };
        let stored;
        const { sink, encrypted } = await core.createEncryptedDownloadSink({fileInfo, folderKey: folder.folderKey,
          randomBytes: size => new Uint8Array(size).fill(7),
          createSink: async (_, size) => {
            stored = new Uint8Array(size);
            return {write: async (offset, chunk) => stored.set(chunk, offset), commit: async () => {}, abort: async () => {}};
          }});
        await sink.write(0, bytes);
        await sink.commit();
        const source = {size: stored.length, readRange: async (offset, size) => stored.slice(offset, offset+size)};
        const metadata = await core.loadEncryptedDiskMetadata(source, encrypted.name, folder.folderKey);
        try {
          const range = await core.readEncryptedDiskRange(source, metadata, 131070, 5);
          if (!range.every((byte, i) => byte === bytes[131070+i])) throw Error("Range mismatch");
          stored[1] ^= 1;
          let rejected = false;
          try { await core.readEncryptedDiskRange(source, metadata, 0, 4); } catch { rejected = true; }
          if (!rejected) throw Error("Corrupt ciphertext accepted");
          return "verified";
        } finally { metadata.fileKey.fill(0); folder.folderKey.fill(0); }
      """.trimIndent(), input).get(30, TimeUnit.SECONDS)
      assertEquals("verified", result)
    } finally { context.unbindService(client.first) }
  }

  @Test fun applicationClientsShareOneRuntimeWithoutAnActivity() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val first = connect(context)
    val second = connect(context)
    try {
      val a = first.second.get(15, TimeUnit.SECONDS)
      val b = second.second.get(15, TimeUnit.SECONDS)
      assertSame(a, b)
      // Abandoning one caller's request must not cancel shared initialization.
      a.status().cancel(true)
      val status = a.status().get(30, TimeUnit.SECONDS)
      println("Document runtime: ${status.phase}; missing features: ${status.missingFeatures}")
      assertEquals(status, b.status().get(5, TimeUnit.SECONDS))
      assertTrue(status.phase in listOf("locked", "unsupported", "error"))
      assertFalse("Engine initialization failed: ${status.failureType}", status.phase == "error")
      if (status.phase == "locked") {
        assertTrue(status.missingFeatures.isEmpty())
      } else {
        assertTrue(status.summary.isNotBlank())
      }
      if (InstrumentationRegistry.getArguments().getString("requireDocumentRuntime") == "true") {
        assertEquals("Document runtime acceptance requires a supporting WebView", "locked", status.phase)
      }
      // A disappearing UI client must not destroy another caller's runtime.
      context.unbindService(first.first)
      assertEquals(status, b.status().get(5, TimeUnit.SECONDS))
      checkProviderStatus(context, status.summary)
    } finally {
      runCatching { context.unbindService(first.first) }
      context.unbindService(second.first)
    }
  }

  @Test fun documentRuntimeRecoversAfterItsJavaScriptIsolateStops() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      assumeTrue(runtime.status().get(30, TimeUnit.SECONDS).phase == "locked")
      val recovery = runtime.restartForTesting()
      assertSame(recovery, runtime.restartForTesting())
      assertEquals("locked", recovery.get(30, TimeUnit.SECONDS).phase)
      val result = runtime.command(JSONObject().put("operation", "status")).get(30, TimeUnit.SECONDS)
      assertTrue(result.getJSONObject("result").getJSONObject("vault").getString("phase") in
        listOf("uninitialized", "locked", "unlocked"))
    } finally { context.unbindService(client.first) }
  }

  @Test fun headlessWebViewFallbackRunsTheSharedCoreWithoutAnActivity() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      assumeTrue(runtime.status().get(30, TimeUnit.SECONDS).phase == "locked")
      assertEquals("locked", runtime.forceWebViewForTesting().get(30, TimeUnit.SECONDS).phase)
      assertEquals(DocumentRuntimeKind.WEB_VIEW, runtime.runtimeKindForTesting())
      assertEquals("true,true,3,7", runtime.evaluate(
        "const source = { bytes: new Uint8Array([3, 7]) }; const copy = structuredClone(source); " +
          "return [copy !== source, copy.bytes !== source.bytes, copy.bytes[0], copy.bytes[1]].join(',');",
        "{}".toByteArray(),
      ).get(30, TimeUnit.SECONDS))
      val result = runtime.command(JSONObject().put("operation", "status")).get(30, TimeUnit.SECONDS)
      assertTrue(result.getJSONObject("result").has("vault"))
    } finally { context.unbindService(client.first) }
  }

  @Test fun repeatedRuntimeStartupFailuresExhaustTheirRetryBudget() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val client = connect(context)
    try {
      val runtime = client.second.get(15, TimeUnit.SECONDS)
      assumeTrue(runtime.status().get(30, TimeUnit.SECONDS).phase == "locked")
      runtime.injectRecoveryFailuresForTesting(6)
      val started = SystemClock.elapsedRealtime()
      assertEquals("error", runtime.restartForTesting().get(10, TimeUnit.SECONDS).phase)
      val deadline = started + 50_000
      var status = runtime.status().get(5, TimeUnit.SECONDS)
      while (runtime.injectedRecoveryAttemptsForTesting() < 6 && SystemClock.elapsedRealtime() < deadline) {
        Thread.sleep(250)
        status = runtime.status().get(5, TimeUnit.SECONDS)
      }
      assertEquals("error", status.phase)
      assertTrue(status.summary.contains("could not recover"))
      assertEquals(6, runtime.injectedRecoveryAttemptsForTesting())
      assertTrue(SystemClock.elapsedRealtime() - started >= 30_000)
      Thread.sleep(1_500)
      assertEquals(6, runtime.injectedRecoveryAttemptsForTesting())
      // Restore this shared test process after proving that automatic retries stop.
      assertEquals("locked", runtime.resetRecoveryBudgetForTesting().get(30, TimeUnit.SECONDS).phase)
    } finally {
      context.unbindService(client.first)
    }
  }

  private fun checkProviderStatus(context: Context, expected: String) {
    val roots = DocumentsContract.buildRootsUri("${context.packageName}.documents")
    val changed = CompletableFuture<Unit>()
    val observer = object : ContentObserver(null) {
      override fun onChange(selfChange: Boolean) { changed.complete(Unit) }
    }
    context.contentResolver.registerContentObserver(roots, false, observer)
    try {
      val alreadyReady = context.contentResolver.query(roots, null, null, null, null)!!.use { cursor ->
        cursor.moveToFirst() && cursor.getString(cursor.getColumnIndexOrThrow(DocumentsContract.Root.COLUMN_SUMMARY)) == expected
      }
      if (!alreadyReady) changed.get(15, TimeUnit.SECONDS)
      context.contentResolver.query(roots, null, null, null, null)!!.use { cursor ->
        assertTrue(cursor.moveToFirst())
        assertEquals(expected, cursor.getString(cursor.getColumnIndexOrThrow(DocumentsContract.Root.COLUMN_SUMMARY)))
        // DocumentsUI renders no icon for resource 0; the root reuses the application icon.
        // The library test APK declares no icon of its own, so only compare the source.
        val icon = cursor.getInt(cursor.getColumnIndexOrThrow(DocumentsContract.Root.COLUMN_ICON))
        assertEquals("the document root must reuse the application icon",
          context.applicationInfo.icon, icon)
        if (icon != 0) assertNotNull(context.resources.getDrawable(icon, null))
      }
    } finally {
      context.contentResolver.unregisterContentObserver(observer)
    }
  }

  private fun connect(context: Context): Pair<ServiceConnection, CompletableFuture<DocumentRuntimeService.RuntimeBinder>> {
    // Standalone plugin instrumentation does not build Rust. Fail immediately rather
    // than masking a missing JNI fixture as a 30-second document-runtime timeout.
    try { System.loadLibrary("tauri_shell_lib") }
    catch (error: UnsatisfiedLinkError) {
      throw AssertionError("Native libtauri_shell_lib.so is missing from the instrumentation APK. " +
        "Build the Android Rust library and stage it in gen/android/app/src/main/jniLibs for this ABI.", error)
    }
    val result = CompletableFuture<DocumentRuntimeService.RuntimeBinder>()
    val connection = object : ServiceConnection {
      override fun onServiceConnected(name: ComponentName, service: IBinder) {
        result.complete(service as DocumentRuntimeService.RuntimeBinder)
      }
      override fun onServiceDisconnected(name: ComponentName) {
        result.completeExceptionally(IllegalStateException("Runtime service disconnected"))
      }
    }
    assertTrue(context.bindService(Intent(context, DocumentRuntimeService::class.java), connection, Context.BIND_AUTO_CREATE))
    return connection to result
  }
}

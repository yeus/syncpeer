package dev.syncpeer.plugin.android

import android.Manifest
import android.app.Application
import android.content.ClipData
import android.content.ContentUris
import android.content.ContentValues
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.BatteryManager
import android.os.PowerManager
import android.provider.Settings
import android.os.Bundle
import android.os.PersistableBundle
import android.webkit.WebView
import android.app.Activity
import android.app.ActivityManager
import androidx.appcompat.app.AppCompatActivity
import android.content.Context
import android.content.ServiceConnection
import android.os.IBinder
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.os.Environment
import android.provider.DocumentsContract
import org.json.JSONObject
import androidx.activity.result.ActivityResult
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.documentfile.provider.DocumentFile
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileInputStream
import java.io.RandomAccessFile
import java.util.concurrent.atomic.AtomicBoolean

@InvokeArg
class DocumentCommandArgs {
  var request: String = ""
}

@InvokeArg
class VaultSecretArgs {
  var profileId: String = ""
  var operation: String = ""
  var secret: String? = null
}

@InvokeArg
class BiometricAuthArgs {
  var profileId: String = ""
  var enabled: Boolean = false
}

@InvokeArg
class OpenWithChooserArgs {
  var path: String = ""
  var mimeType: String? = null
  var chooserTitle: String? = null
}

@InvokeArg
class SafWriteFileArgs {
  var treeUri: String = ""
  var relativePath: String = ""
  var bytes: List<Int> = emptyList()
  var mimeType: String? = null
}

@InvokeArg
class SafCopyFileArgs {
  var treeUri: String = ""
  var relativePath: String = ""
  var sourcePath: String = ""
  var mimeType: String? = null
}

@InvokeArg
class TransferServiceArgs {
  var label: String = "File transfer"
}

@InvokeArg
class TransferNotificationArgs {
  var title: String = "Syncpeer transfer"
  var body: String = "File transfer"
  var progress: Int? = null
  var ongoing: Boolean = true
  var cancellable: Boolean = false
}

@InvokeArg
class BackgroundSessionArgs {
  var request: String = ""
}

@InvokeArg
class NativeFolderArgs {
  var treeUri: String = ""
}

@InvokeArg
class NativeFolderDirectArgs {
  var path: String = ""
}

@InvokeArg
class NativeFolderIdArgs {
  var rootId: String = ""
}

@InvokeArg
class SafPathArgs {
  var treeUri: String = ""
  var relativePath: String = ""
  var openParent: Boolean = false
}

@InvokeArg
class SafRange {
  var offset: Long = 0
  var size: Long = 0
}

@InvokeArg
class SafRangesArgs {
  var treeUri: String = ""
  var relativePath: String = ""
  var targetPath: String? = null
  var ranges: List<SafRange> = emptyList()
}

@InvokeArg
class AndroidContactUpsertArgs {
  var contactId: String? = null
  var displayName: String = ""
  var note: String? = null
  var phones: List<String> = emptyList()
  var emails: List<String> = emptyList()
}

@InvokeArg
class AndroidContactDeleteArgs {
  var contactId: String = ""
}

@InvokeArg
class AndroidCalendarListArgs {
  var startMs: Long? = null
  var endMs: Long? = null
}

@InvokeArg
class AndroidCalendarUpsertArgs {
  var eventId: String? = null
  var calendarId: String? = null
  var title: String = ""
  var description: String? = null
  var location: String? = null
  var startMs: Long = 0
  var endMs: Long = 0
  var allDay: Boolean = false
}

@InvokeArg
class AndroidCalendarDeleteArgs {
  var eventId: String = ""
}

@InvokeArg
class AndroidSystemSettingsArgs {
  var target: String = ""
}

@TauriPlugin
class SyncpeerAndroidPlugin(private val activity: Activity) : Plugin(activity) {
  private val vaultSecrets by lazy { VaultSecretStore(activity.applicationContext) }
  private val diagnosticJournal by lazy { DiagnosticLogJournal(activity.applicationContext) }
  private val diagnosticExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { job ->
    Thread(job, "syncpeer-diagnostics").apply { isDaemon = true }
  }

  /** Direct plugin IPC, independent of the service's single runtime worker.
   * Log reads work even when vault unlock or peer synchronization has failed. */
  @Command
  fun diagnosticLogs(invoke: Invoke) {
    val raw = try { invoke.parseArgs(DocumentCommandArgs::class.java).request }
      catch (_: Exception) { invoke.reject("Invalid diagnostic log request."); return }
    if (raw.length > 160 * 1024) { invoke.reject("Diagnostic batch is too large."); return }
    diagnosticExecutor.execute {
      try {
        val input = JSONObject(raw)
        val store = diagnosticJournal
        val result = when (input.optString("operation")) {
          "start" -> store.startRun(input.getString("runId")).also { result ->
            result.put("nativePid", android.os.Process.myPid())
            val previousExit = DiagnosticLogJournal.recordPreviousProcessExit(
              activity.applicationContext, store, input.getString("runId"))
            if (previousExit != null) result.put("previousExit", previousExit)
          }
          "append" -> {
            val entries = input.getJSONArray("items")
            store.append((0 until entries.length()).map { entries.getJSONObject(it) })
            JSONObject().put("saved", entries.length())
          }
          "list" -> JSONObject().put("runs", store.listRuns())
          "recentNative" -> DiagnosticLogJournal.recentNativeTrace(
            input.getString("runId"), input.optInt("limit", 400))
          "recentHistory" -> store.recentHistory(
            input.getString("runId"), input.optInt("limit", 160))
          "read" -> store.readRun(input.getString("runId"), input.optInt("offset", 0),
            input.optInt("limit", 100))
          "release" -> { store.releaseHistory(); JSONObject().put("released", true) }
          else -> throw IllegalArgumentException("Unknown diagnostic operation.")
        }
        invoke.resolve(app.tauri.plugin.JSObject(result.toString()))
      } catch (error: Exception) {
        // Log only class names, never exception messages or potentially private paths.
        android.util.Log.e("SyncpeerDiagnostics",
          "Journal operation failed: " + error.javaClass.simpleName +
            " (cause: " + (error.cause?.javaClass?.simpleName ?: "none") + ")")
        invoke.reject("Encrypted diagnostic log storage failed: " + error.javaClass.simpleName)
      }
    }
  }

  @Command
  fun resetLocalData(invoke: Invoke) {
    val manager = activity.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    if (!manager.clearApplicationUserData()) invoke.reject("Android could not clear Syncpeer local data.")
    // A successful request clears the app's own private data and terminates its process.
  }

  /** Read-only device policy diagnostics; these settings do not prove the service is alive. */
  @Command
  fun androidReadiness(invoke: Invoke) {
    try {
      val power = activity.getSystemService(PowerManager::class.java)
      val processes = activity.getSystemService(ActivityManager::class.java)
      val connectivity = activity.getSystemService(ConnectivityManager::class.java)
      val battery = activity.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
      val batteryLevel = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
      val batteryScale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
      val batteryPercent = if (batteryLevel >= 0 && batteryScale > 0)
        batteryLevel * 100 / batteryScale else null
      val batteryStatus = battery?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
      val charging = batteryStatus == BatteryManager.BATTERY_STATUS_CHARGING ||
        batteryStatus == BatteryManager.BATTERY_STATUS_FULL
      val interruption = runCatching {
        activity.getSystemService(android.app.NotificationManager::class.java)?.currentInterruptionFilter
      }.getOrNull()
      val notificationsAllowed = NotificationManagerCompat.from(activity).areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
          ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
      invoke.resolve(app.tauri.plugin.JSObject()
        .put("notifications", notificationsAllowed)
        .put("batteryOptimizationExempt", power?.isIgnoringBatteryOptimizations(activity.packageName) ?: false)
        .put("powerSaverEnabled", power?.isPowerSaveMode ?: false)
        .put("backgroundRestricted", Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && processes?.isBackgroundRestricted == true)
        .put("dataSaverEnabled", Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
          connectivity?.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED)
        .put("batteryPercent", batteryPercent ?: JSONObject.NULL)
        .put("batteryCharging", charging)
        .put("deviceIdle", power?.isDeviceIdleMode ?: false)
        .put("screenInteractive", power?.isInteractive ?: true)
        .put("doNotDisturbEnabled", interruption?.let {
          it != android.app.NotificationManager.INTERRUPTION_FILTER_ALL &&
            it != android.app.NotificationManager.INTERRUPTION_FILTER_UNKNOWN
        } ?: JSONObject.NULL))
    } catch (_: Exception) { invoke.reject("Android restrictions could not be checked.") }
  }

  @Command
  fun openAndroidSystemSettings(invoke: Invoke) {
    val target = try { invoke.parseArgs(AndroidSystemSettingsArgs::class.java).target }
      catch (_: Exception) { invoke.reject("Invalid Android settings destination."); return }
    val appDetails = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.parse("package:${activity.packageName}"))
    val destination = when (target) {
      "app" -> appDetails
      "notifications" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
        .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
      "battery" -> Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
      "power-saver" -> Intent(Settings.ACTION_BATTERY_SAVER_SETTINGS)
      "data-saver" -> Intent(Settings.ACTION_IGNORE_BACKGROUND_DATA_RESTRICTIONS_SETTINGS,
        Uri.parse("package:${activity.packageName}"))
      else -> { invoke.reject("Invalid Android settings destination."); return }
    }
    activity.runOnUiThread {
      try {
        runCatching { activity.startActivity(destination) }
          .getOrElse { activity.startActivity(appDetails) }
        invoke.resolve(app.tauri.plugin.JSObject())
      } catch (_: Exception) { invoke.reject("Android settings could not be opened.") }
    }
  }

  @Command
  fun documentCommand(invoke: Invoke) {
    val args = invoke.parseArgs(DocumentCommandArgs::class.java)
    if (args.request.length > 1024 * 1024) {
      invoke.reject("Document access requires Android 8 or newer and a supported WebView."); return
    }
    // Provider and service own the lifetime; never block the main thread while binding.
    Thread {
      try {
        val uri = Uri.parse("content://${activity.packageName}.documents")
        val request = JSONObject(args.request)
        val privateRoot = prepareSyncpeerPrivateStorageRoot(activity.noBackupFilesDir)
        // A never-configured vault must not require JavaScriptEngine just to use the legacy cache.
        // Keep the canonical status shape because the cache reads the vault phase.
        if (request.optString("operation") == "cacheRegistrations" && !File(privateRoot, "documents/profile").exists()) {
          invoke.resolve(app.tauri.plugin.JSObject(
            "{\"result\":{\"vault\":{\"phase\":\"uninitialized\"},\"folders\":[]}}"))
          return@Thread
        }
        if (Build.VERSION.SDK_INT < 26) {
          invoke.reject("Document access requires Android 8 or newer."); return@Thread
        }
        val show = request.optString("operation") == "show"
        val previewStale = show && request.optBoolean("previewStale", false)
        if (previewStale) {
          val preview = JSONObject().put("operation", "grantStalePreview").put("id", request.getString("id"))
          activity.applicationContext.contentResolver.call(uri, "syncpeerDocumentCommand", preview.toString(), null)
        }
        if (show) request.put("operation", "stat")
        val result = activity.applicationContext.contentResolver.call(uri, "syncpeerDocumentCommand", request.toString(), null)
        if (show) {
          val metadata = JSONObject(checkNotNull(result?.getString("result"))).getJSONObject("result")
          val canonicalId = metadata.getString("id")
          val directory = metadata.getBoolean("directory")
          val mime = if (directory) DocumentsContract.Document.MIME_TYPE_DIR else guessMimeType(metadata.getString("name"))
          val authority = "${activity.packageName}.documents"
          val treeId = treeDocumentId(canonicalId, directory)
          val treeUri = treeId?.let { DocumentsContract.buildTreeDocumentUri(authority, it) }
          val document = if (treeUri == null) DocumentsContract.buildDocumentUri(authority, canonicalId)
            else DocumentsContract.buildDocumentUriUsingTree(treeUri, canonicalId)
          // Keep the grant after the launching task dies; editors such as
          // KeePass2Android persist this URI and reopen it hours later. The
          // tree grant covers the containing folder, so replacing the file
          // does not revoke the editor's persistent access.
          val grantFlags = safOpenWithFlags(directory,
            !previewStale && metadata.optBoolean("available", true), treeGrant = treeUri != null)
          val intent = Intent(Intent.ACTION_VIEW).setDataAndType(document, mime)
            .addFlags(grantFlags)
          if (treeUri != null) intent.clipData = ClipData.newRawUri("Syncpeer folder", treeUri)
          // A directory of a real local folder opens the user's own directory.
          // Syncpeer's provider view stays the fallback when that cannot be shown.
          val native = if (!directory || !metadata.has("nativeRootId")) null else
            runCatching { nativeDirectoryIntent(metadata.getString("nativeRootId"), canonicalId) }.getOrNull()
          activity.runOnUiThread {
            try {
              if (native == null || runCatching { activity.startActivity(native) }.isFailure) {
                if (native != null) DiagnosticLogJournal.recordNative(activity.applicationContext,
                  "native.document.native_view_fallback", "warning", JSONObject())
                activity.startActivity(if (directory) intent else Intent.createChooser(intent, "Open with"))
              }
              invoke.resolve()
            }
            catch (_: Exception) { invoke.reject("No application can open this document.") }
          }
          return@Thread
        }
        invoke.resolve(app.tauri.plugin.JSObject(checkNotNull(result?.getString("result"))))
      } catch (error: Exception) {
        val types = generateSequence(error as Throwable?) { it.cause }.take(4)
          .joinToString(",") { it.javaClass.simpleName }
        val operation = runCatching { JSONObject(args.request).optString("operation") }
          .getOrNull()?.takeIf { it.matches(Regex("[A-Za-z]{1,48}")) } ?: "other"
        // The provider intentionally masks Java/JS error messages; retain
        // only safe cause classes and operation for production incident reports.
        DiagnosticLogJournal.recordNative(activity.applicationContext,
          "native.document.bridge_failed", "error",
           JSONObject().put("operation", operation).put("exceptionTypes", types)
             .put("failureCategory", documentStorageFailureCategory(error)))
        if (activity.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0)
          android.util.Log.w("SyncpeerRuntime", "document command failed: $types")
        invoke.reject(documentCommandRejectionMessage(error))
      }
    }.start()
  }

  /** UI-facing command bridge to the service's one TypeScript peer-session owner. */
  @Command
  fun sessionCommand(invoke: Invoke) {
    val args = invoke.parseArgs(DocumentCommandArgs::class.java)
    if (args.request.length > 1024 * 1024) {
      invoke.reject("Session command exceeds the IPC limit."); return
    }
    Thread {
      try {
        // Explicit opt-out also disarms the Activity pause callback, without
        // stopping the foreground service-owned peer socket.
        if (JSONObject(args.request).optString("operation") == "disarmBackground") {
          backgroundSessionHandoff.clear()
        }
        val uri = Uri.parse("content://${activity.packageName}.documents")
        val response = activity.applicationContext.contentResolver.call(
          uri, "syncpeerSessionCommand", args.request, null)
        invoke.resolve(app.tauri.plugin.JSObject(checkNotNull(response?.getString("result"))))
      } catch (error: Exception) {
        if (activity.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
          val operation = runCatching { JSONObject(args.request).optString("operation") }
            .getOrDefault("unknown").takeIf { it.matches(Regex("[A-Za-z]{1,48}")) } ?: "unknown"
          val classes = generateSequence(error as Throwable?) { it.cause }.take(5)
            .joinToString(">") { it.javaClass.simpleName }
          android.util.Log.w("SyncpeerRuntime", "session.bridge.failed operation=$operation causes=$classes")
        }
        invoke.reject(privateStorageFailureMessage(error)
          ?: sessionFailureMessage(error)
          ?: "The Android peer session is unavailable.")
      }
    }.start()
  }

  /** Keeps actionable session errors while hiding raw transport and credential details. */
  private fun sessionFailureMessage(error: Throwable): String? {
    val safe = listOf(
      "No service-owned peer session",
      "Peer is no longer connected",
      "Peer was removed from the trusted device list",
      "Peer identity is revoked, retired, or not authorized for this connection",
      "This peer is not paired or has been removed from this personal space",
      "Unknown remote session command",
      "Invalid remote",
      "Invalid service",
      "Invalid upload",
      "Invalid focused",
      "Remote directory entry is too large",
      "Android service could not establish a peer session",
      "Peer session was replaced during connection",
      "Connection attempt was cancelled",
    )
    var current: Throwable? = error
    while (current != null) {
      prefixedSessionFailureText(current.message)?.let { return it }
      val message = current.message
      if (message != null && message.length <= 512 && safe.any(message::contains)) return message
      current = current.cause
    }
    return null
  }

  @Command
  fun releaseLocalCopy(invoke: Invoke) {
    val args = invoke.parseArgs(DocumentCommandArgs::class.java)
    if (args.request.length > 4096) { invoke.reject("Invalid local release request."); return }
    Thread {
      try {
        val request = JSONObject(args.request)
        check(request.optString("mode") in listOf("safe", "dangerous")) { "Invalid local release mode." }
        request.put("operation", "releaseLocalCopy")
        val uri = Uri.parse("content://${activity.packageName}.documents")
        val result = activity.applicationContext.contentResolver.call(uri, "syncpeerReleaseLocalCopy", request.toString(), null)
        invoke.resolve(app.tauri.plugin.JSObject(checkNotNull(result?.getString("result"))))
      } catch (error: Exception) {
        invoke.reject(privateStorageFailureMessage(error) ?: error.message ?: error.cause?.message
          ?: "Local copy release failed; the signed decision remains recoverable.")
      }
    }.start()
  }

  @Command
  fun vaultSecret(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(VaultSecretArgs::class.java)
      val result = vaultSecrets.execute(args.profileId, args.operation, args.secret)
      if (result == null) invoke.resolve() else invoke.resolveObject(result)
    } catch (error: Exception) {
      invoke.reject(privateStorageFailureMessage(error)
        ?: "Protected credential operation failed; use manual unlock.")
    }
  }

  @Command
  fun biometricStatus(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(VaultSecretArgs::class.java)
      invoke.resolveObject(vaultSecrets.biometricStatus(args.profileId))
    } catch (_: Exception) { invoke.reject("Biometric status is unavailable.") }
  }

  @Command
  fun biometricSetEnabled(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(BiometricAuthArgs::class.java)
      invoke.resolveObject(vaultSecrets.execute(args.profileId, "setBiometricEnabled", args.enabled.toString()) as Any)
    } catch (_: Exception) { invoke.reject("Biometric setting could not be saved.") }
  }

  @Command
  fun biometricAuthenticate(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(BiometricAuthArgs::class.java)
      check(vaultSecrets.biometricStatus(args.profileId)["available"] == true) { "Biometric unlock is unavailable" }
      if (android.os.Build.VERSION.SDK_INT < 28) throw IllegalStateException("Biometric unlock is unavailable")
      val completed = AtomicBoolean(false)
      val executor = androidx.core.content.ContextCompat.getMainExecutor(activity)
      val callback = object : android.hardware.biometrics.BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: android.hardware.biometrics.BiometricPrompt.AuthenticationResult) {
          if (completed.compareAndSet(false, true)) invoke.resolveObject(mapOf("authenticated" to true))
        }
        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          if (completed.compareAndSet(false, true)) invoke.reject("Biometric authentication was not completed.")
        }
      }
      val builder = android.hardware.biometrics.BiometricPrompt.Builder(activity)
        .setTitle("Unlock Syncpeer")
        .setSubtitle("Confirm your identity to open Syncpeer")
      if (android.os.Build.VERSION.SDK_INT >= 30) {
        builder.setAllowedAuthenticators(
          android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG or
            android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL,
        )
      } else {
        builder.setNegativeButton("Cancel", executor) { _, _ ->
          if (completed.compareAndSet(false, true)) invoke.reject("Biometric authentication was not completed.")
        }
      }
      builder.build().authenticate(android.os.CancellationSignal(), executor, callback)
    } catch (error: Exception) { invoke.reject("Biometric authentication is unavailable.") }
  }
  private var multicastLock: WifiManager.MulticastLock? = null
  private var sessionStatusSubscription: (() -> Unit)? = null
  private var incomingPeerSubscription: (() -> Unit)? = null
  private var notificationCancellationPending = false
  private val backgroundSessionHandoff = BackgroundSessionHandoff()
  @Volatile private var backgroundActivityPaused = false
  private var backgroundLifecycleRegistered = false
  private val backgroundLifecycleCallbacks = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityPaused(paused: Activity) {
      if (paused !== activity) return
      backgroundActivityPaused = true
      try {
        backgroundSessionHandoff.startPrepared(::startPreparedBackgroundSession)
      } catch (error: Exception) {
        if (activity.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
          android.util.Log.w("SyncpeerRuntime", "native background handoff failed: ${error.javaClass.simpleName}")
        }
      }
    }
    override fun onActivityDestroyed(destroyed: Activity) {
      if (destroyed !== activity || !backgroundLifecycleRegistered) return
      activity.application.unregisterActivityLifecycleCallbacks(this)
      backgroundLifecycleRegistered = false
      backgroundActivityPaused = false
      backgroundSessionHandoff.clear()
    }
    override fun onActivityCreated(created: Activity, state: Bundle?) = Unit
    override fun onActivityStarted(started: Activity) = Unit
    override fun onActivityResumed(resumed: Activity) {
      if (resumed === activity) backgroundActivityPaused = false
    }
    override fun onActivityStopped(stopped: Activity) = Unit
    override fun onActivitySaveInstanceState(current: Activity, state: Bundle) = Unit
  }
  override fun load(webView: WebView) {
    super.load(webView)
    DiagnosticLogJournal.installCrashHandler(activity.applicationContext)
    if (!backgroundLifecycleRegistered) {
      activity.application.registerActivityLifecycleCallbacks(backgroundLifecycleCallbacks)
      backgroundLifecycleRegistered = true
    }
    if (sessionStatusSubscription == null) {
      sessionStatusSubscription = SessionStatusBus.subscribe { snapshot ->
        runCatching { activity.runOnUiThread {
          runCatching { triggerObject("sessionStatus", snapshot.toEvent()) }
        } }
      }
    }
    if (incomingPeerSubscription == null) {
      incomingPeerSubscription = IncomingPeerBus.subscribe { deviceId ->
        runCatching { activity.runOnUiThread {
          runCatching { triggerObject("pendingPeer", mapOf("deviceId" to deviceId)) }
        } }
      }
    }
    if (activity.intent?.action == SyncpeerTransferConstants.ACTION_CANCEL) {
      handleTransferCancellation()
    }
  }
  override fun onDestroy(activity: AppCompatActivity) {
    sessionStatusSubscription?.invoke()
    incomingPeerSubscription?.invoke()
    incomingPeerSubscription = null
    sessionStatusSubscription = null
    diagnosticExecutor.shutdown()
    super.onDestroy(activity)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (intent.action == SyncpeerTransferConstants.ACTION_CANCEL) {
      handleTransferCancellation()
    }
  }

  private fun validateBackgroundSessionRequest(raw: String) {
    val request = JSONObject(raw)
    check(request.optString("operation") == "connect") { "Background session requires a connect request." }
    check(raw.length <= 4096) { "Background session request is too large." }
    check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      "Background synchronization requires Android 8 or newer."
    }
  }

  private fun startPreparedBackgroundSession(raw: String) {
    val intent = Intent(activity.applicationContext, DocumentRuntimeService::class.java)
      .setAction(SyncpeerSessionConstants.ACTION_START)
      .putExtra(SyncpeerSessionConstants.EXTRA_REQUEST, raw)
    ContextCompat.startForegroundService(activity.applicationContext, intent)
  }

  @Command
  fun prepareBackgroundSession(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(BackgroundSessionArgs::class.java)
      validateBackgroundSessionRequest(args.request)
      backgroundSessionHandoff.prepare(args.request)
      val started = backgroundActivityPaused &&
        backgroundSessionHandoff.startPrepared(::startPreparedBackgroundSession)
      invoke.resolveObject(mapOf("prepared" to true, "started" to started))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not prepare background synchronization.")
    }
  }

  @Command
  fun startTransferService(invoke: Invoke) {
    try {
      notificationCancellationPending = false
      val args = invoke.parseArgs(TransferServiceArgs::class.java)
      val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        scheduleUserInitiatedTransfer(args.label)
      } else {
        startForegroundTransfer(args.label)
      }
      invoke.resolveObject(result)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not start transfer runtime.")
    }
  }

  @Command
  fun stopTransferService(invoke: Invoke) {
    try {
      stopTransferRuntime()
      invoke.resolveObject(mapOf("stopped" to true))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not stop transfer runtime.")
    }
  }

  @Command
  fun startBackgroundSession(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(BackgroundSessionArgs::class.java)
      validateBackgroundSessionRequest(args.request)
      backgroundSessionHandoff.prepare(args.request)
      val started = backgroundSessionHandoff.startPrepared(::startPreparedBackgroundSession)
      invoke.resolveObject(mapOf("started" to started))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not start background synchronization.")
    }
  }
  /** Cancel only scheduled background starts; the foreground peer remains connected. */
  @Command
  fun disarmBackgroundSession(invoke: Invoke) {
    backgroundSessionHandoff.clear()
    invoke.resolveObject(mapOf("disarmed" to true))
  }

  @Command
  fun stopBackgroundSession(invoke: Invoke) {
    try {
      backgroundSessionHandoff.clear()
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
        invoke.resolveObject(mapOf("stopped" to true))
        return
      }
      val app = activity.applicationContext
      val connection = object : ServiceConnection {
        private var finished = false
        private fun finish(error: String?) {
          if (finished) return
          finished = true
          runCatching { app.unbindService(this) }
          if (error == null) invoke.resolveObject(mapOf("stopped" to true)) else invoke.reject(error)
        }
        override fun onServiceConnected(name: ComponentName, service: IBinder) {
          val owner = service as? DocumentRuntimeService.RuntimeBinder
          if (owner == null) { finish("Background synchronization service is unavailable."); return }
          owner.stopBackgroundSession().whenComplete { _, error ->
            activity.runOnUiThread {
              finish(error?.message ?: error?.cause?.message)
            }
          }
        }
        override fun onServiceDisconnected(name: ComponentName) {
          finish("Background synchronization shutdown was not confirmed; the service disconnected.")
        }
      }
      if (!app.bindService(Intent(app, DocumentRuntimeService::class.java), connection, Context.BIND_AUTO_CREATE)) {
        invoke.resolveObject(mapOf("stopped" to true))
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not stop background synchronization.")
    }
  }

  @Command
  fun updateTransferNotification(invoke: Invoke) {
    try {
      if (notificationCancellationPending) {
        invoke.resolveObject(mapOf("updated" to false))
        return
      }
      val args = invoke.parseArgs(TransferNotificationArgs::class.java)
      SyncpeerTransferNotifications.update(
        activity,
        args.title,
        args.body,
        args.progress,
        args.ongoing,
        args.cancellable,
      )
      invoke.resolveObject(mapOf("updated" to true))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not update transfer notification.")
    }
  }

  private fun stopTransferRuntime() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val scheduler = activity.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
      scheduler?.cancel(SyncpeerTransferConstants.JOB_ID)
    }
    activity.stopService(Intent(activity, SyncpeerTransferService::class.java))
    val notifications = activity.getSystemService(
      Context.NOTIFICATION_SERVICE,
    ) as? android.app.NotificationManager
    notifications?.cancel(SyncpeerTransferConstants.NOTIFICATION_ID)
  }

  private fun handleTransferCancellation() {
    notificationCancellationPending = true
    stopTransferRuntime()
    triggerObject(
      SyncpeerTransferConstants.EVENT_TRANSFER_ACTION,
      mapOf(
        "actionId" to "cancel",
        "notification" to mapOf("id" to SyncpeerTransferConstants.NOTIFICATION_ID),
      ),
    )
  }

  private fun startForegroundTransfer(label: String): Map<String, Any> {
    val intent = Intent(activity, SyncpeerTransferService::class.java)
      .putExtra(SyncpeerTransferService.EXTRA_LABEL, label)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ContextCompat.startForegroundService(activity, intent)
    } else {
      activity.startService(intent)
    }
    return mapOf("started" to true, "mode" to "foreground-service")
  }

  private fun scheduleUserInitiatedTransfer(label: String): Map<String, Any> {
    val scheduler = activity.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
      ?: throw IllegalStateException("JobScheduler is unavailable.")
    scheduler.cancel(SyncpeerTransferConstants.JOB_ID)
    val extras = PersistableBundle().apply {
      putString(SyncpeerTransferConstants.EXTRA_LABEL, label)
    }
    val job = JobInfo.Builder(
      SyncpeerTransferConstants.JOB_ID,
      ComponentName(activity, SyncpeerTransferJobService::class.java),
    )
      .setUserInitiated(true)
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setExtras(extras)
      .build()
    if (scheduler.schedule(job) != JobScheduler.RESULT_SUCCESS) {
      throw IllegalStateException("Android rejected the user-initiated transfer job.")
    }
    return mapOf(
      "started" to true,
      "mode" to "user-initiated",
      "jobId" to SyncpeerTransferConstants.JOB_ID,
    )
  }

  @Command
  fun enableMulticastLock(invoke: Invoke) {
    try {
      val wifiManager =
        activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      if (wifiManager == null) {
        invoke.reject("WifiManager is unavailable.")
        return
      }
      val lock =
        multicastLock
          ?: wifiManager.createMulticastLock("${activity.packageName}:syncpeer-lan").apply {
            setReferenceCounted(false)
          }
      if (!lock.isHeld) {
        lock.acquire()
      }
      multicastLock = lock
      invoke.resolveObject(mapOf("enabled" to true))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not enable multicast lock.")
    }
  }

  @Command
  fun openWithChooser(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(OpenWithChooserArgs::class.java)
      val source = File(args.path)
      if (!source.exists()) {
        invoke.reject("File does not exist: ${args.path}")
        return
      }

      val authority = "${activity.packageName}.fileprovider"
      val uri = FileProvider.getUriForFile(activity, authority, source)
      val mimeType = args.mimeType ?: guessMimeType(source.name)
      val viewIntent =
        Intent(Intent.ACTION_VIEW)
          .setDataAndType(uri, mimeType)
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      startFileChooser(viewIntent, uri, args.chooserTitle ?: "Open with")
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not open file.")
    }
  }

  /** Grant the temporary read grant to every chooser target before showing it. */
  private fun startFileChooser(intent: Intent, uri: Uri, title: String) {
    val resolved =
      activity.packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
    for (info in resolved) {
      activity.grantUriPermission(
        info.activityInfo.packageName,
        uri,
        Intent.FLAG_GRANT_READ_URI_PERMISSION,
      )
    }
    val chooser = Intent.createChooser(intent, title)
    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    activity.startActivity(chooser)
  }

  @Command
  fun shareFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(OpenWithChooserArgs::class.java)
      val source = File(args.path)
      if (!source.exists()) {
        invoke.reject("File does not exist: ${args.path}")
        return
      }
      val uri =
        FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", source)
      val mimeType = args.mimeType ?: guessMimeType(source.name)
      val sendIntent =
        Intent(Intent.ACTION_SEND)
          .setType(mimeType)
          .putExtra(Intent.EXTRA_STREAM, uri)
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      // Clip data carries the read grant to the receiving app on modern Android.
      sendIntent.setClipData(ClipData.newRawUri(null, uri))
      startFileChooser(sendIntent, uri, args.chooserTitle ?: "Share")
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not share file.")
    }
  }

  @Command
  fun writeFileToSafTree(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafWriteFileArgs::class.java)
      val target = resolveOrCreateSafFile(args.treeUri, args.relativePath, args.mimeType)

      val content = args.bytes.map { it.toByte() }.toByteArray()
      activity.contentResolver.openOutputStream(target.uri, "w").use { stream ->
        if (stream == null) {
          throw IllegalStateException("Could not open SAF output stream.")
        }
        stream.write(content)
        stream.flush()
      }
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not write SAF file.")
    }
  }

  @Command
  fun writeFileToSafTreeFromPath(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafCopyFileArgs::class.java)
      val source = File(args.sourcePath)
      if (!source.isFile) {
        invoke.reject("Source file does not exist: ${args.sourcePath}")
        return
      }
      replaceSafFileFromPath(args.treeUri, args.relativePath, args.sourcePath, args.mimeType)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not copy file to SAF tree.")
    }
  }

  private fun replaceSafFileFromPath(
    treeUri: String,
    relativePath: String,
    sourcePath: String,
    requestedMimeType: String?,
  ) {
    val parts = relativePath.split('/').filter { it.isNotBlank() }
    if (parts.isEmpty() || parts.any { it == "." || it == ".." }) {
      throw IllegalArgumentException("relativePath is invalid.")
    }
    val tree = DocumentFile.fromTreeUri(activity, Uri.parse(treeUri))
      ?: throw IllegalArgumentException("Invalid tree URI.")
    var parent = tree
    for (segment in parts.dropLast(1)) {
      val existing = parent.findFile(segment)
      parent = if (existing != null && existing.isDirectory) existing else
        parent.createDirectory(segment) ?: throw IllegalStateException("Could not create SAF directory: $segment")
    }
    val name = parts.last()
    val mime = requestedMimeType ?: guessMimeType(name)
    val tempName = ".syncpeer-temp-${System.currentTimeMillis()}-${name}"
    val temp = parent.createFile(mime, tempName)
      ?: throw IllegalStateException("Could not create guarded SAF temporary file.")
    try {
      FileInputStream(File(sourcePath)).use { input ->
        activity.contentResolver.openOutputStream(temp.uri, "w").use { output ->
          if (output == null) throw IllegalStateException("Could not open SAF output stream.")
          val buffer = ByteArray(64 * 1024)
          while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            output.write(buffer, 0, count)
          }
          output.flush()
        }
      }
    } catch (error: Exception) {
      temp.delete()
      throw error
    }
    finishDocumentReplacement(temp, parent.findFile(name), name,
      ".syncpeer-backup-${System.currentTimeMillis()}-${name}",
      { doc, newName -> doc.renameTo(newName) }, { doc -> doc.delete() })
  }

  @Command
  fun registerNativeFolder(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(NativeFolderArgs::class.java)
      invoke.resolveObject(SafNativeRoots.register(activity, args.treeUri))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not register the selected folder.")
    }
  }

  @Command
  fun hasAllFilesAccess(invoke: Invoke) {
    try {
      invoke.resolveObject(SafNativeRoots.hasAllFilesAccess(activity))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not read all-files access.")
    }
  }

  @Command
  fun requestAllFilesAccess(invoke: Invoke) {
    try {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        invoke.resolveObject(SafNativeRoots.hasAllFilesAccess(activity))
        return
      }
      val intent = Intent(
        android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
        Uri.parse("package:" + activity.packageName),
      )
      // Resolve only when the user leaves the settings screen, so the caller
      // reads the grant they just made instead of the state before it.
      startActivityForResult(invoke, intent, "onAllFilesAccessResult")
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not open all-files access settings.")
    }
  }

  @ActivityCallback
  fun onAllFilesAccessResult(invoke: Invoke, result: ActivityResult) {
    // The settings screen reports no decision in its result code; read the grant.
    try {
      invoke.resolveObject(SafNativeRoots.hasAllFilesAccess(activity))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not read all-files access.")
    }
  }

  @Command
  fun registerNativeDirectFolder(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(NativeFolderDirectArgs::class.java)
      invoke.resolveObject(SafNativeRoots.registerDirect(activity, args.path))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not register the selected folder.")
    }
  }

  @Command
  fun listDirectories(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(NativeFolderDirectArgs::class.java)
      invoke.resolveObject(SafNativeRoots.listDirectories(activity, args.path))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not read the folder.")
    }
  }

  @Command
  fun forgetNativeFolder(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(NativeFolderIdArgs::class.java)
      SafNativeRoots.forget(activity, args.rootId)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not forget the selected folder.")
    }
  }

  @Command
  fun listPersistedSafTreeUris(invoke: Invoke) {
    try {
      val uris =
        activity.contentResolver.persistedUriPermissions
          .filter { it.isReadPermission || it.isWritePermission }
          .map { it.uri.toString() }
      invoke.resolveObject(uris)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not list persisted SAF URIs.")
    }
  }

  @Command
  fun safPathExists(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafPathArgs::class.java)
      val target = findSafDocument(args.treeUri, args.relativePath)
      invoke.resolveObject(target != null)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not check SAF path.")
    }
  }

  @Command
  fun deleteSafPath(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafPathArgs::class.java)
      val target = findSafDocument(args.treeUri, args.relativePath)
      if (target == null) {
        invoke.resolveObject(false)
        return
      }
      invoke.resolveObject(target.delete())
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not delete SAF path.")
    }
  }

  @Command
  fun readSafFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafPathArgs::class.java)
      val target = findSafDocument(args.treeUri, args.relativePath)
        ?: throw IllegalStateException("SAF file does not exist: ${args.relativePath}")
      val bytes = activity.contentResolver.openInputStream(target.uri)?.use { it.readBytes() }
        ?: throw IllegalStateException("Could not open SAF file.")
      invoke.resolveObject(bytes.map { it.toInt() and 0xff })
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not read SAF file.")
    }
  }

  @Command
  fun digestSafFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafPathArgs::class.java)
      val target = findSafDocument(args.treeUri, args.relativePath)
        ?: throw IllegalStateException("SAF file does not exist: ${args.relativePath}")
      val hash = dev.syncpeer.plugin.android.digestSafFile {
        activity.contentResolver.openInputStream(target.uri)
          ?: throw IllegalStateException("Could not open SAF source stream.")
      }
      invoke.resolveObject(hash.map { it.toInt() and 0xff })
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not hash SAF file.")
    }
  }

  @Command
  fun digestSafRanges(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafRangesArgs::class.java)
      val target = findSafDocument(args.treeUri, args.relativePath)
      if (target == null) { invoke.resolveObject(emptyList<Any>()); return }
      val output = digestAvailableSafRanges({
        activity.contentResolver.openInputStream(target.uri)
          ?: throw IllegalStateException("Could not open SAF source stream.")
      }, args.ranges.map { it.offset to it.size }).map { (offset, size, hash) ->
        mapOf("offset" to offset, "size" to size, "hash" to hash.map { it.toInt() and 0xff })
      }
      invoke.resolveObject(output)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not hash SAF ranges.")
    }
  }

  @Command
  fun copySafRangesToPath(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafRangesArgs::class.java)
      val targetPath = args.targetPath ?: throw IllegalArgumentException("targetPath is required")
      val source = findSafDocument(args.treeUri, args.relativePath)
        ?: throw IllegalStateException("SAF source does not exist: ${args.relativePath}")
      RandomAccessFile(targetPath, "rw").use { output ->
        for (range in args.ranges) {
          if (range.offset < 0 || range.size < 0) throw IllegalArgumentException("Invalid SAF range")
          activity.contentResolver.openInputStream(source.uri).use { input ->
            if (input == null) throw IllegalStateException("Could not open SAF source stream.")
            skipFully(input, range.offset)
            output.seek(range.offset)
            copyExact(input, output, range.size)
          }
        }
      }
      invoke.resolveObject(mapOf("copied" to true))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not copy SAF ranges.")
    }
  }

  @Command
  fun openSafPathWithChooser(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SafPathArgs::class.java)
      var target = findSafDocument(args.treeUri, args.relativePath)
      if (target == null) {
        invoke.reject("SAF path not found: ${args.relativePath}")
        return
      }
      if (args.openParent) {
        val parentPath = args.relativePath.substringBeforeLast('/', "")
        target =
          if (parentPath.isBlank()) {
            DocumentFile.fromTreeUri(activity, Uri.parse(args.treeUri))
          } else {
            findSafDocument(args.treeUri, parentPath)
          }
      }
      if (target == null) {
        invoke.reject("Could not resolve SAF target.")
        return
      }

      val uri = target.uri
      val mimeType =
        if (target.isDirectory) "vnd.android.document/directory" else guessMimeType(target.name ?: "")
      // Editors keep this URI across restarts; a temporary ACTION_VIEW grant
      // is revoked with the launching task and surfaces as access revoked.
      val treeUri = Uri.parse(args.treeUri)
      val persistedTree = activity.contentResolver.persistedUriPermissions.any {
        it.uri == treeUri && it.isReadPermission
      }
      val grantFlags = safOpenWithFlags(target.isDirectory,
        !target.isDirectory && runCatching { target.canWrite() }.getOrDefault(false),
        treeGrant = persistedTree)
      val viewIntent =
        Intent(Intent.ACTION_VIEW)
          .setDataAndType(uri, mimeType)
          .addFlags(grantFlags)
      if (persistedTree) viewIntent.clipData = ClipData.newRawUri("Syncpeer folder", treeUri)

      val resolved =
        activity.packageManager.queryIntentActivities(viewIntent, PackageManager.MATCH_DEFAULT_ONLY)
      for (info in resolved) {
        activity.grantUriPermission(
          info.activityInfo.packageName,
          uri,
          grantFlags,
        )
      }

      val chooser = Intent.createChooser(viewIntent, "Open with")
      chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      activity.startActivity(if (target.isDirectory) viewIntent else chooser)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not open SAF path.")
    }
  }

  @Command
  fun pickSafDirectory(invoke: Invoke) {
    val intent =
      Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        .addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        .addFlags(Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)

    startActivityForResult(invoke, intent, "onPickSafDirectoryResult")
  }

  @Command
  fun listContacts(invoke: Invoke) {
    try {
      ensurePermission(Manifest.permission.READ_CONTACTS)
      val projection =
        arrayOf(
          ContactsContract.Contacts._ID,
          ContactsContract.Contacts.DISPLAY_NAME,
          ContactsContract.Contacts.LOOKUP_KEY,
        )
      val out = mutableListOf<Map<String, Any?>>()
      activity.contentResolver.query(
        ContactsContract.Contacts.CONTENT_URI,
        projection,
        null,
        null,
        "${ContactsContract.Contacts.DISPLAY_NAME} COLLATE NOCASE ASC",
      )?.use { cursor ->
        val idIndex = cursor.getColumnIndexOrThrow(ContactsContract.Contacts._ID)
        val nameIndex = cursor.getColumnIndexOrThrow(ContactsContract.Contacts.DISPLAY_NAME)
        val lookupIndex = cursor.getColumnIndexOrThrow(ContactsContract.Contacts.LOOKUP_KEY)
        while (cursor.moveToNext()) {
          val contactId = cursor.getLong(idIndex)
          val phones = listPhones(contactId)
          val emails = listEmails(contactId)
          out.add(
            mapOf(
              "contactId" to contactId.toString(),
              "displayName" to (cursor.getString(nameIndex) ?: ""),
              "lookupKey" to (cursor.getString(lookupIndex) ?: ""),
              "phones" to phones,
              "emails" to emails,
            ),
          )
        }
      }
      invoke.resolveObject(out)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not list contacts.")
    }
  }

  @Command
  fun upsertContact(invoke: Invoke) {
    try {
      ensurePermission(Manifest.permission.WRITE_CONTACTS)
      ensurePermission(Manifest.permission.READ_CONTACTS)
      val args = invoke.parseArgs(AndroidContactUpsertArgs::class.java)
      if (args.displayName.isBlank()) {
        invoke.reject("displayName is required.")
        return
      }
      val resolver = activity.contentResolver
      val existingId = args.contactId?.trim().orEmpty()
      val rawContactId =
        if (existingId.isNotBlank()) {
          findRawContactIdByContactId(existingId)
            ?: throw IllegalStateException("Contact not found for id $existingId")
        } else {
          val values = ContentValues().apply {
            put(ContactsContract.RawContacts.ACCOUNT_TYPE, null as String?)
            put(ContactsContract.RawContacts.ACCOUNT_NAME, null as String?)
          }
          val uri = resolver.insert(ContactsContract.RawContacts.CONTENT_URI, values)
            ?: throw IllegalStateException("Could not create raw contact.")
          ContentUris.parseId(uri)
        }

      resolver.delete(
        ContactsContract.Data.CONTENT_URI,
        "${ContactsContract.Data.RAW_CONTACT_ID} = ?",
        arrayOf(rawContactId.toString()),
      )

      val nameValues = ContentValues().apply {
        put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
        put(
          ContactsContract.Data.MIMETYPE,
          ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE,
        )
        put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, args.displayName)
      }
      resolver.insert(ContactsContract.Data.CONTENT_URI, nameValues)

      if (!args.note.isNullOrBlank()) {
        val noteValues = ContentValues().apply {
          put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
          put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE)
          put(ContactsContract.CommonDataKinds.Note.NOTE, args.note)
        }
        resolver.insert(ContactsContract.Data.CONTENT_URI, noteValues)
      }

      args.phones.map { it.trim() }.filter { it.isNotBlank() }.forEach { phone ->
        val values = ContentValues().apply {
          put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
          put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
          put(ContactsContract.CommonDataKinds.Phone.NUMBER, phone)
          put(
            ContactsContract.CommonDataKinds.Phone.TYPE,
            ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE,
          )
        }
        resolver.insert(ContactsContract.Data.CONTENT_URI, values)
      }

      args.emails.map { it.trim() }.filter { it.isNotBlank() }.forEach { email ->
        val values = ContentValues().apply {
          put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
          put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE)
          put(ContactsContract.CommonDataKinds.Email.ADDRESS, email)
          put(
            ContactsContract.CommonDataKinds.Email.TYPE,
            ContactsContract.CommonDataKinds.Email.TYPE_OTHER,
          )
        }
        resolver.insert(ContactsContract.Data.CONTENT_URI, values)
      }

      val contactId = findContactIdByRawContactId(rawContactId) ?: rawContactId.toString()
      invoke.resolveObject(mapOf("contactId" to contactId))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not upsert contact.")
    }
  }

  @Command
  fun deleteContact(invoke: Invoke) {
    try {
      ensurePermission(Manifest.permission.WRITE_CONTACTS)
      val args = invoke.parseArgs(AndroidContactDeleteArgs::class.java)
      val id = args.contactId.trim()
      if (id.isBlank()) {
        invoke.reject("contactId is required.")
        return
      }
      val uri = ContentUris.withAppendedId(ContactsContract.Contacts.CONTENT_URI, id.toLong())
      val deleted = activity.contentResolver.delete(uri, null, null)
      invoke.resolveObject(mapOf("deleted" to (deleted > 0)))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not delete contact.")
    }
  }

  @Command
  fun listCalendarEvents(invoke: Invoke) {
    try {
      ensurePermission(Manifest.permission.READ_CALENDAR)
      val args = invoke.parseArgs(AndroidCalendarListArgs::class.java)
      val projection =
        arrayOf(
          CalendarContract.Events._ID,
          CalendarContract.Events.CALENDAR_ID,
          CalendarContract.Events.TITLE,
          CalendarContract.Events.DESCRIPTION,
          CalendarContract.Events.EVENT_LOCATION,
          CalendarContract.Events.DTSTART,
          CalendarContract.Events.DTEND,
          CalendarContract.Events.ALL_DAY,
        )
      val clauses = mutableListOf<String>()
      val values = mutableListOf<String>()
      args.startMs?.let {
        clauses.add("${CalendarContract.Events.DTSTART} >= ?")
        values.add(it.toString())
      }
      args.endMs?.let {
        clauses.add("${CalendarContract.Events.DTSTART} <= ?")
        values.add(it.toString())
      }
      val selection = if (clauses.isEmpty()) null else clauses.joinToString(" AND ")
      val selectionArgs = if (values.isEmpty()) null else values.toTypedArray()
      val out = mutableListOf<Map<String, Any?>>()
      activity.contentResolver.query(
        CalendarContract.Events.CONTENT_URI,
        projection,
        selection,
        selectionArgs,
        "${CalendarContract.Events.DTSTART} ASC",
      )?.use { cursor ->
        while (cursor.moveToNext()) {
          out.add(
            mapOf(
              "eventId" to cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Events._ID)).toString(),
              "calendarId" to cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Events.CALENDAR_ID)).toString(),
              "title" to (cursor.getString(cursor.getColumnIndexOrThrow(CalendarContract.Events.TITLE)) ?: ""),
              "description" to cursor.getString(cursor.getColumnIndexOrThrow(CalendarContract.Events.DESCRIPTION)),
              "location" to cursor.getString(cursor.getColumnIndexOrThrow(CalendarContract.Events.EVENT_LOCATION)),
              "startMs" to cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Events.DTSTART)),
              "endMs" to cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Events.DTEND)),
              "allDay" to (cursor.getInt(cursor.getColumnIndexOrThrow(CalendarContract.Events.ALL_DAY)) == 1),
            ),
          )
        }
      }
      invoke.resolveObject(out)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not list calendar events.")
    }
  }

  @Command
  fun upsertCalendarEvent(invoke: Invoke) {
    try {
      ensurePermission(Manifest.permission.WRITE_CALENDAR)
      ensurePermission(Manifest.permission.READ_CALENDAR)
      val args = invoke.parseArgs(AndroidCalendarUpsertArgs::class.java)
      if (args.title.isBlank()) {
        invoke.reject("title is required.")
        return
      }
      if (args.startMs <= 0 || args.endMs <= 0 || args.endMs < args.startMs) {
        invoke.reject("startMs/endMs are invalid.")
        return
      }
      val calendarId = resolveCalendarId(args.calendarId)
      val values = ContentValues().apply {
        put(CalendarContract.Events.CALENDAR_ID, calendarId)
        put(CalendarContract.Events.TITLE, args.title)
        put(CalendarContract.Events.DESCRIPTION, args.description)
        put(CalendarContract.Events.EVENT_LOCATION, args.location)
        put(CalendarContract.Events.DTSTART, args.startMs)
        put(CalendarContract.Events.DTEND, args.endMs)
        put(CalendarContract.Events.ALL_DAY, if (args.allDay) 1 else 0)
        put(CalendarContract.Events.EVENT_TIMEZONE, java.util.TimeZone.getDefault().id)
      }
      val eventId = args.eventId?.trim().orEmpty()
      val resolvedId =
        if (eventId.isBlank()) {
          val inserted = activity.contentResolver.insert(CalendarContract.Events.CONTENT_URI, values)
            ?: throw IllegalStateException("Could not insert event.")
          ContentUris.parseId(inserted).toString()
        } else {
          val target = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId.toLong())
          val updated = activity.contentResolver.update(target, values, null, null)
          if (updated <= 0) throw IllegalStateException("Could not update event $eventId")
          eventId
        }
      invoke.resolveObject(mapOf("eventId" to resolvedId))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not upsert calendar event.")
    }
  }

  @Command
  fun deleteCalendarEvent(invoke: Invoke) {
    try {
      ensurePermission(Manifest.permission.WRITE_CALENDAR)
      val args = invoke.parseArgs(AndroidCalendarDeleteArgs::class.java)
      val id = args.eventId.trim()
      if (id.isBlank()) {
        invoke.reject("eventId is required.")
        return
      }
      val target = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id.toLong())
      val deleted = activity.contentResolver.delete(target, null, null)
      invoke.resolveObject(mapOf("deleted" to (deleted > 0)))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not delete calendar event.")
    }
  }

  @ActivityCallback
  fun onPickSafDirectoryResult(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode != Activity.RESULT_OK) {
      invoke.reject("SAF directory selection was cancelled.")
      return
    }
    val uri = result.data?.data
    if (uri == null) {
      invoke.reject("No SAF directory selected.")
      return
    }

    val grantedFlags =
      (result.data?.flags ?: 0) and
        (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    activity.contentResolver.takePersistableUriPermission(uri, grantedFlags)
    invoke.resolveObject(mapOf("treeUri" to uri.toString()))
  }

  private fun skipFully(input: java.io.InputStream, count: Long) {
    var remaining = count
    while (remaining > 0) {
      val skipped = input.skip(remaining)
      if (skipped > 0) {
        remaining -= skipped
      } else if (input.read() < 0) {
        throw IllegalStateException("SAF source ended before requested range.")
      } else {
        remaining -= 1
      }
    }
  }

  private fun copyExact(input: java.io.InputStream, output: RandomAccessFile, count: Long) {
    val buffer = ByteArray(64 * 1024)
    var remaining = count
    while (remaining > 0) {
      val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
      if (read < 0) throw IllegalStateException("SAF source ended before requested range.")
      output.write(buffer, 0, read)
      remaining -= read
    }
  }

  private fun resolveOrCreateSafFile(
    treeUri: String,
    relativePath: String,
    requestedMimeType: String?,
  ): DocumentFile {
    if (treeUri.isBlank()) throw IllegalArgumentException("treeUri is required.")
    if (relativePath.isBlank()) throw IllegalArgumentException("relativePath is required.")
    val tree = DocumentFile.fromTreeUri(activity, Uri.parse(treeUri))
      ?: throw IllegalArgumentException("Invalid tree URI.")
    val pathParts = relativePath.split('/').filter { it.isNotBlank() }
    if (pathParts.isEmpty() || pathParts.any { it == "." || it == ".." }) {
      throw IllegalArgumentException("relativePath is invalid.")
    }

    var currentDir: DocumentFile = tree
    for (segment in pathParts.dropLast(1)) {
      val existing = currentDir.findFile(segment)
      currentDir =
        if (existing != null && existing.isDirectory) {
          existing
        } else {
          currentDir.createDirectory(segment)
            ?: throw IllegalStateException("Could not create SAF directory: $segment")
        }
    }

    val fileName = pathParts.last()
    val mimeType = requestedMimeType ?: guessMimeType(fileName)
    val existingFile = currentDir.findFile(fileName)
    return if (existingFile != null && existingFile.isFile) {
      existingFile
    } else {
      currentDir.createFile(mimeType, fileName)
        ?: throw IllegalStateException("Could not create SAF file: $fileName")
    }
  }

  private fun ensurePermission(permission: String) {
    if (ContextCompat.checkSelfPermission(activity, permission) == PackageManager.PERMISSION_GRANTED) {
      return
    }
    ActivityCompat.requestPermissions(activity, arrayOf(permission), 1803)
    throw IllegalStateException("Missing Android permission: $permission")
  }

  private fun listPhones(contactId: Long): List<String> {
    val out = mutableListOf<String>()
    activity.contentResolver.query(
      ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
      arrayOf(ContactsContract.CommonDataKinds.Phone.NUMBER),
      "${ContactsContract.CommonDataKinds.Phone.CONTACT_ID} = ?",
      arrayOf(contactId.toString()),
      null,
    )?.use { cursor ->
      val index = cursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.Phone.NUMBER)
      while (cursor.moveToNext()) {
        val value = cursor.getString(index)?.trim().orEmpty()
        if (value.isNotBlank()) out.add(value)
      }
    }
    return out.distinct()
  }

  private fun listEmails(contactId: Long): List<String> {
    val out = mutableListOf<String>()
    activity.contentResolver.query(
      ContactsContract.CommonDataKinds.Email.CONTENT_URI,
      arrayOf(ContactsContract.CommonDataKinds.Email.ADDRESS),
      "${ContactsContract.CommonDataKinds.Email.CONTACT_ID} = ?",
      arrayOf(contactId.toString()),
      null,
    )?.use { cursor ->
      val index = cursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.Email.ADDRESS)
      while (cursor.moveToNext()) {
        val value = cursor.getString(index)?.trim().orEmpty()
        if (value.isNotBlank()) out.add(value)
      }
    }
    return out.distinct()
  }

  private fun findRawContactIdByContactId(contactId: String): Long? {
    activity.contentResolver.query(
      ContactsContract.RawContacts.CONTENT_URI,
      arrayOf(ContactsContract.RawContacts._ID),
      "${ContactsContract.RawContacts.CONTACT_ID} = ?",
      arrayOf(contactId),
      null,
    )?.use { cursor ->
      if (cursor.moveToFirst()) {
        return cursor.getLong(cursor.getColumnIndexOrThrow(ContactsContract.RawContacts._ID))
      }
    }
    return null
  }

  private fun findContactIdByRawContactId(rawContactId: Long): String? {
    activity.contentResolver.query(
      ContactsContract.RawContacts.CONTENT_URI,
      arrayOf(ContactsContract.RawContacts.CONTACT_ID),
      "${ContactsContract.RawContacts._ID} = ?",
      arrayOf(rawContactId.toString()),
      null,
    )?.use { cursor ->
      if (cursor.moveToFirst()) {
        return cursor.getLong(cursor.getColumnIndexOrThrow(ContactsContract.RawContacts.CONTACT_ID)).toString()
      }
    }
    return null
  }

  private fun resolveCalendarId(requestedId: String?): Long {
    val requested = requestedId?.trim().orEmpty()
    if (requested.isNotBlank()) return requested.toLong()
    activity.contentResolver.query(
      CalendarContract.Calendars.CONTENT_URI,
      arrayOf(CalendarContract.Calendars._ID),
      "${CalendarContract.Calendars.VISIBLE} = 1",
      null,
      "${CalendarContract.Calendars.IS_PRIMARY} DESC, ${CalendarContract.Calendars._ID} ASC",
    )?.use { cursor ->
      if (cursor.moveToFirst()) {
        return cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Calendars._ID))
      }
    }
    throw IllegalStateException("No visible calendar available on this device.")
  }

  /**
   * View intent for the real directory behind a native folder, or null when it
   * cannot be resolved. A direct folder has no SAF grant to pass on, so it relies
   * on the receiving file manager's own shared-storage access.
   */
  private fun nativeDirectoryIntent(nativeRootId: String, canonicalId: String): Intent? {
    val rootId = nativeRootId.removePrefix("native:")
    val relativePath = documentFolderRelativePath(canonicalId) ?: return null
    val direct = SafNativeRoots.directPath(activity, rootId)
    if (direct != null) {
      val documentId = directPathDocumentId(Environment.getExternalStorageDirectory(), direct, relativePath)
        ?: return null
      return Intent(Intent.ACTION_VIEW).setDataAndType(
        DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", documentId),
        DocumentsContract.Document.MIME_TYPE_DIR)
    }
    val treeUri = SafNativeRoots.resolve(activity, rootId)
    val target = findSafDocument(treeUri, relativePath)?.takeIf { it.isDirectory } ?: return null
    return Intent(Intent.ACTION_VIEW).setDataAndType(target.uri, DocumentsContract.Document.MIME_TYPE_DIR)
      .addFlags(safOpenWithFlags(true, false, treeGrant = true))
      .apply { clipData = ClipData.newRawUri("Syncpeer folder", Uri.parse(treeUri)) }
  }

  private fun findSafDocument(treeUri: String, relativePath: String): DocumentFile? {
    val tree = DocumentFile.fromTreeUri(activity, Uri.parse(treeUri)) ?: return null
    val pathParts = relativePath.split('/').filter { it.isNotBlank() }
    if (pathParts.isEmpty()) return tree
    var current: DocumentFile = tree
    for (segment in pathParts) {
      val next = current.findFile(segment) ?: return null
      current = next
    }
    return current
  }
}

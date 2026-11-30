package dev.syncpeer.plugin.android

import android.content.Context
import android.os.StatFs
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom

/** Application-private roots, random bytes, and Keystore wrapping; no file crypto. */
class DocumentRuntimeStorage(private val context: Context) : AutoCloseable {
  private val privateRoot = prepareSyncpeerPrivateStorageRoot(context.noBackupFilesDir)
  private val metadataRoot = File(privateRoot, "metadata")
  private val secrets = VaultSecretStore(context)
  private val random = SecureRandom()
  private val bytes = DocumentByteStorage(metadataRoot.absolutePath, metadataKey())
  private val saf = SafTreeStorage(context)

  private fun metadataKey(): String {
    val existing = secrets.execute("metadata", "load", null) as? String
    if (existing != null) {
      check(existing.matches(Regex("[0-9a-f]{64}"))) { "Protected metadata key is invalid" }
      return existing
    }
    val folders = File(metadataRoot, "folders")
    check(!File(metadataRoot, "key-check").exists()) {
      "Existing metadata requires its protected key or a confirmed local reset"
    }
    if (folders.exists()) {
      val entries = folders.listFiles() ?: error("Metadata state could not be inspected")
      check(entries.none { it.isDirectory && (it.listFiles() ?: error("Metadata state could not be inspected")).isNotEmpty() }) {
        "Existing metadata requires its protected key or a confirmed local reset"
      }
    }
    val key = ByteArray(32).also(random::nextBytes)
    try {
      val encoded = key.joinToString("") { "%02x".format(it.toInt() and 255) }
      secrets.execute("metadata", "save", encoded)
      check(secrets.execute("metadata", "load", null) == encoded) { "Protected metadata key verification failed" }
      return encoded
    } finally { key.fill(0) }
  }

  fun execute(request: JSONObject): Any? = when (request.getString("method")) {
    // Native folders keep plaintext bytes in a persisted SAF tree; private
    // replicas keep using the JNI storage. Both share one command contract.
    "storage" -> request.getJSONObject("input").let { input ->
      if (saf.handles(input)) saf.execute(input) else bytes.execute(input)
    }
    "caseSensitivity" -> {
      val id = request.getString("idValue")
      mapOf("caseSensitivity" to if (id.startsWith("native:")) "insensitive" else "sensitive",
        "assumed" to false)
    }
    "nativeRoot" -> when (request.getString("operation")) {
      "register" -> SafNativeRoots.register(context, request.getString("treeUri"))
      "forget" -> { SafNativeRoots.forget(context, request.getString("rootId")); null }
      else -> throw IllegalArgumentException("Unknown native folder operation")
    }
    "secret" -> secrets.execute("documents", request.getString("operation"),
      if (request.has("secret")) request.getString("secret") else null)
    "random" -> {
      val size = request.getInt("size")
      require(size in 1..131072)
      val value = ByteArray(size).also(random::nextBytes)
      JSONArray(value.map { it.toInt() and 255 })
    }
    "root" -> {
      val id = request.getString("idValue")
      if (id.startsWith("native:")) {
        // Validate the mapping now; a revoked or unmounted folder must fail here
        // instead of looking like an empty directory to the engine.
        val rootId = id.removePrefix("native:")
        val direct = SafNativeRoots.directPath(context, rootId)
        if (direct != null) direct
        else {
          SafNativeRoots.resolve(context, rootId)
          "saf:$rootId"
        }
      } else {
        require(id == "profile" || id.matches(Regex("[a-f0-9]{32}")))
        val root = File(privateRoot, "documents/$id")
        check(root.isDirectory || root.mkdirs())
        root.canonicalPath
      }
    }
    "counter" -> {
      val settings = context.getSharedPreferences("document-runtime", Context.MODE_PRIVATE)
      settings.getString("counter", null) ?: run {
        val id = (random.nextLong().ushr(1) or 1L).toString()
        check(settings.edit().putString("counter", id).commit())
        id
      }
    }
    "availableBytes" -> StatFs(privateRoot.absolutePath).availableBytes
    // Per-folder transfer admission needs the same reading the session gate uses.
    "policyState" -> PolicyState.read(context).toJson()
    else -> throw IllegalArgumentException("Unknown document storage method")
  }

  override fun close() {
    saf.close()
    bytes.close()
  }
}

package dev.syncpeer.plugin.android

import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import androidx.documentfile.provider.DocumentFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.EOFException
import java.io.FileNotFoundException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Persisted SAF tree grants for plaintext native folders.
 *
 * Only the mapping from an opaque root id to a tree URI is stored here. Folder
 * contents stay in the user's directory; nothing is copied into private storage.
 */
private fun normalizedDocumentId(value: String): String = value.replace(':', '/').trimEnd('/')

internal fun safDocumentIdsOverlap(left: String, right: String): Boolean {
  val a = normalizedDocumentId(left)
  val b = normalizedDocumentId(right)
  return a == b || a.startsWith("$b/") || b.startsWith("$a/")
}

internal fun directPathsOverlap(left: String, right: String): Boolean {
  val a = java.io.File(left).canonicalPath.trimEnd('/')
  val b = java.io.File(right).canonicalPath.trimEnd('/')
  return a == b || a.startsWith("$b/") || b.startsWith("$a/")
}

private fun directPathForTreeUri(context: Context, uri: Uri): String? {
  val documentId = try { DocumentsContract.getTreeDocumentId(uri) } catch (_: Exception) { return null }
  val separator = documentId.indexOf(':')
  if (separator <= 0) return null
  val volume = documentId.substring(0, separator)
  val relative = documentId.substring(separator + 1)
  val root = when (volume) {
    "primary" -> Environment.getExternalStorageDirectory()
    else -> context.getExternalFilesDirs(null).mapNotNull { it?.parentFile?.parentFile }
      .firstOrNull { it.name == volume }
  } ?: return null
  return java.io.File(root, relative).canonicalPath
}

/**
 * Shared-storage document id ("primary:<relative path>") for a directory inside a
 * direct folder, so other apps can open the real directory. This is the inverse
 * of [directPathForTreeUri] for the primary volume; anything outside it is null.
 */
internal fun directPathDocumentId(sharedRoot: java.io.File, folderPath: String, relativePath: String): String? {
  val rootPath = sharedRoot.canonicalPath.trimEnd('/')
  val folder = java.io.File(folderPath).canonicalFile
  val target = (if (relativePath.isEmpty()) folder else java.io.File(folder, relativePath)).canonicalPath.trimEnd('/')
  val folderCanonical = folder.path.trimEnd('/')
  if (target != folderCanonical && !target.startsWith("$folderCanonical/")) return null
  if (target == rootPath) return "primary:"
  if (!target.startsWith("$rootPath/")) return null
  return "primary:" + target.removePrefix("$rootPath/")
}

/** Read-only child-directory listing for the direct-path picker. */
internal fun directDirectoryListing(root: java.io.File, path: String): Map<String, Any?> {
  val canonicalRoot = root.canonicalFile
  val requested = path.trim()
  val target = if (requested.isEmpty()) canonicalRoot else java.io.File(requested).canonicalFile
  if (!target.isDirectory) throw IllegalArgumentException("Selected folder is unavailable.")
  val rootPath = canonicalRoot.absolutePath.trimEnd('/')
  val targetPath = target.absolutePath.trimEnd('/')
  if (targetPath != rootPath && !targetPath.startsWith("$rootPath/")) {
    throw SecurityException("Selected folder is outside shared storage.")
  }
  val directories = target.listFiles { file ->
    file.isDirectory && !file.name.startsWith(".")
  } ?: throw IllegalArgumentException("Selected folder cannot be read.")
  return mapOf(
    "path" to target.absolutePath,
    "parent" to if (targetPath == rootPath) null else target.parentFile?.absolutePath,
    "directories" to directories
      .mapNotNull { child ->
        val canonical = try { child.canonicalFile } catch (_: Exception) { return@mapNotNull null }
        val childPath = canonical.absolutePath.trimEnd('/')
        if (childPath == rootPath || childPath.startsWith("$rootPath/")) {
          mapOf("name" to child.name, "path" to canonical.absolutePath)
        } else null
      }
      .sortedBy { it["name"].toString().lowercase() },
  )
}

internal object SafNativeRoots {
  private const val PREFERENCES = "saf-native-folder-roots"
  private const val DIRECT_PREFIX = "direct:"

  fun validId(id: String): Boolean = id.length == 32 && id.all { it in '0'..'9' || it in 'a'..'f' }

  private fun preferences(context: Context) =
    context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

  private fun assertNoOverlap(context: Context, treeUri: String?, directPath: String?) {
    val candidateId = treeUri?.let {
      try { DocumentsContract.getTreeDocumentId(Uri.parse(it)) } catch (_: Exception) {
        throw IllegalArgumentException("Selected folder URI is invalid.")
      }
    }
    val candidatePath = directPath ?: treeUri?.let { directPathForTreeUri(context, Uri.parse(it)) }
    for (stored in preferences(context).all.values.mapNotNull { it as? String }) {
      if (stored.startsWith(DIRECT_PREFIX)) {
        val existingPath = stored.removePrefix(DIRECT_PREFIX)
        if (candidatePath != null && directPathsOverlap(candidatePath, existingPath)) {
          throw IllegalArgumentException("Selected folder overlaps an already mapped folder.")
        }
      } else {
        val existingId = try { DocumentsContract.getTreeDocumentId(Uri.parse(stored)) } catch (_: Exception) { null }
        if (candidateId != null && existingId != null && safDocumentIdsOverlap(candidateId, existingId)) {
          throw IllegalArgumentException("Selected folder overlaps an already mapped folder.")
        }
        if (directPath != null) {
          val existingPath = directPathForTreeUri(context, Uri.parse(stored))
          if (existingPath != null && directPathsOverlap(directPath, existingPath)) {
            throw IllegalArgumentException("Selected folder overlaps an already mapped folder.")
          }
        }
      }
    }
  }

  fun requirePermission(context: Context, treeUri: String) {
    val uri = Uri.parse(treeUri)
    val granted = context.contentResolver.persistedUriPermissions.any {
      it.uri == uri && it.isReadPermission && it.isWritePermission
    }
    if (!granted) throw SecurityException("Selected folder permission was revoked.")
  }

  /** Optional direct access to a real directory; only when the user granted all-files access. */
  fun hasAllFilesAccess(context: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()

  /** List real child directories under primary shared storage for the direct-path picker. */
  fun listDirectories(context: Context, path: String): Map<String, Any?> {
    if (!hasAllFilesAccess(context)) {
      throw SecurityException("All-files access is required for a direct folder path.")
    }
    return directDirectoryListing(Environment.getExternalStorageDirectory(), path)
  }

  fun registerDirect(context: Context, path: String): String {
    if (!hasAllFilesAccess(context)) {
      throw SecurityException("All-files access is required for a direct folder path.")
    }
    val target = java.io.File(path)
    if (!target.isAbsolute || path.contains("\u0000") || !target.isDirectory) {
      throw IllegalArgumentException("Selected folder is unavailable.")
    }
    val canonical = target.canonicalFile
    if (java.io.File(canonical.absolutePath).exists() &&
      canonical.absolutePath.startsWith(context.applicationInfo.dataDir)) {
      throw IllegalArgumentException("Selected folder must be outside Syncpeer's private storage.")
    }
    assertNoOverlap(context, null, canonical.absolutePath)
    val id = randomId()
    if (!preferences(context).edit().putString(id, DIRECT_PREFIX + canonical.absolutePath).commit()) {
      throw IllegalStateException("Selected folder could not be remembered.")
    }
    return id
  }

  /** Returns the direct path for a root that uses one, or null for a persisted tree grant. */
  fun directPath(context: Context, rootId: String): String? {
    if (!validId(rootId)) throw IllegalArgumentException("Invalid native folder id.")
    val stored = preferences(context).getString(rootId, null) ?: return null
    if (!stored.startsWith(DIRECT_PREFIX)) return null
    if (!hasAllFilesAccess(context)) throw SecurityException("All-files access was revoked.")
    val path = stored.removePrefix(DIRECT_PREFIX)
    val target = java.io.File(path)
    if (!target.isDirectory) throw java.io.FileNotFoundException("Selected folder is unavailable.")
    return target.absolutePath
  }

  fun register(context: Context, treeUri: String): String {
    val uri = Uri.parse(treeUri)
    if (uri.scheme != "content") throw IllegalArgumentException("Selected folder URI is invalid.")
    requirePermission(context, treeUri)
    val tree = DocumentFile.fromTreeUri(context, uri)
      ?: throw IllegalArgumentException("Selected folder is unavailable.")
    if (!tree.isDirectory || !tree.canWrite()) throw IllegalArgumentException("Selected folder is not writable.")
    assertNoOverlap(context, treeUri, null)
    val id = randomId()
    if (!preferences(context).edit().putString(id, treeUri).commit()) {
      throw IllegalStateException("Selected folder could not be remembered.")
    }
    return id
  }

  fun resolve(context: Context, rootId: String): String {
    if (!validId(rootId)) throw IllegalArgumentException("Invalid native folder id.")
    if (directPath(context, rootId) != null) {
      throw IllegalArgumentException("Selected folder uses direct access.")
    }
    val treeUri = preferences(context).getString(rootId, null)
      ?: throw FileNotFoundException("Selected folder is no longer mapped.")
    requirePermission(context, treeUri)
    return treeUri
  }

  fun forget(context: Context, rootId: String) {
    if (!validId(rootId)) throw IllegalArgumentException("Invalid native folder id.")
    preferences(context).edit().remove(rootId).apply()
  }

  private fun randomId(): String {
    val random = java.security.SecureRandom()
    val bytes = ByteArray(16).also(random::nextBytes)
    return bytes.joinToString("") { "%02x".format(it.toInt() and 255) }
  }
}

/**
 * Plaintext native folder storage over a persisted SAF tree.
 *
 * Implements the same JSON command contract as the private replica storage so the
 * shared core documents backend can treat both as interchangeable byte stores.
 * Index and history are not stored here; callers keep them in private storage.
 */
internal class SafTreeStorage(private val context: Context) : AutoCloseable {
  private class Root(val rootId: String, val treeUri: String, val tree: DocumentFile) {
    val lock = ReentrantLock()
  }

  private class Writer(
    val root: Root,
    val temporary: DocumentFile,
    val parent: DocumentFile,
    val name: String,
    val stream: java.io.OutputStream,
    val size: Long,
  ) {
    var closed = false
  }

  private val roots = ConcurrentHashMap<Long, Root>()
  private val writers = ConcurrentHashMap<Long, Writer>()
  private val nextHandle = AtomicLong(0)
  private val nextWriter = AtomicLong(0)

  /**
   * Most commands carry only a numeric handle, so SAF handles must never collide
   * with the private (Rust) storage handle space. Routing therefore checks
   * ownership instead of relying on the root path being present.
   */
  fun handles(input: JSONObject): Boolean {
    val rootPath = input.optString("rootPath", "")
    if (rootPath.startsWith(SAF_PREFIX)) return true
    val rootId = input.optLong("rootId", 0)
    if (rootId >= HANDLE_BASE && roots.containsKey(rootId)) return true
    val writerId = input.optLong("writerId", 0)
    return writerId != 0L && writers.containsKey(writerId)
  }

  @Synchronized
  fun execute(input: JSONObject): Any? {
    val operation = input.getString("operation")
    return when (operation) {
      "register" -> register(input.getString("rootPath"))
      "release" -> { release(input.getLong("rootId")); null }
      "initializeReplica" -> { initialize(rootOf(input.getLong("rootId"))); null }
      "checkHealth" -> { checkHealth(rootOf(input.getLong("rootId"))); null }
      "acquire" -> acquire(rootOf(input.getLong("rootId")))
      "unlock" -> { unlock(rootOf(input.getLong("rootId"))); null }
      "list" -> JSONArray(list(rootOf(input.getLong("rootId")), input.getString("path"))
        .map { entry -> JSONObject(entry) })
      "stat" -> stat(rootOf(input.getLong("rootId")), input.getString("path"))
        ?.let { entry -> JSONObject(entry) } ?: JSONObject.NULL
      "read" -> read(rootOf(input.getLong("rootId")), input.getString("path"),
        input.getLong("offset"), input.getInt("size")).map { it.toInt() and 0xff }
      "readBase64" -> android.util.Base64.encodeToString(
        read(rootOf(input.getLong("rootId")), input.getString("path"),
          input.getLong("offset"), input.getInt("size")), android.util.Base64.NO_WRAP)
      "begin" -> begin(rootOf(input.getLong("rootId")), input.getString("path"), input.getLong("size"))
      "write" -> { writeBytes(input.getLong("writerId"), input.getLong("offset"),
        input.getJSONArray("bytes")); null }
      "writeBase64" -> { writeBytes(input.getLong("writerId"), input.getLong("offset"),
        android.util.Base64.decode(input.getString("bytes"), android.util.Base64.NO_WRAP)); null }
      "commit" -> { commit(input.getLong("writerId")); null }
      "abort" -> { abort(input.getLong("writerId")); null }
      "makeDirectory" -> { makeDirectory(rootOf(input.getLong("rootId")), input.getString("path")); null }
      "remove" -> { remove(rootOf(input.getLong("rootId")), input.getString("path"),
        input.getBoolean("directory")); null }
      "removeFiles" -> { removeFiles(rootOf(input.getLong("rootId")), input.getJSONArray("paths")); null }
      "copy" -> { copy(rootOf(input.getLong("rootId")), input.getString("source"),
        input.getString("target")); null }
      // SAF has no durability barrier beyond the closed output stream and the
      // completed rename; an explicit flush would pretend to be stronger.
      "flush" -> null
      else -> throw IllegalArgumentException("Unsupported native folder storage operation.")
    }
  }

  override fun close() {
    writers.keys.toList().forEach { abort(it) }
    roots.clear()
  }

  private fun register(rootPath: String): Long {
    val rootId = rootPath.removePrefix(SAF_PREFIX)
    val treeUri = SafNativeRoots.resolve(context, rootId)
    val tree = DocumentFile.fromTreeUri(context, Uri.parse(treeUri))
      ?: throw FileNotFoundException("Selected folder is unavailable.")
    if (!tree.isDirectory) throw FileNotFoundException("Selected folder is unavailable.")
    val handle = HANDLE_BASE + nextHandle.incrementAndGet()
    roots[handle] = Root(rootId, treeUri, tree)
    return handle
  }

  private fun release(handle: Long) {
    val root = roots.remove(handle) ?: return
    writers.entries.filter { it.value.root === root }.forEach { abort(it.key) }
  }

  private fun rootOf(handle: Long): Root =
    roots[handle] ?: throw IllegalStateException("Selected folder handle is closed.")

  private fun requirePermission(root: Root) {
    // A revoked grant must fail closed instead of looking like an empty folder.
    SafNativeRoots.requirePermission(context, root.treeUri)
  }

  private fun acquire(root: Root) {
    if (!root.lock.tryLock()) throw IllegalStateException("Selected folder is already locked.")
    requirePermission(root)
  }

  private fun unlock(root: Root) {
    if (root.lock.isHeldByCurrentThread) root.lock.unlock()
  }

  /**
   * A SAF tree grant is already bound to one directory document, so it is the
   * root identity. Dropping the `.stfolder` marker keeps the user's directory
   * free of Syncpeer bookkeeping and avoids providers that hide dot-files.
   */
  private fun currentTree(root: Root): DocumentFile {
    // The persisted grant is the identity: it must still map to this root and
    // still resolve to a directory. A tree DocumentFile's own uri is its
    // document uri, never the tree uri, so it is not compared here.
    SafNativeRoots.resolve(context, root.rootId)
    val tree = DocumentFile.fromTreeUri(context, Uri.parse(root.treeUri))
      ?: throw IllegalStateException("Selected folder is unavailable.")
    if (!tree.isDirectory) throw IllegalStateException("Selected folder is unavailable.")
    return tree
  }

  private fun initialize(root: Root) {
    currentTree(root)
  }

  private fun checkHealth(root: Root) {
    currentTree(root)
  }

  private fun list(root: Root, path: String): List<Map<String, Any>> {
    requirePermission(root)
    val directory = resolve(root, path, directory = true)
      ?: throw FileNotFoundException("Selected folder directory is unavailable.")
    return (directory.listFiles() ?: emptyArray())
      .filter { it.exists() && it.name != null }
      .filter { !isInternal(it.name!!) }
      .map { entry ->
        mapOf(
          "name" to entry.name!!,
          "kind" to if (entry.isDirectory) "directory" else "file",
          "size" to if (entry.isDirectory) 0L else entry.length(),
          "modifiedMs" to entry.lastModified().coerceAtLeast(0L),
          "revision" to revision(entry),
        )
      }
      .sortedBy { it["name"] as String }
  }

  private fun stat(root: Root, path: String): Map<String, Any>? {
    requirePermission(root)
    if (path.isEmpty()) return mapOf("name" to (root.tree.name ?: "Syncpeer"), "kind" to "directory", "size" to 0L,
      "modifiedMs" to root.tree.lastModified().coerceAtLeast(0L), "revision" to revision(root.tree))
    val entry = resolve(root, path, directory = null) ?: return null
    return mapOf("name" to path.substringAfterLast('/'), "kind" to if (entry.isDirectory) "directory" else "file",
      "size" to if (entry.isDirectory) 0L else entry.length(),
      "modifiedMs" to entry.lastModified().coerceAtLeast(0L), "revision" to revision(entry))
  }

  private fun read(root: Root, path: String, offset: Long, size: Int): ByteArray {
    requirePermission(root)
    if (offset < 0 || size < 0 || size > MAX_READ) throw IllegalArgumentException("Invalid read range.")
    val entry = resolve(root, path, directory = false) ?: throw FileNotFoundException("Selected file is unavailable.")
    val bytes = ByteArray(size)
    val stream = context.contentResolver.openInputStream(entry.uri)
      ?: throw FileNotFoundException("Selected file is unavailable.")
    stream.use {
      skipFully(it, offset)
      var consumed = 0
      while (consumed < size) {
        val count = it.read(bytes, consumed, size - consumed)
        if (count < 0) throw EOFException("Selected file ended before the requested range.")
        consumed += count
      }
    }
    return bytes
  }

  private fun begin(root: Root, path: String, size: Long): Long {
    requirePermission(root)
    if (size < 0) throw IllegalArgumentException("Invalid file size.")
    val name = path.substringAfterLast('/')
    val parent = resolve(root, path.substringBeforeLast('/', ""), directory = true)
      ?: throw FileNotFoundException("Selected folder directory is unavailable.")
    val temporary = parent.createFile("application/octet-stream", "$TEMPORARY_PREFIX$name")
      ?: throw IllegalStateException("Selected folder could not create a temporary file.")
    val stream = context.contentResolver.openOutputStream(temporary.uri, "w")
      ?: run { temporary.delete(); throw IllegalStateException("Selected folder is not writable.") }
    val writerId = nextWriter.incrementAndGet()
    writers[writerId] = Writer(root, temporary, parent, name, stream, size)
    return writerId
  }

  private fun writeBytes(writerId: Long, offset: Long, bytes: ByteArray, length: Int = bytes.size) {
    val writer = writers[writerId] ?: throw IllegalStateException("Selected folder writer is closed.")
    if (writer.closed) throw IllegalStateException("Selected folder writer is closed.")
    if (offset < 0 || offset + length > writer.size) throw IllegalArgumentException("Invalid write range.")
    writer.stream.write(bytes, 0, length)
  }

  private fun writeBytes(writerId: Long, offset: Long, values: JSONArray) {
    val bytes = ByteArray(values.length()) { index ->
      val value = values.getInt(index)
      if (value !in 0..255) throw IllegalArgumentException("Invalid byte value.")
      value.toByte()
    }
    writeBytes(writerId, offset, bytes)
  }

  private fun commit(writerId: Long) {
    val writer = writers.remove(writerId) ?: throw IllegalStateException("Selected folder writer is closed.")
    try {
      writer.stream.flush()
      (writer.stream as? java.io.FileOutputStream)?.fd?.sync()
    } catch (_: java.io.IOException) {
      // SAF streams are not required to expose a file descriptor; the closed
      // stream and the completed rename below are the durable boundary.
    } finally {
      writer.stream.close()
      writer.closed = true
    }
    finishDocumentReplacement(writer.temporary, writer.parent.findFile(writer.name), writer.name,
      "$BACKUP_PREFIX${writer.name}",
      { document, newName -> document.renameTo(newName) },
      { document -> document.delete() })
  }

  private fun abort(writerId: Long) {
    val writer = writers.remove(writerId) ?: return
    if (!writer.closed) {
      try { writer.stream.close() } catch (_: java.io.IOException) { /* best effort */ }
      writer.closed = true
    }
    writer.temporary.delete()
  }

  private fun makeDirectory(root: Root, path: String) {
    requirePermission(root)
    val segments = segments(path)
    var current = root.tree
    for (segment in segments) {
      val existing = current.findFile(segment)
      current = when {
        existing != null && existing.isDirectory -> existing
        existing != null -> throw IllegalStateException("Selected folder path conflicts with a file.")
        else -> current.createDirectory(segment)
          ?: throw IllegalStateException("Selected folder could not create a directory.")
      }
    }
  }

  private fun remove(root: Root, path: String, directory: Boolean) {
    requirePermission(root)
    val entry = resolve(root, path, directory = null) ?: return
    if (directory) {
      val children = entry.listFiles() ?: emptyArray()
      if (children.any { it.exists() && !isInternal(it.name ?: "") }) {
        throw IllegalStateException("Selected folder directory is not empty.")
      }
      // Internal staging leftovers are not user data.
      children.forEach { it.delete() }
    }
    if (!entry.delete()) throw IllegalStateException("Selected folder entry could not be deleted.")
  }

  private fun removeFiles(root: Root, paths: JSONArray) {
    requirePermission(root)
    for (index in 0 until paths.length()) {
      remove(root, paths.getString(index), directory = false)
    }
  }

  private fun copy(root: Root, source: String, target: String) {
    requirePermission(root)
    val sourceEntry = resolve(root, source, directory = false)
      ?: throw FileNotFoundException("Selected file is unavailable.")
    val targetEntry = resolve(root, target, directory = null)
    if (targetEntry != null) {
      if (targetEntry.isDirectory) throw IllegalStateException("Selected folder target is a directory.")
    }
    val parent = resolve(root, target.substringBeforeLast('/', ""), directory = true)
      ?: throw FileNotFoundException("Selected folder target directory is unavailable.")
    val temporary = parent.createFile("application/octet-stream", "$TEMPORARY_PREFIX${target.substringAfterLast('/')}")
      ?: throw IllegalStateException("Selected folder could not create a temporary file.")
    try {
      context.contentResolver.openInputStream(sourceEntry.uri).use { input ->
        if (input == null) throw FileNotFoundException("Selected file is unavailable.")
        context.contentResolver.openOutputStream(temporary.uri, "w").use { output ->
          if (output == null) throw IllegalStateException("Selected folder is not writable.")
          input.copyTo(output, 64 * 1024)
          output.flush()
        }
      }
    } catch (error: Exception) {
      temporary.delete()
      throw error
    }
    finishDocumentReplacement(temporary, parent.findFile(target.substringAfterLast('/')),
      target.substringAfterLast('/'), "$BACKUP_PREFIX${target.substringAfterLast('/')}",
      { document, newName -> document.renameTo(newName) },
      { document -> document.delete() })
  }

  private fun resolve(root: Root, path: String, directory: Boolean?): DocumentFile? {
    var current = root.tree
    for (segment in segments(path)) {
      if (current.isFile) return null
      current = current.findFile(segment) ?: return null
      if (!current.exists()) return null
    }
    if (directory == true && !current.isDirectory) return null
    if (directory == false && !current.isFile) return null
    return current
  }

  private fun segments(path: String): List<String> {
    if (path.isEmpty()) return emptyList()
    if (path.startsWith("/") || path.contains('\\') || path.contains('\u0000')) {
      throw IllegalArgumentException("Selected folder path is invalid.")
    }
    val parts = path.split('/')
    if (parts.any { it.isEmpty() || it == "." || it == ".." }) {
      throw IllegalArgumentException("Selected folder path is invalid.")
    }
    return parts
  }

  private fun revision(entry: DocumentFile): String =
    "${entry.uri}:${entry.length()}:${entry.lastModified()}"

  private fun isInternal(name: String): Boolean =
    name.startsWith(".syncpeer-") || name == ".stfolder" || name == ".stversions"

  private fun skipFully(input: java.io.InputStream, count: Long) {
    var remaining = count
    while (remaining > 0) {
      val skipped = input.skip(remaining)
      if (skipped > 0) remaining -= skipped
      else if (input.read() < 0) throw EOFException("Selected file ended before the requested range.")
      else remaining -= 1
    }
  }

  private companion object {
    const val SAF_PREFIX = "saf:"
    /** Disjoint from the private storage handle space, which starts at 1. */
    const val HANDLE_BASE = 1L shl 32
    const val TEMPORARY_PREFIX = ".syncpeer-tmp-"
    const val BACKUP_PREFIX = ".syncpeer-backup-"
    const val MAX_READ = 2 * 1024 * 1024
  }
}

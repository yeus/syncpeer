package dev.syncpeer.synthetic.editor

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.system.Os
import android.util.Log
import java.security.MessageDigest

/**
 * Read-only probe of the provider's file-descriptor path.
 *
 * Third-party readers such as KeePass2Android open documents through
 * `openFileDescriptor` and read with pread. This activity reproduces exactly that
 * access pattern for a document it was granted, logs both digests, and never
 * writes to the document.
 */
class DescriptorProbeActivity : Activity() {
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val uri = intent.data
    Thread {
      val descriptor = runCatching {
        val source = checkNotNull(uri)
        var size = 0L
        var hex = "none"
        // Exactly the access pattern a third-party reader uses for a SAF document.
        contentResolver.openFileDescriptor(source, "r")!!.use { descriptor ->
          val digest = MessageDigest.getInstance("SHA-256")
          val buffer = ByteArray(65_536)
          var offset = 0L
          while (true) {
            val count = Os.pread(descriptor.fileDescriptor, buffer, 0, buffer.size, offset)
            if (count <= 0) break
            digest.update(buffer, 0, count)
            offset += count
          }
          size = offset
          hex = digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
        }
        "size=$size sha256=$hex"
      }.getOrElse { "error=${it.javaClass.simpleName}:${it.message?.take(120)}" }
      val stream = runCatching {
        val source = checkNotNull(uri)
        val digest = MessageDigest.getInstance("SHA-256")
        var size = 0L
        contentResolver.openInputStream(source)!!.use { input ->
          val buffer = ByteArray(65_536)
          while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            digest.update(buffer, 0, count)
            size += count
          }
        }
        "size=$size sha256=${digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }}"
      }.getOrElse { "error=${it.javaClass.simpleName}" }
      Log.i("SyncpeerProbe", "descriptor $descriptor")
      Log.i("SyncpeerProbe", "stream $stream")
      runOnUiThread { finish() }
    }.start()
  }
}

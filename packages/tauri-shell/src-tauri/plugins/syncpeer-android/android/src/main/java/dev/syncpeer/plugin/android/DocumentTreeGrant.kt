package dev.syncpeer.plugin.android

internal const val ROOT_DOCUMENT_ID = "syncpeer-root"
internal const val LOCAL_ROOT_DOCUMENT_ID = "syncpeer-local-root"
internal const val LOCAL_SCOPE_PREFIX = "local/"

/**
 * Returns the tree document ID that covers [documentId] for a durable grant.
 * A file is covered by its immediate containing folder; a directory is its own
 * tree root. Virtual roots and malformed IDs have no tree grant.
 */
internal fun treeDocumentId(documentId: String, directory: Boolean): String? {
  val scope = if (documentId.startsWith(LOCAL_SCOPE_PREFIX)) LOCAL_SCOPE_PREFIX else ""
  val body = documentId.removePrefix(scope)
  if (body == ROOT_DOCUMENT_ID || body == LOCAL_ROOT_DOCUMENT_ID) return null
  val separator = body.indexOf('/')
  if (separator <= 0) return null
  val folderId = body.substring(0, separator)
  if (folderId.isEmpty()) return null
  if (directory) {
    val normalized = body.trimEnd('/')
    if (normalized.isEmpty()) return null
    return scope + normalized + "/"
  }
  val path = body.substring(separator + 1)
  val parent = path.substringBeforeLast('/', "")
  return scope + folderId + "/" + if (parent.isEmpty()) "" else "$parent/"
}

/** Path inside its shared folder for a document ID; null for virtual roots and malformed IDs. */
internal fun documentFolderRelativePath(documentId: String): String? {
  val body = documentId.removePrefix(LOCAL_SCOPE_PREFIX)
  if (body == ROOT_DOCUMENT_ID || body == LOCAL_ROOT_DOCUMENT_ID) return null
  val separator = body.indexOf('/')
  if (separator <= 0) return null
  return body.substring(separator + 1).trimEnd('/')
}

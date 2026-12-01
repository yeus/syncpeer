package dev.syncpeer.plugin.android

import android.content.Intent

/**
 * A document opened through another app must carry a persistable grant; a
 * temporary ACTION_VIEW grant is lost when the launching task goes away and
 * editors such as KeePass2Android then report DocumentAccessRevokedException.
 * Write is only offered for a writable file, never for a directory or a
 * remote-only document. A tree grant is offered only when the caller also
 * supplies a tree URI that covers the document.
 */
internal fun safOpenWithFlags(isDirectory: Boolean, canWrite: Boolean, treeGrant: Boolean): Int =
  Intent.FLAG_GRANT_READ_URI_PERMISSION or
    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
    (if (!isDirectory && canWrite) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0) or
    (if (treeGrant) Intent.FLAG_GRANT_PREFIX_URI_PERMISSION else 0)

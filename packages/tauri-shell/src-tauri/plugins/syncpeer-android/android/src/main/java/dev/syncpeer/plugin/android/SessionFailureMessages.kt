package dev.syncpeer.plugin.android

/** The provider marks app-authored session failures so the plugin can preserve them. */
internal const val SESSION_FAILURE_PREFIX = "SYNCPEER_SESSION_FAILURE:"

internal fun prefixedSessionFailure(message: String): String = "$SESSION_FAILURE_PREFIX$message"

internal fun prefixedSessionFailureText(message: String?): String? {
  val value = message?.trim() ?: return null
  if (!value.startsWith(SESSION_FAILURE_PREFIX)) return null
  return value.removePrefix(SESSION_FAILURE_PREFIX).trim().takeIf { it.isNotEmpty() }
}

/**
 * The specific failure of the operation wins over the last background-session
 * reason. A stale "not connected" status must never prefix a wrong-password
 * answer with a service-unavailable sentence.
 */
internal fun sessionFailureReason(statusReason: String?, error: Throwable): String {
  val specific = safeSessionError(error)
  if (specific != UNKNOWN_SESSION_FAILURE) return specific
  return statusReason?.trim()?.takeIf { it.isNotEmpty() } ?: specific
}

internal const val UNKNOWN_SESSION_FAILURE = "Peer connection could not be established."

/** Map a raw session error to a plain, user-safe reason. */
internal fun safeSessionError(error: Throwable): String {
  val text = generateSequence(error as Throwable?) { it.cause }
    .mapNotNull { it.message }
    .joinToString(" ")
  return when {
    text.contains("Encryption password does not match this folder.", ignoreCase = true) ->
      "Encryption password does not match this folder."
    text.contains("Peer has not supplied an encryption verification token", ignoreCase = true) ->
      "The peer has not supplied a verification token for this encrypted folder."
    text.contains("Connected peer does not offer this encrypted folder", ignoreCase = true) ->
      "The connected peer no longer shares this encrypted folder."
    text.contains("No authenticated peer is available to verify", ignoreCase = true) ->
      "The authenticated peer is unavailable for folder-password verification."
    Regex("connection attempt was cancelled|signal is aborted", RegexOption.IGNORE_CASE)
      .containsMatchIn(text) -> "The previous connection attempt was cancelled. Try again."
    Regex("restarting its local storage service|document runtime", RegexOption.IGNORE_CASE)
      .containsMatchIn(text) -> "Syncpeer is restarting its local storage service. Try again in a moment."
    Regex("not authorized|approval|unknown device|not in config|not configured", RegexOption.IGNORE_CASE)
      .containsMatchIn(text) -> "The other device has not approved this device yet."
    Regex("timeout|timed out", RegexOption.IGNORE_CASE)
      .containsMatchIn(text) -> "The peer connection timed out. Try again."
    text.contains("No service-owned peer session", ignoreCase = true) ->
      "The peer session is not connected. Try again."
    else -> UNKNOWN_SESSION_FAILURE
  }
}

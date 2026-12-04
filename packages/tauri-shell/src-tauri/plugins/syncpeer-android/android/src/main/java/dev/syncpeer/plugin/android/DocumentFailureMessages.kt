package dev.syncpeer.plugin.android

import java.io.FileNotFoundException

/** Fixed marker for an app-classified document failure; never user text. */
internal const val DOCUMENT_FAILURE_CODE_PREFIX = "SYNCPEER_DOCUMENT_FAILURE:"

/** User-facing text for a transient document-runtime restart. */
internal const val DOCUMENT_RUNTIME_RESTARTING_MESSAGE =
  "Syncpeer is restarting its local storage service. Try again in a moment."

/** User-facing text when automatic recovery gave up. */
internal const val DOCUMENT_RUNTIME_UNAVAILABLE_MESSAGE =
  "Syncpeer could not restart its local storage service. Reopen Syncpeer to retry."

/**
 * A provider-authored failure whose message is already a fixed, path-free
 * sentence. The provider decides the wording once; the plugin must not classify
 * the resulting text a second time.
 */
internal class DocumentProviderFailure(message: String) : FileNotFoundException(message)

private const val DOCUMENT_RUNTIME_UNKNOWN_MESSAGE =
  "Syncpeer's local storage service is unavailable. Reopen Syncpeer to retry."

/** Fixed, non-sensitive JS isolate refusal that may traverse provider IPC. */
internal const val DOCUMENT_RECOVERY_LOCAL_PROFILE_EXISTS_CODE = "SYNCPEER_LOCAL_PROFILE_EXISTS"

/**
 * Only app-authored summaries may reach the UI. Arbitrary exception text can
 * contain storage paths, file names or credential material.
 */
private val safeDocumentFailureMessages = setOf(
  DOCUMENT_RUNTIME_RESTARTING_MESSAGE,
  DOCUMENT_RUNTIME_UNAVAILABLE_MESSAGE,
  DOCUMENT_RUNTIME_UNKNOWN_MESSAGE,
  DOCUMENT_RECOVERY_LOCAL_PROFILE_EXISTS_CODE,
  "Document runtime unavailable.",
  // App-authored, path-free provider refusals. They are already precise and
  // actionable, so a file manager should show them instead of a fallback.
  "Document folder is not open.",
  "Folder credentials are unavailable.",
  "Folder is not open.",
  "Document is stale. Update it in Syncpeer.",
  "This file is available remotely only. Download it in Syncpeer to open it here.",
  "Document is not available on this device.",
  "Document folder is unavailable.",
  "Document is unavailable.",
)

/** Translate a native runtime status into a safe, plain-language failure. */
internal fun documentRuntimeFailureMessage(summary: String): String {
  val text = summary.trim()
  return when {
    text.contains(PRIVATE_STORAGE_UNRECOGNIZED) -> text
    text.contains("Existing metadata requires") -> text
    text.contains("Protected metadata key is invalid") -> text
    text.contains("is restarting", ignoreCase = true) ||
      text.startsWith("Document runtime is retrying") ||
      text.startsWith("Starting document access") ||
      text == "Document runtime unavailable." -> DOCUMENT_RUNTIME_RESTARTING_MESSAGE
    text.contains("could not recover", ignoreCase = true) -> DOCUMENT_RUNTIME_UNAVAILABLE_MESSAGE
    else -> DOCUMENT_RUNTIME_UNKNOWN_MESSAGE
  }
}

/** Fixed categories only; never persist exception messages containing user paths or secrets. */
internal fun documentStorageFailureCategory(error: Throwable): String {
  val chain = generateSequence(error as Throwable?) { it.cause }.take(5).toList()
  val messages = chain.map { it.message.orEmpty() }
  return when {
    messages.any { it.contains(PRIVATE_STORAGE_UNRECOGNIZED) } -> "unrecognized-private-storage"
    messages.any { it.contains("Existing metadata requires") } -> "protected-metadata-key-missing"
    messages.any { it.contains("Protected metadata key is invalid") } -> "protected-metadata-key-invalid"
    messages.any { it.contains("Remembered credential key is missing") } -> "keystore-alias-missing"
    messages.any { it.contains("Invalid remembered credential") } -> "remembered-secret-invalid"
    chain.any { it.javaClass.simpleName == "AEADBadTagException" } -> "protected-secret-decryption"
    messages.any { it.contains("Replica root is busy", ignoreCase = true) } -> "replica-lock"
    chain.any { it.javaClass.simpleName == "TimeoutException" } -> "runtime-timeout"
    messages.any { it.contains("vault is locked", ignoreCase = true) } -> "vault-locked"
    messages.any { it.contains("Document is stale", ignoreCase = true) } -> "stale"
    messages.any { it.contains("Document runtime", ignoreCase = true) &&
      (it.contains("closed", ignoreCase = true) ||
        it.contains("closing", ignoreCase = true)) } -> "runtime-closed"
    messages.any { it.contains("folder is not open", ignoreCase = true) } -> "folder-not-open"
    messages.any { it.contains("replica file is unavailable", ignoreCase = true) } -> "replica-unavailable"
    messages.any { it.contains("invalid document id", ignoreCase = true) } -> "invalid-document-id"
    messages.any { it.contains("too many open documents", ignoreCase = true) } -> "too-many-open"
    messages.any { it.contains("invalid document range", ignoreCase = true) } -> "invalid-range"
    messages.any { it.contains("selected folder is unavailable", ignoreCase = true) } -> "folder-unavailable"
    messages.any { it.contains("document is not a directory", ignoreCase = true) } -> "not-a-directory"
    messages.any { it.contains("credentials are unavailable", ignoreCase = true) } -> "folder-credentials"
    messages.any { it.contains("document runtime unavailable", ignoreCase = true) ||
      it.contains("storage service is unavailable", ignoreCase = true) } -> "runtime-unavailable"
    messages.any { it.contains("permission denied", ignoreCase = true) } -> "permission"
    else -> "other"
  }
}

private val documentFailureTexts = mapOf(
  "vault-locked" to "Syncpeer is locked. Open Syncpeer and unlock it to browse its documents.",
  "folder-not-open" to "Syncpeer is still opening this folder. Try again in a moment.",
  "folder-credentials" to "Syncpeer cannot unlock this folder yet. Open Syncpeer and try again.",
  "replica-unavailable" to "This file is not stored on this device yet. Open it in Syncpeer first.",
  "document-unavailable" to "This file is not stored on this device yet. Open it in Syncpeer first.",
  "stale" to "Document is stale. Update it in Syncpeer.",
  "remote-only" to "This file is available remotely only. Download it in Syncpeer to open it here.",
  "invalid-document-id" to "Syncpeer does not recognize this document link.",
  "too-many-open" to "Too many Syncpeer documents are open. Close some and try again.",
  "permission" to "Syncpeer cannot access this folder. Check its permissions.",
  "storage-request" to DOCUMENT_RUNTIME_RESTARTING_MESSAGE,
  "folder-unavailable" to "Syncpeer cannot find this folder. Reopen Syncpeer and try again.",
  "open-documents" to "Close this folder's files that are open in other apps, then try again.",
  "migration-missing" to "This folder has no finished storage switch to clean up.",
  "migration-changed" to "This folder's storage changed since the switch; nothing was removed.",
  "backend-migration-required" to
    "This folder already uses different storage. Move it from its folder settings instead.",
)

/**
 * Fixed categories the JS document isolate may report. Categories without user
 * text are still journaled; those with text become the user-visible message.
 */
internal val documentRuntimeFailureCategories: Set<String> = documentFailureTexts.keys + setOf(
  "protected-metadata-key", "keystore-key-missing", "local-profile-exists", "other",
)

/** Extract a bounded app-authored category from a fixed failure code. */
internal fun documentFailureCategoryOf(error: Throwable): String? {
  var current: Throwable? = error
  while (current != null) {
    val message = current.message?.trim()
    if (message != null && message.startsWith(DOCUMENT_FAILURE_CODE_PREFIX)) {
      return message.removePrefix(DOCUMENT_FAILURE_CODE_PREFIX).takeIf { code ->
        code.matches(Regex("[a-z-]{2,32}")) && documentFailureTexts.containsKey(code)
      }
    }
    current = current.cause
  }
  return null
}

/**
 * Provider-facing failure text.
 *
 * A file manager is never saving passwords, so the provider must not reuse the
 * command wording. Every category is precise and free of paths or names.
 */
internal fun documentProviderFailureMessage(error: Throwable): String {
  privateStorageFailureMessage(error)?.let { return it }
  documentFailureCategoryOf(error)?.let { code -> return documentFailureTexts.getValue(code) }
  var current: Throwable? = error
  while (current != null) {
    val message = current.message?.trim()
    if (message != null && message in safeDocumentFailureMessages) return message
    current = current.cause
  }
  return when (documentStorageFailureCategory(error)) {
    "vault-locked" -> "Syncpeer is locked. Open Syncpeer and unlock it to browse its documents."
    "folder-not-open" -> "Syncpeer is still opening this folder. Try again in a moment."
    "folder-credentials" -> "Syncpeer cannot unlock this folder yet. Open Syncpeer and try again."
    "replica-unavailable" -> "This file is not stored on this device yet. Open it in Syncpeer first."
    "stale" -> "Document is stale. Update it in Syncpeer."
    "runtime-closed" -> DOCUMENT_RUNTIME_RESTARTING_MESSAGE
    "invalid-document-id" -> "Syncpeer does not recognize this document link."
    "too-many-open" -> "Too many Syncpeer documents are open. Close some and try again."
    "invalid-range" -> "Syncpeer could not read the requested part of this document."
    "folder-unavailable" -> "Syncpeer cannot access this folder right now. Check its storage."
    "not-a-directory" -> "This Syncpeer link does not point to a folder."
    "replica-lock" -> "Another Syncpeer operation is using this folder. Try again in a moment."
    "permission" -> "Syncpeer cannot access this folder. Check its permissions."
    "runtime-timeout" -> "Syncpeer's document service is taking too long. Try again in a moment."
    "runtime-unavailable" -> DOCUMENT_RUNTIME_RESTARTING_MESSAGE
    else -> "Syncpeer could not open this document. Reopen Syncpeer and try again."
  }
}

/** The provider already chose a fixed sentence; never re-classify it. */
internal fun documentCommandRejectionMessage(error: Throwable): String {
  val providerFailure = generateSequence(error as Throwable?) { it.cause }
    .filterIsInstance<DocumentProviderFailure>()
    .firstOrNull()
  return providerFailure?.message ?: documentCommandFailureMessage(error)
}

/** Preserve a safe app-authored cause; never forward arbitrary exception text. */
internal fun documentCommandFailureMessage(error: Throwable): String {
  privateStorageFailureMessage(error)?.let { return it }
  documentFailureCategoryOf(error)?.let { code -> return documentFailureTexts.getValue(code) }
  var current: Throwable? = error
  while (current != null) {
    val message = current.message?.trim()
    if (message != null && message in safeDocumentFailureMessages) return message
    current = current.cause
  }
  return when (documentStorageFailureCategory(error)) {
    "vault-locked" -> "Unlock Syncpeer's protected local storage before saving folder passwords."
    "runtime-timeout" -> "Syncpeer's document service timed out. The current peer connection was not changed."
    "runtime-closed", "runtime-unavailable" -> DOCUMENT_RUNTIME_RESTARTING_MESSAGE
    "protected-metadata-key-missing", "protected-metadata-key-invalid",
    "protected-secret-decryption", "keystore-alias-missing" ->
      "Protected local storage could not be opened. Check Syncpeer storage settings."
    else -> "Document operation failed. Check the vault and Android System WebView."
  }
}

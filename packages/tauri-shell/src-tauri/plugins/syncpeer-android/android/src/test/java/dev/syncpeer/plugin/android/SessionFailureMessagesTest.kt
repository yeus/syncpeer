package dev.syncpeer.plugin.android

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionFailureMessagesTest {
  @Test fun mapsRawSessionErrorsToPlainReasons() {
    assertEquals("The previous connection attempt was cancelled. Try again.",
      safeSessionError(IllegalStateException("signal is aborted without reason")))
    assertEquals("Syncpeer is restarting its local storage service. Try again in a moment.",
      safeSessionError(IllegalStateException("Document runtime is restarting.")))
    assertEquals("The other device has not approved this device yet.",
      safeSessionError(IllegalStateException("waiting for approval of this client")))
    assertEquals("The peer connection timed out. Try again.",
      safeSessionError(IllegalStateException("connection timed out")))
    assertEquals("Encryption password does not match this folder.",
      safeSessionError(IllegalStateException("Encryption password does not match this folder.")))
    assertEquals("The peer has not supplied a verification token for this encrypted folder.",
      safeSessionError(IllegalStateException("Peer has not supplied an encryption verification token for this folder.")))
    assertEquals("The authenticated peer is unavailable for folder-password verification.",
      safeSessionError(IllegalStateException("No authenticated peer is available to verify a folder password.")))
    assertEquals("Peer connection could not be established.",
      safeSessionError(IllegalStateException("unexpected transport failure /secret/path")))
    assertEquals("Peer connection could not be established.",
      safeSessionError(IllegalStateException("unexpected transport failure")))
  }

  @Test fun theOperationFailureWinsOverAStaleServiceStatus() {
    // A wrong folder password must never be reported with a service-unavailable
    // prefix left over from an earlier background-session state.
    assertEquals("Encryption password does not match this folder.",
      sessionFailureReason("The peer session is not connected. Try again.",
        IllegalStateException("Encryption password does not match this folder.")))
    assertEquals("The other device has not approved this device yet.",
      sessionFailureReason("Peer is no longer connected",
        IllegalStateException("waiting for approval of this client")))
    // Only an unclassified failure falls back to the last known status reason.
    assertEquals("The peer session is not connected. Try again.",
      sessionFailureReason("The peer session is not connected. Try again.",
        IllegalStateException("unexpected transport failure /secret/path")))
    assertEquals(UNKNOWN_SESSION_FAILURE,
      sessionFailureReason(null, IllegalStateException("unexpected transport failure")))
  }

  @Test fun preservesOnlyPrefixedProviderReasons() {
    val prefixed = prefixedSessionFailure("The previous connection attempt was cancelled. Try again.")
    assertEquals("The previous connection attempt was cancelled. Try again.",
      prefixedSessionFailureText(prefixed))
    assertEquals(null, prefixedSessionFailureText("raw /data/user/0/secret"))
  }
}

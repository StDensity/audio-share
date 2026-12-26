package dev.remoteaudio.control.data

/**
 * The audio engine boundary implemented by the Media3 PlaybackService.
 * Keeping it primitive-only lets the control/lease state machine be tested
 * without Media3 or a device.
 */
interface PlaybackEngine {
    fun playStream(
        url: String,
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
    )

    /** Pause the local player while keeping the media item/notification. */
    fun pauseLocal()

    /** Stop and discard the local stream (takeover, expiry, sign-out). */
    fun stopLocal()

    // ---- receive-only WebRTC --------------------------------------------

    fun supportsWebRtc(): Boolean = false

    /**
     * Switch Media3 to the metadata-only/silent carrier for WebRTC and create a
     * single fully gathered non-trickle recvonly offer. No local media is
     * captured; callback must never include SDP in error messages.
     */
    fun prepareWebRtcOffer(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
        callback: (Result<String>) -> Unit,
    ) {
        callback(Result.failure(UnsupportedOperationException("WebRTC unavailable")))
    }

    /** Apply the server's single answer SDP to the same peer connection. */
    fun setWebRtcAnswer(sdp: String, callback: (Result<Unit>) -> Unit) {
        callback(Result.failure(UnsupportedOperationException("WebRTC unavailable")))
    }

    /**
     * Resume an already connected paused peer connection without new signalling.
     * Returns true when playout was resumed; onEnginePlaying is still only
     * reported after fresh inbound media progress (or the start watchdog falls
     * back to HTTP).
     */
    fun resumeWebRtc(): Boolean = false

    /** Update Media3 metadata on track changes without restarting WebRTC. */
    fun updateWebRtcMetadata(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
    ) {}

    /** Abort the WebRTC attempt/session and discard the silent carrier. */
    fun stopWebRtc() {}

    /** Initialize the WebRTC factory/audio device module ahead of playback. */
    fun warmUpWebRtc() {}
}

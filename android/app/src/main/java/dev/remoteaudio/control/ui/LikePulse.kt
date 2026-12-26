package dev.remoteaudio.control.ui

/**
 * Pure state for the artwork heart pulse. Arming only records a user request;
 * a pulse token is emitted only after the server confirms the current track is
 * liked. The animation is keyed to the token in a separate effect so clearing
 * the armed flag can never cancel the animation itself.
 */
internal data class LikePulseState(
    val trackUri: String? = null,
    val armed: Boolean = false,
    val token: Int = 0,
) {
    fun forTrack(uri: String?): LikePulseState =
        if (uri == trackUri) this else LikePulseState(trackUri = uri)

    fun armedFor(uri: String?): LikePulseState = when {
        uri.isNullOrBlank() -> this
        uri != trackUri -> LikePulseState(trackUri = uri, armed = true)
        else -> copy(armed = true)
    }

    fun observe(
        confirmedLiked: Boolean,
        ready: Boolean,
        loading: Boolean,
        busy: Boolean,
        failed: Boolean,
    ): LikePulseState {
        if (!armed) return this
        if (confirmedLiked) return copy(armed = false, token = token + 1)
        if ((ready && !loading && !busy) || (!loading && !busy && failed)) {
            return copy(armed = false)
        }
        return this
    }
}

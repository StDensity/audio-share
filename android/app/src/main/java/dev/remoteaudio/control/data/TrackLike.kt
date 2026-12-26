package dev.remoteaudio.control.data

/** Where the current track's favorite state came from. */
enum class LikeSource { None, Server }

/**
 * Favorite state for the track currently displayed on Now Playing.
 *
 * [uri] is always the Spotify track URI the state belongs to, so async results
 * can be discarded when the track changes before they arrive.
 */
data class TrackLikeState(
    val uri: String = "",
    val liked: Boolean = false,
    val source: LikeSource = LikeSource.None,
    val loading: Boolean = false,
    val busy: Boolean = false,
    val failed: Boolean = false,
) {
    val available: Boolean get() = uri.isNotBlank()

    /** Ready only after an exact, confirmed response from /api/track/liked. */
    val ready: Boolean
        get() = available && !loading && !busy && !failed && source == LikeSource.Server

    /** In-app taps may re-check a failed/unknown lookup; mutations require [ready]. */
    val canRetryOrToggle: Boolean get() = available && !loading && !busy
}

private val SPOTIFY_TRACK_URI = Regex("^spotify:track:[A-Za-z0-9]{1,180}$")

/** Returns a strict Spotify track URI, rejecting query/path injection attempts. */
fun normalizeSpotifyTrackUri(value: String?): String? {
    val trimmed = value?.trim().orEmpty()
    return if (SPOTIFY_TRACK_URI.matches(trimmed)) trimmed else null
}

private val SPOTIFY_TRACK_ID = Regex("^[A-Za-z0-9]{22}$")

/**
 * The control state carries the track URI when available; older/mock payloads
 * use a full spotify:track:... id in trackId, and real Spotify MPRIS reports
 * the D-Bus object path /com/spotify/track/<22-char id>. Only that exact
 * Spotify path is converted; ads/unknown paths and bare titles are rejected.
 */
fun spotifyTrackUri(track: Track?): String? {
    normalizeSpotifyTrackUri(track?.uri)?.let { return it }
    normalizeSpotifyTrackUri(track?.trackId)?.let { return it }
    val mpris = track?.trackId?.trim().orEmpty()
    if (mpris.startsWith("/com/spotify/track/")) {
        val id = mpris.removePrefix("/com/spotify/track/")
        if (SPOTIFY_TRACK_ID.matches(id)) return "spotify:track:$id"
    }
    return null
}

fun likeSourceLabel(source: LikeSource): String = when (source) {
    LikeSource.None -> ""
    LikeSource.Server -> "Synced with Spotify"
}

internal const val LEGACY_LOCAL_FAVORITES_KEY = "local_favorites_v1"

/**
 * The device-local fallback was removed; Spotify via /api/track/liked is the
 * sole source of truth. Delete only the obsolete key during app upgrade,
 * without reading, migrating or touching any other stored data.
 */
fun removeObsoleteLocalFavorites(store: KeyValueStore) {
    store.remove(LEGACY_LOCAL_FAVORITES_KEY)
}

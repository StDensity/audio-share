package dev.remoteaudio.control.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString

/**
 * Small, non-secret snapshot rendered by the home-screen widget and persisted
 * outside the encrypted session store. It deliberately contains only visible
 * playback metadata/control state: no server URL, token, cookie, lease or
 * stream URL.
 */
@Serializable
data class WidgetSnapshot(
    val authenticated: Boolean = false,
    val hasTrack: Boolean = false,
    val title: String = "Remote Audio",
    val artist: String = "",
    val artworkUrl: String = "",
    val trackKey: String = "",
    val trackUri: String = "",
    val playing: Boolean = false,
    val canTogglePlay: Boolean = false,
    val statusText: String = "Disconnected",
    val statusTone: String = "muted",
    val repeatMode: String = "none",
    val repeatAvailable: Boolean = false,
    val liked: Boolean = false,
    val likeAvailable: Boolean = false,
    val likeSource: String = "none",
) {
    fun sanitized(): WidgetSnapshot {
        val validTrackUri = normalizeSpotifyTrackUri(trackUri).orEmpty()
        val serverLike = likeSource == "server"
        return copy(
            title = title.take(200),
            artist = artist.take(200),
            artworkUrl = safeArtworkUrl(artworkUrl),
            trackKey = trackKey.take(256),
            trackUri = validTrackUri,
            statusText = statusText.take(80),
            statusTone = when (statusTone) {
                "live", "paused", "warning", "muted" -> statusTone
                else -> "muted"
            },
            repeatMode = when (repeatMode) {
                "context", "track" -> repeatMode
                else -> "none"
            },
            liked = liked && serverLike,
            likeAvailable = likeAvailable && serverLike && validTrackUri.isNotBlank(),
            likeSource = if (serverLike) "server" else "none",
        )
    }
}

/** Only HTTPS artwork without user-info is allowed for widget bitmap loading. */
fun safeArtworkUrl(raw: String?): String {
    val value = raw?.trim().orEmpty()
    if (value.length !in 9..2048) return ""
    if (!value.startsWith("https://")) return ""
    if (value.any { it.isWhitespace() || it.isISOControl() }) return ""
    val rest = value.removePrefix("https://")
    val authority = rest.substringBefore('/').substringBefore('?').substringBefore('#')
    if (authority.isBlank() || authority.contains('@')) return ""
    return value
}

fun widgetStatusOf(ui: AppUiState, hasTrack: Boolean): Pair<String, String> {
    if (ui.auth != AuthState.Main) return "Sign in to control" to "muted"
    if (ui.superseded) return "Moved to another device" to "warning"
    val state = ui.state ?: return "Connecting\u2026" to "muted"
    if (ui.loginRequired || ui.playback == "login_required") return "Login required" to "warning"
    when (ui.playback) {
        "starting" -> return "Starting Spotify\u2026" to "warning"
        "stopping" -> return "Stopping Spotify\u2026" to "warning"
        "failed" -> return "Spotify failed" to "warning"
        "stopped" -> return "Spotify stopped" to "muted"
    }
    if (state.available != true || state.connection != "connected") {
        return if (ui.connectionKind == "stale" || state.connection == "stale") {
            "Reconnecting\u2026" to "warning"
        } else {
            "Disconnected" to "muted"
        }
    }
    if (ui.isPlaying) return "Playing" to "live"
    return when {
        hasTrack -> "Paused" to "paused"
        ui.playback == "idle" || ui.playback == "ready" -> "Nothing playing" to "muted"
        ui.playback == "unavailable" -> "Disconnected" to "muted"
        else -> "Paused" to "paused"
    }
}

fun widgetSnapshotOf(ui: AppUiState): WidgetSnapshot {
    val authMain = ui.auth == AuthState.Main
    val sourceTrack = ui.displayedTrack ?: ui.state?.track
    val visible = authMain && playbackShowsTrack(ui.playback, sourceTrack)
    val track = if (visible) sourceTrack else null
    val hasTrack = track != null && (
        !track.title.isNullOrBlank() ||
            !track.artist.isNullOrBlank() ||
            spotifyTrackUri(track) != null
        )
    val trackUri = spotifyTrackUri(track).orEmpty()
    val (statusText, statusTone) = widgetStatusOf(ui, hasTrack)
    val likeReady = trackUri.isNotBlank() && ui.like.ready && ui.like.uri == trackUri
    val title = if (hasTrack) {
        track?.title?.takeIf { it.isNotBlank() } ?: "Remote Audio"
    } else {
        "Remote Audio"
    }
    val artist = if (hasTrack) {
        track?.artist?.takeIf { it.isNotBlank() } ?: "Unknown artist"
    } else {
        when {
            !authMain -> "Sign in to control"
            ui.state == null -> "Connecting\u2026"
            ui.loginRequired || ui.playback == "login_required" -> "Sign in to Spotify"
            ui.playback == "failed" -> "Spotify unavailable"
            ui.playback == "unavailable" || ui.state?.available != true -> "Not connected"
            else -> "Nothing playing"
        }
    }
    return WidgetSnapshot(
        authenticated = authMain,
        hasTrack = hasTrack,
        title = title,
        artist = artist,
        artworkUrl = safeArtworkUrl(track?.artworkUrl),
        trackKey = if (hasTrack) ui.trackKey else "",
        trackUri = if (hasTrack) trackUri else "",
        playing = ui.isPlaying,
        canTogglePlay = authMain && widgetCanTogglePlay(ui),
        statusText = statusText,
        statusTone = statusTone,
        repeatMode = when (ui.repeatMode) {
            "context", "track" -> ui.repeatMode
            else -> "none"
        },
        repeatAvailable = widgetCanCycleRepeat(ui),
        liked = likeReady && ui.like.liked,
        likeAvailable = widgetCanToggleLike(ui),
        likeSource = if (likeReady) "server" else "none",
    ).sanitized()
}

fun encodeWidgetSnapshot(snapshot: WidgetSnapshot): String =
    AppJson.encodeToString(WidgetSnapshot.serializer(), snapshot.sanitized())

fun decodeWidgetSnapshot(raw: String?): WidgetSnapshot? {
    if (raw.isNullOrBlank() || raw.length > 16_384) return null
    val decoded = runCatching {
        AppJson.decodeFromString(WidgetSnapshot.serializer(), raw)
    }.getOrNull() ?: return null
    return decoded.sanitized()
}

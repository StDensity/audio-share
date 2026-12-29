package dev.remoteaudio.control.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

val AppJson: Json = Json {
    ignoreUnknownKeys = true
    isLenient = true
    explicitNulls = false
    encodeDefaults = false
}

@Serializable
data class Track(
    val title: String? = null,
    val artist: String? = null,
    val album: String? = null,
    val artworkUrl: String? = null,
    val durationMs: Long? = null,
    val trackId: String? = null,
    val uri: String? = null,
)

@Serializable
data class Capabilities(
    val play: Boolean? = null,
    val pause: Boolean? = null,
    val next: Boolean? = null,
    val previous: Boolean? = null,
    val seek: Boolean? = null,
    val volume: Boolean? = null,
    val repeat: Boolean? = null,
)

@Serializable
data class LifecycleStatus(
    val state: String? = null,
    val error: String? = null,
    val idleTimeoutMs: Long? = null,
    val coldStartMs: Long? = null,
)

@Serializable
data class ListenerInfo(
    val state: String? = null,
    val listenerId: String? = null,
    val generation: Long? = null,
    val held: Boolean? = null,
    val pausedByRecovery: Boolean? = null,
    val requiresExplicitPlay: Boolean? = null,
    val recoveryDeadline: String? = null,
    val graceMs: Long? = null,
    val windowMs: Long? = null,
)

@Serializable
data class IntentPayload(
    val kind: String? = null,
    val version: Long? = null,
    val source: String? = null,
    val at: String? = null,
)

@Serializable
data class AudioPayload(
    val leaseId: String? = null,
    val generation: Long? = null,
    val streamPath: String? = null,
    val latencyHintMs: Long? = null,
)

@Serializable
data class StreamInfo(
    val container: String? = null,
    val codec: String? = null,
    val bitrateKbps: Int? = null,
    val sampleRate: Int? = null,
    val channels: Int? = null,
)

@Serializable
data class StatePayload(
    val available: Boolean? = null,
    val connection: String? = null,
    val updatedAt: String? = null,
    val serverTime: String? = null,
    val playing: Boolean? = null,
    val stopped: Boolean? = null,
    val playback: String? = null,
    val track: Track? = null,
    val positionMs: Long? = null,
    val volume: Double? = null,
    val repeat: String? = null,
    val capabilities: Capabilities? = null,
    val stream: StreamInfo? = null,
    val lifecycle: LifecycleStatus? = null,
    val reconciled: Boolean? = null,
    val warning: String? = null,
    val listener: ListenerInfo? = null,
    val intent: IntentPayload? = null,
    val intentVersion: Long? = null,
    val audio: AudioPayload? = null,
    val sessionAuthenticated: Boolean? = null,
    val sessionRenewAfterSeconds: Long? = null,
    val trackKey: String? = null,
)

@Serializable
data class PositionPayload(
    val positionMs: Long? = null,
    val trackKey: String? = null,
    val playing: Boolean? = null,
    val serverTime: String? = null,
    val latencyHintMs: Long? = null,
)

@Serializable
data class ListenerEventPayload(
    val listener: ListenerInfo? = null,
    val intent: IntentPayload? = null,
    val intentVersion: Long? = null,
    val kind: String? = null,
    val at: String? = null,
)

@Serializable
data class ServerHealth(
    val status: String? = null,
    val version: String? = null,
    val uptimeSeconds: Double? = null,
    val ffmpeg: String? = null,
)

@Serializable
data class ErrorPayload(
    val error: String? = null,
    val state: StatePayload? = null,
    val lifecycle: LifecycleStatus? = null,
    val listener: ListenerInfo? = null,
    val intentVersion: Long? = null,
)

@Serializable
data class ClaimRecovery(
    val graceMs: Long? = null,
    val windowMs: Long? = null,
    val autoResume: Boolean? = null,
)

@Serializable
data class ClaimResponse(
    val leaseId: String? = null,
    val listenerId: String? = null,
    val generation: Long = 0,
    val state: String? = null,
    val streamPath: String? = null,
    val resumed: Boolean? = null,
    val resumable: Boolean? = null,
    val requiresExplicitPlay: Boolean? = null,
    val playing: Boolean? = null,
    val listener: ListenerInfo? = null,
    val recovery: ClaimRecovery? = null,
)

@Serializable
data class ClaimRequest(
    val listenerId: String,
    val takeover: Boolean,
    val gapMs: Long,
    val leaseId: String? = null,
    val generation: Long? = null,
)

@Serializable
data class ReleaseRequest(
    val leaseId: String,
    val generation: Long,
    val reason: String,
)

@Serializable
data class IntentEnvelope(val intent: IntentRequest)

@Serializable
data class IntentRequest(val version: Long, val source: String)

@Serializable
data class SeekRequest(val positionMs: Long)

@Serializable
data class VolumeRequest(val volume: Double)

@Serializable
data class RepeatRequest(val mode: String)

@Serializable
data class UriRequest(val uri: String)

@Serializable
data class QueueRemoveRequest(val uri: String, val queueUid: String? = null)

@Serializable
data class TrackLikedRequest(val uri: String, val liked: Boolean)

@Serializable
data class WebRtcOfferRequest(val type: String, val sdp: String)

@Serializable
data class PairingExchangeRequest(val grant: String, val label: String)

@Serializable
data class SessionRefreshResponse(
    val renewed: Boolean = false,
    val expiresAt: String? = null,
    val renewAfterSeconds: Long? = null,
)

@Serializable
data class PairingExchangeResponse(
    val id: String? = null,
    val role: String? = null,
    val label: String? = null,
    val expiresAt: String? = null,
)

/**
 * Agreed GET/POST /api/track/liked response. Required fields make a missing
 * field or non-contract JSON fail decoding instead of being mistaken for a
 * confirmed like state.
 */
@Serializable
data class TrackLikedResponse(val uri: String, val liked: Boolean)

@Serializable
data class LyricsLine(val startTimeMs: Long, val text: String)

/**
 * Validated normalized lyrics response from GET /api/lyrics. Unavailable
 * responses carry no lines and a bounded reason code.
 */
@Serializable
data class LyricsResponse(
    val uri: String,
    val available: Boolean,
    val synced: Boolean,
    val lines: List<LyricsLine>,
    val reason: String? = null,
)

@Serializable
data class DiscoveryTrack(
    val uri: String? = null,
    val name: String? = null,
    val artists: List<String> = emptyList(),
    val album: String? = null,
    val image: String? = null,
    val durationMs: Long? = null,
    val playable: Boolean? = null,
    val queueUid: String? = null,
)

@Serializable
data class DiscoveryArtist(
    val uri: String? = null,
    val name: String? = null,
    val image: String? = null,
)

@Serializable
data class DiscoveryAlbum(
    val uri: String? = null,
    val name: String? = null,
    val artists: List<String> = emptyList(),
    val image: String? = null,
    val year: Int? = null,
    val albumType: String? = null,
)

@Serializable
data class ArtistSectionData(
    val title: String? = null,
    val tracks: List<DiscoveryTrack> = emptyList(),
    val albums: List<DiscoveryAlbum> = emptyList(),
    val artists: List<DiscoveryArtist> = emptyList(),
    val playlists: List<DiscoveryPlaylist> = emptyList(),
) {
    val isEmpty: Boolean
        get() = tracks.isEmpty() && albums.isEmpty() && artists.isEmpty() && playlists.isEmpty()
}

@Serializable
data class ArtistDetailData(
    val source: String? = null,
    val available: Boolean? = null,
    val error: String? = null,
    val reason: String? = null,
    val uri: String? = null,
    val name: String? = null,
    val image: String? = null,
    val monthlyListeners: Long? = null,
    val topTracks: List<DiscoveryTrack> = emptyList(),
    val topTracksDegraded: Boolean? = null,
    val albums: List<DiscoveryAlbum> = emptyList(),
    val relatedArtists: List<DiscoveryArtist> = emptyList(),
    val sections: List<ArtistSectionData> = emptyList(),
)

@Serializable
data class AlbumDetailData(
    val source: String? = null,
    val available: Boolean? = null,
    val error: String? = null,
    val reason: String? = null,
    val uri: String? = null,
    val name: String? = null,
    val image: String? = null,
    val artists: List<DiscoveryArtist> = emptyList(),
    val releaseDate: String? = null,
    val year: Int? = null,
    val albumType: String? = null,
    val copyrights: List<String> = emptyList(),
    val tracks: List<DiscoveryTrack> = emptyList(),
    val offset: Int? = null,
    val limit: Int? = null,
    val total: Int? = null,
    val hasMore: Boolean? = null,
)

@Serializable
data class DiscoveryPlaylist(
    val uri: String? = null,
    val name: String? = null,
    val owner: String? = null,
    val tracks: Int? = null,
    val image: String? = null,
)

@Serializable
data class SearchResults(
    val query: String? = null,
    val tracks: List<DiscoveryTrack> = emptyList(),
    val artists: List<DiscoveryArtist> = emptyList(),
    val albums: List<DiscoveryAlbum> = emptyList(),
    val playlists: List<DiscoveryPlaylist> = emptyList(),
)

@Serializable
data class HomeData(
    val available: Boolean? = null,
    val error: String? = null,
    val recent: List<DiscoveryTrack> = emptyList(),
    val liked: List<DiscoveryTrack> = emptyList(),
    val playlists: List<DiscoveryPlaylist> = emptyList(),
)

@Serializable
data class HistoryData(
    val available: Boolean? = null,
    val error: String? = null,
    val source: String? = null,
    val items: List<DiscoveryTrack> = emptyList(),
    val offset: Int? = null,
    val limit: Int? = null,
    val total: Int? = null,
    val hasMore: Boolean? = null,
)

@Serializable
data class RecommendationItem(
    val kind: String? = null,
    val uri: String? = null,
    val name: String? = null,
    val artists: List<String> = emptyList(),
    val album: String? = null,
    val owner: String? = null,
    val tracks: Int? = null,
    val durationMs: Long? = null,
    val image: String? = null,
)

@Serializable
data class RecommendationSection(
    val title: String? = null,
    val items: List<RecommendationItem> = emptyList(),
)

@Serializable
data class RecommendationsData(
    val available: Boolean? = null,
    val error: String? = null,
    val sections: List<RecommendationSection> = emptyList(),
)

@Serializable
data class LibraryData(
    val available: Boolean? = null,
    val error: String? = null,
    val liked: List<DiscoveryTrack> = emptyList(),
    val playlists: List<DiscoveryPlaylist> = emptyList(),
)

@Serializable
data class QueueData(
    val available: Boolean? = null,
    val error: String? = null,
    val current: DiscoveryTrack? = null,
    val nextUp: List<DiscoveryTrack> = emptyList(),
    val queue: List<DiscoveryTrack> = emptyList(),
)

@Serializable
data class PlaylistTracksResponse(
    val uri: String? = null,
    val items: List<DiscoveryTrack> = emptyList(),
    val offset: Int? = null,
    val limit: Int? = null,
    val total: Int? = null,
    val hasMore: Boolean? = null,
)

@Serializable
data class StoredLease(
    val leaseId: String,
    val generation: Long,
    val streamPath: String = "",
    val state: String = "active",
)

/** Resolve the same client-visible playback label the React control app uses. */
fun resolvePlayback(data: StatePayload): String {
    data.playback?.takeIf { it.isNotBlank() }?.let { return it }
    val lifecycleState = data.lifecycle?.state ?: "unavailable"
    when (lifecycleState) {
        "starting" -> return "starting"
        "stopping" -> return "stopping"
        "failed" -> return "failed"
        "stopped" -> return "stopped"
    }
    if (data.available != true) return "unavailable"
    if (data.playing == true) return "playing"
    val caps = data.capabilities ?: Capabilities()
    val stopped = data.stopped ?: true
    if (caps.play != true && caps.pause != true && stopped && data.sessionAuthenticated != true) {
        return "login_required"
    }
    val track = data.track
    val noTrack = track?.trackId.isNullOrBlank() && track?.title.isNullOrBlank()
    return if (noTrack) "ready" else "idle"
}

/** Split the single MPRIS/current-track artist string into clickable names. */
fun artistNamesOf(raw: String?): List<String> =
    raw.orEmpty()
        .split(',')
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .distinctBy { it.lowercase() }

fun trackKeyOf(track: Track?, data: StatePayload? = null): String {
    data?.trackKey?.takeIf { it.isNotBlank() }?.let { return it }
    val item = track ?: data?.track
    if (!item?.uri.isNullOrBlank()) return item?.uri.orEmpty()
    if (!item?.trackId.isNullOrBlank()) return item?.trackId.orEmpty()
    return "${item?.title.orEmpty()}\u0000${item?.artist.orEmpty()}"
}

fun durationOf(data: StatePayload?): Long {
    val value = data?.track?.durationMs ?: 0L
    return if (value > 0) value else 0L
}

fun trackHasMetadata(track: Track?): Boolean =
    !track?.title.isNullOrBlank() || !track?.trackId.isNullOrBlank()

/** Whether the current playback label can display track metadata. */
fun playbackShowsTrack(playback: String, track: Track?): Boolean = when (playback) {
    "idle", "playing", "paused" -> true
    "ready" -> trackHasMetadata(track)
    else -> false
}

fun lifecycleLabel(playback: String): String = when (playback) {
    "stopped" -> "Spotify stopped"
    "starting" -> "Spotify starting\u2026"
    "stopping" -> "Spotify stopping\u2026"
    "failed" -> "Spotify failed"
    "unavailable" -> "Spotify lifecycle unavailable"
    "login_required" -> "Login required"
    "ready" -> "Spotify ready"
    "idle" -> "Nothing playing"
    "playing" -> "Playback active"
    "paused" -> "Paused"
    else -> playback
}

fun connectionForPlayback(data: StatePayload?, playback: String): Pair<String, String> {
    if (playback == "login_required") return "stale" to "Player reachable \u2014 login required"
    if (playback == "stopped") return "disconnected" to "Spotify stopped"
    if (playback == "starting") return "starting" to "Spotify starting\u2026"
    if (playback == "stopping") return "stopping" to "Spotify stopping\u2026"
    if (playback == "failed") return "disconnected" to "Spotify failed"
    if (data?.available != true) return "disconnected" to "Spotify unavailable"
    if (data.connection == "connected") return "connected" to "Connected to Spotify"
    if (data.connection == "stale") return "stale" to "Reconnecting\u2026"
    return "disconnected" to "Disconnected"
}

fun discoveryErrorText(error: Throwable?, label: String): String {
    if (error == null) return "$label failed."
    if (error is ApiException) {
        if (error.status == 429) {
            val seconds = (error.retryAfterSeconds ?: 1L).coerceAtLeast(1L)
            return "Too many requests. Try again in ${seconds}s."
        }
        if (error.status == 503) return "Discovery is unavailable. Basic playback still works."
        if (error.status == 504) return "Discovery timed out. Try again."
        if (error.status == 409) return "Spotify did not accept that item."
        return "$label failed: ${error.message ?: "unknown error"}"
    }
    return "$label failed: ${error.message ?: "unknown error"}"
}

fun trackDisplay(playback: String, track: Track?): Triple<String, String, String> {
    val item = track ?: Track()
    fun currentTrack(): Triple<String, String, String> = Triple(
        item.title?.takeIf { it.isNotBlank() } ?: "Nothing playing",
        item.artist?.takeIf { it.isNotBlank() } ?: "Unknown artist",
        item.album?.takeIf { it.isNotBlank() && it != item.title } ?: "",
    )
    return when (playback) {
        "login_required" -> Triple("Login required", "Sign in with Spotify to continue", "")
        "stopped" -> Triple("Spotify stopped", "Press Start Spotify to launch it", "")
        "starting" -> Triple("Spotify starting\u2026", "Waiting for Spotify to become ready", "")
        "stopping" -> Triple("Spotify stopping\u2026", "Playback will end when it has stopped", "")
        "failed" -> Triple("Spotify failed", "Check the lifecycle error and container logs", "")
        "unavailable" -> Triple("Spotify unavailable", "Start Spotify to control playback", "")
        "ready" -> if (trackHasMetadata(item)) {
            currentTrack()
        } else {
            Triple("Nothing playing", "Choose something to play in Spotify", "")
        }
        else -> currentTrack()
    }
}

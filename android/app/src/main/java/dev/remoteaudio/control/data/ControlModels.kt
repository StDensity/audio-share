package dev.remoteaudio.control.data

enum class AuthState { Login, Main }

enum class SessionRole {
    Primary,
    Paired;

    fun storageValue(): String = if (this == Paired) "paired" else "primary"

    companion object {
        fun fromStored(raw: String?): SessionRole = if (raw == "paired") Paired else Primary
    }
}

enum class MainTab { Home, Search, Library, Queue }

enum class LibraryTab { Liked, Playlists, History }

enum class AudioTone { Idle, Live, Error }

enum class SpotifyStartupPhase { Idle, Starting, Failed, Stalled }

/**
 * Launch/foreground Spotify process check. Starting is shown while the
 * self-hosted process is launched or reconnected; Failed/Stalled expose an
 * explicit Reload action without ever starting or changing playback.
 */
data class SpotifyStartupState(
    val phase: SpotifyStartupPhase = SpotifyStartupPhase.Idle,
    val message: String = "",
) {
    val active: Boolean get() = phase == SpotifyStartupPhase.Starting
    val canRetry: Boolean get() = phase == SpotifyStartupPhase.Failed || phase == SpotifyStartupPhase.Stalled
    val visible: Boolean get() = phase != SpotifyStartupPhase.Idle
}

enum class NoticeAction { None, TakeOver }

data class Banner(val text: String, val isError: Boolean)

data class TakeoverPrompt(val title: String, val text: String)

data class ListenerNotice(
    val text: String,
    val actionLabel: String = "",
    val action: NoticeAction = NoticeAction.None,
    val tone: String = "info",
)

data class DiscoveryStatus(val text: String, val isError: Boolean = false)

data class PlaylistState(
    val item: DiscoveryPlaylist,
    val items: List<DiscoveryTrack> = emptyList(),
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val hasMore: Boolean = false,
    val nextOffset: Int = 0,
    val total: Int = 0,
    val error: String? = null,
    val loaded: Boolean = false,
)

sealed interface DetailPageState {
    val key: String
    val uri: String
    val name: String
    val image: String?
    val kind: String
    val reason: String?
}

data class ArtistDetailPage(
    override val key: String,
    override val uri: String,
    override val name: String = "Artist",
    override val image: String? = null,
    val loading: Boolean = false,
    val data: ArtistDetailData? = null,
    val error: String? = null,
    val unavailable: Boolean = false,
    override val reason: String? = null,
) : DetailPageState {
    override val kind: String get() = "artist"
}

data class AlbumDetailPage(
    override val key: String,
    override val uri: String,
    override val name: String = "Album",
    override val image: String? = null,
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val data: AlbumDetailData? = null,
    val items: List<DiscoveryTrack> = emptyList(),
    val hasMore: Boolean = false,
    val nextOffset: Int = 0,
    val total: Int = 0,
    val error: String? = null,
    val unavailable: Boolean = false,
    override val reason: String? = null,
) : DetailPageState {
    override val kind: String get() = "album"
}

const val PAGE_SIZE = 50
const val HISTORY_PAGE_SIZE = 20
const val HISTORY_MAX_LIMIT = 500
const val LOGIN_REQUIRED_HINT =
    "Spotify is not signed in. Sign in with Spotify to continue."
const val DEFAULT_SEARCH_EMPTY = "Search for a song, artist, album or playlist."

enum class LyricsStatus { Idle, Loading, Ready, Unavailable, Failed }

/**
 * Lyrics for the currently displayed track. [uri] and [trackKey] identify the
 * track the state belongs to so late results can be discarded after switching.
 */
data class LyricsState(
    val uri: String = "",
    val trackKey: String = "",
    val status: LyricsStatus = LyricsStatus.Idle,
    val synced: Boolean = false,
    val lines: List<LyricsLine> = emptyList(),
    val reason: String = "",
)

data class AppUiState(
    val auth: AuthState = AuthState.Login,
    val serverUrl: String = "",
    val loginBusy: Boolean = false,
    val loginError: String? = null,
    val sessionRole: SessionRole = SessionRole.Primary,
    val pairingOpen: Boolean = false,
    val pairingBusy: Boolean = false,
    val pairingError: String? = null,
    val pairingCandidate: PairingCandidate? = null,

    val state: StatePayload? = null,
    val playback: String = "unavailable",
    val displayedTrack: Track? = null,
    val trackKey: String = "",
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val volumePercent: Int = 100,
    val volumePreview: Int? = null,
    val repeatMode: String = "none",
    val sleepTimerMode: String = "off",
    val sleepTimerEndsAt: Long? = null,
    val like: TrackLikeState = TrackLikeState(),
    val lyricsOpen: Boolean = false,
    val lyrics: LyricsState = LyricsState(),
    val connectionKind: String = "disconnected",
    val connectionText: String = "Disconnected",
    val listenerState: String = "none",
    val lease: StoredLease? = null,
    val superseded: Boolean = false,
    val transportPreference: PlaybackTransportPreference = PlaybackTransportPreference.Auto,
    val activeTransport: PlaybackTransport = PlaybackTransport.None,
    val transportFallback: Boolean = false,
    val transportFallbackReason: String = "",
    val autoRecoveryVerifying: Boolean = false,
    val webRtcTrouble: Boolean = false,
    val webRtcTroubleReason: String = "",
    val webRtcStats: WebRtcStatsUi? = null,
    val webRtcStatsPaused: Boolean = false,

    val busy: Boolean = false,
    val lifecycleBusy: Boolean = false,
    val spotifyStartup: SpotifyStartupState = SpotifyStartupState(),
    val banner: Banner? = null,
    val takeover: TakeoverPrompt? = null,
    val listenerNotice: ListenerNotice? = null,
    val audioState: String = "Idle",
    val audioTone: AudioTone = AudioTone.Idle,
    val loginRequired: Boolean = false,

    val sseConnected: Boolean = false,
    val liveUpdatesReconnecting: Boolean = false,

    val activeTab: MainTab = MainTab.Home,
    val playerOpen: Boolean = false,
    val searchFocusNonce: Int = 0,

    val settingsOpen: Boolean = false,
    val desktopOpen: Boolean = false,
    val health: ServerHealth? = null,
    val healthBusy: Boolean = false,
    val healthError: String? = null,
    val healthCheckedAt: Long? = null,
    val update: UpdateCheckState = UpdateCheckState(),

    val home: HomeData? = null,
    val homeStatus: DiscoveryStatus? = null,
    val homeBusy: Boolean = false,
    val history: HistoryData? = null,
    val historyStatus: DiscoveryStatus? = null,
    val historyBusy: Boolean = false,
    val historyLoadingMore: Boolean = false,
    val recommendations: List<RecommendationSection> = emptyList(),
    val searchQuery: String = "",
    val searchResults: SearchResults? = null,
    val searchStatus: DiscoveryStatus? = null,
    val searchBusy: Boolean = false,
    val searchCooldownSeconds: Int = 0,
    val recentSearches: List<String> = emptyList(),
    val library: LibraryData? = null,
    val libraryStatus: DiscoveryStatus? = null,
    val libraryBusy: Boolean = false,
    val libraryTab: LibraryTab = LibraryTab.Playlists,
    val libraryFilter: String = "",
    val queue: QueueData? = null,
    val queueStatus: DiscoveryStatus? = null,
    val queueBusy: Boolean = false,
    val queueClearing: Boolean = false,
    val playlist: PlaylistState? = null,
    val detailStack: List<DetailPageState> = emptyList(),
) {
    val activeDetail: DetailPageState? get() = detailStack.lastOrNull()
    val detailOpen: Boolean get() = detailStack.isNotEmpty()
    val isPlaying: Boolean get() = playback == "playing"
    val appUpdateAvailable: Boolean get() = update.state == "update_available"
    val serverUpdateAvailable: Boolean get() = update.serverState == "update_available"
    val updateAvailable: Boolean get() = appUpdateAvailable || serverUpdateAvailable
    val effectiveVolumePercent: Int get() = volumePreview ?: volumePercent
    /** True when the saved preference may use WebRTC (Auto or explicit WebRTC). */
    val webrtcPreferred: Boolean get() = transportPreference.usesWebRtc()
    val activeTransportLabel: String get() = transportLabel(activeTransport, transportFallback)
    val capabilities: Capabilities get() = state?.capabilities ?: Capabilities()
    val lifecycleState: String get() = state?.lifecycle?.state ?: "unavailable"
    val canStartLifecycle: Boolean
        get() = playback == "stopped" || playback == "starting" || playback == "stopping" || playback == "failed"
    val canStopLifecycle: Boolean
        get() = sessionRole == SessionRole.Primary &&
            (lifecycleState == "ready" || lifecycleState == "starting" || lifecycleState == "idle" || lifecycleState == "playing")
    val managedNotReady: Boolean
        get() = lifecycleState != "unavailable" && lifecycleState != "ready"

    /** Mirrors the web client's lifecycle protection for Manage Extensions. */
    val desktopBlocked: Boolean
        get() = sessionRole != SessionRole.Primary ||
            lifecycleState == "stopped" ||
            lifecycleState == "starting" ||
            lifecycleState == "stopping" ||
            lifecycleState == "failed"

    val transportDisabled: Boolean
        get() = busy || transportUnavailable

    val transportUnavailable: Boolean
        get() {
            val s = state ?: return true
            if (s.available != true || s.connection != "connected") return true
            if (managedNotReady || loginRequired) return true
            return false
        }

    val playDisabled: Boolean
        get() {
            val s = state ?: return true
            if (playDisabledBase()) return true
            val caps = capabilities
            return if (isPlaying) caps.pause != true else caps.play != true
        }

    fun playDisabledBase(): Boolean {
        if (busy) return true
        val s = state ?: return true
        if (s.available != true || s.connection != "connected") return true
        return managedNotReady || loginRequired
    }

    val miniPlayDisabled: Boolean
        get() {
            val s = state ?: return true
            if (busy || lifecycleBusy) return true
            if (lifecycleState == "starting" || lifecycleState == "stopping") return true
            if (canStartLifecycle) return false
            val caps = capabilities
            if (transportDisabled) return true
            return if (isPlaying) caps.pause != true else caps.play != true
        }
}

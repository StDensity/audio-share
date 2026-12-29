package dev.remoteaudio.control.data

import dev.remoteaudio.control.BuildConfig
import dev.remoteaudio.control.util.DesktopBridgeSeed
import dev.remoteaudio.control.util.DesktopWebPolicy
import dev.remoteaudio.control.util.NormalizedBaseUrl
import dev.remoteaudio.control.util.adjustedPositionMs
import dev.remoteaudio.control.util.clamp
import dev.remoteaudio.control.util.detailUnavailableCanRetry
import dev.remoteaudio.control.util.detailUnavailableMessage
import dev.remoteaudio.control.util.normalizeBaseUrl
import dev.remoteaudio.control.util.parseServerTimeMs
import dev.remoteaudio.control.util.streamUrl
import dev.remoteaudio.control.util.interpolatedPositionMs
import dev.remoteaudio.control.util.nextRepeatMode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import java.io.IOException
import java.security.SecureRandom
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Single owner of authentication, listener-lease and playback-intent state.
 * It mirrors the listener-lease browser contract while keeping Media3 behind the
 * primitive [PlaybackEngine] interface so background service and UI share the
 * same ownership state.
 */
class ControlController(
    private val store: KeyValueStore,
    private val plainStore: KeyValueStore = store,
    private val scope: CoroutineScope,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clock: () -> Long = System::currentTimeMillis,
    private val elapsed: () -> Long = { System.nanoTime() / 1_000_000L },
    private val autoSync: Boolean = true,
    private val normalizeUrl: (String) -> Result<NormalizedBaseUrl> = ::normalizeBaseUrl,
    private val updateChecker: UpdateChecker = UpdateChecker(plainStore, BuildConfig.VERSION_NAME),
) {
    private var transportPreference: PlaybackTransportPreference = parsePlaybackTransportPreference(
        stored = plainStore.getString(KEY_PLAYBACK_TRANSPORT),
        legacyPreferWebRtc = plainStore.getString(KEY_PREFER_WEBRTC),
    )
    private var sessionRole: SessionRole = SessionRole.fromStored(store.getString(KEY_SESSION_ROLE))
    private val webRtcBudget = WebRtcFallbackBudget()
    private val webRtcQualityMonitor = WebRtcQualityMonitor()
    private var updateJob: Job? = null
    private var autoFallbackActive = false
    private var autoFallbackReasonText = ""
    private var autoRetryNotBeforeElapsed = 0L
    private var autoFallbackCount = 0
    private var verifiedNetworkChange = false
    private var autoRecoveryVerifying = false
    private var webRtcTrouble = false
    private var webRtcTroubleReason = ""
    private var webRtcRecoveryVerifyJob: Job? = null
    private val _ui = MutableStateFlow(
        AppUiState(
            transportPreference = transportPreference,
            sessionRole = sessionRole,
            update = updateChecker.initialState(),
        ),
    )
    val ui: StateFlow<AppUiState> = _ui.asStateFlow()

    private val listenerId: String = loadOrCreateListenerId()
    private var cookieJar: PersistentCookieJar? = null
    private var api: ApiClient? = null
    private var baseUrl: String? = null

    private var lease: StoredLease? = loadStoredLease()
    private var listenerState: String = lease?.state ?: "none"
    private var superseded: Boolean = false
    private var supersedeGraceUntil: Long = 0L
    private var lastListenerOwnerId: String = ""
    private var intentVersion: Long = store.getString(KEY_INTENT_VERSION)?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
    private var serverIntentVersion: Long = 0L
    private var pendingPauseVersion: Long? = null
    private var pendingTakeoverSendPlay: Boolean = false
    private var pendingSystemPause: Boolean = false
    private var pendingSystemPauseNeedsServer: Boolean = false
    private var pendingSystemPauseHadServerPlayback: Boolean = false
    private var pendingSleepPause: Boolean = false
    private var pendingSleepPauseHadServerPlayback: Boolean = false
    private var pendingSleepPauseBanner: String? = null

    private var lastServerState: StatePayload? = null
    private var playbackLabel: String = "unavailable"
    private var displayedTrack: Track? = null
    private var displayedTrackKey: String = ""
    private var currentTrackKey: String = ""
    private var likeJob: Job? = null
    private var likeRequestSeq: Long = 0L
    private var likeLoadTrackKey: String? = null
    private var lyricsJob: Job? = null
    private var lyricsRequestSeq: Long = 0L
    private var sleepTimerJob: Job? = null
    private var sleepTimerTrackKey: String = ""
    private var sleepTimerPlaying: Boolean = false
    private var sleepTimerRemainingMs: Long? = null
    private var sleepTimerSeekTarget: Long? = null
    private var queueClearJob: Job? = null
    private var homeCacheStale: Boolean = false
    private var historyCacheStale: Boolean = false
    private var libraryCacheStale: Boolean = false
    private var queueCacheStale: Boolean = false
    private var anchorPositionMs: Long = 0L
    private var anchorAtElapsed: Long = 0L
    private var anchorServerTimeMs: Long = 0L
    private var latencyHintMs: Long = 0L
    private var frozenPositionMs: Long? = null
    private var lastWarning: String = ""

    private var volumePreview: Int? = null
    private var volumeTarget: Int? = null
    private var volumeJob: Job? = null
    private var lastVolumePercent: Int = 100

    private var busy: Boolean = false
    private var lifecycleBusy: Boolean = false
    private var loggingOut: Boolean = false
    private var startupJob: Job? = null
    private var startupSequence: Int = 0
    @Volatile
    private var sessionEpoch: Long = 0L
    private var sseInitialStatePending: Boolean = false
    private var sessionRenewAfterAt: Long? = null
    private var sessionRenewalJob: Job? = null
    private var sessionRenewalInFlight: Boolean = false
    private var sessionRenewalGeneration: Long = 0L
    private var artistLookupJob: Job? = null
    private val resolvedArtists = mutableMapOf<String, DiscoveryArtist>()

    private var sseConnection: SseConnection? = null
    private var sseConnected: Boolean = false
    private var sseReconnectJob: Job? = null
    private var lastSseEventElapsed: Long = 0L
    private var syncJob: Job? = null
    private var refreshInFlight: Boolean = false
    private var refreshJob: Job? = null
    private var pendingPauseJob: Job? = null
    private var bannerJob: Job? = null

    private var homeJob: Job? = null
    private var historyJob: Job? = null
    private var recommendationsJob: Job? = null
    private var searchJob: Job? = null
    private var libraryJob: Job? = null
    private var queueJob: Job? = null
    private var playlistJob: Job? = null
    private val detailJobs = mutableMapOf<String, Job>()
    private var detailSeqCounter: Int = 0
    private var playUriJob: Job? = null
    private var searchSeq: Int = 0
    private var searchCooldownUntil: Long = 0L
    private var libraryBusy: Boolean = false
    private var homeBusy: Boolean = false
    @Volatile
    private var homeRequestSeq: Long = 0L
    private var historyBusy: Boolean = false
    private var historySeq: Int = 0
    private var recommendationsBusy: Boolean = false
    private var recommendationsLoaded: Boolean = false
    private var queueBusy: Boolean = false

    private val claimMutex = Mutex()
    private var claimSequence: Int = 0

    private var engine: PlaybackEngine? = null
    private var pendingStreamStart: PendingStreamStart? = null
    private var audioWanted: Boolean = false
    private var audioLive: Boolean = false
    private var audioStarting: Boolean = false
    private var audioInterrupted: Boolean = false
    private var needsExplicitPlay: Boolean = false
    private var recoveryEpisodeStart: Long = 0L
    private var recoveryAttempts: Int = 0
    private var recoveryWindowMs: Long = 30000L
    private var recoveryWindowKnown: Boolean = false
    private var recoveryJob: Job? = null
    private var streamStartJob: Job? = null
    private var engineTrackKey: String = ""
    private var networkAvailable: Boolean = true

    private var webRtcStartJob: Job? = null
    private var webRtcAttemptSeq: Long = 0L
    private var webRtcConnectDeferred: CompletableDeferred<Unit>? = null
    private var webRtcSessionPaused: Boolean = false
    private var webRtcLeaseId: String = ""
    private var webRtcLeaseGeneration: Long = 0L
    private val activeTransport: PlaybackTransport get() = _ui.value.activeTransport

    private enum class WebRtcStartOutcome { Live, Failed, Disabled, Conflict, Unauthorized }

    private data class PendingStreamStart(
        val url: String,
        val title: String,
        val artist: String,
        val album: String,
        val artworkUrl: String,
    )

    private data class TrackPlaybackInfo(
        val title: String,
        val artist: String,
        val album: String,
        val artworkUrl: String,
        val durationMs: Long,
    )

    init {
        removeObsoleteLocalFavorites(store)
        api?.leaseHeader = lease?.let { LeaseHeader(it.leaseId, it.generation) }
        if (lease != null) listenerState = lease?.state ?: "active"
        val saved = store.getString(KEY_SERVER_URL)
        if (!saved.isNullOrBlank()) {
            val normalized = normalizeUrl(saved).getOrNull()
            if (normalized != null) {
                configureApi(normalized.baseUrl)
                _ui.value = _ui.value.copy(serverUrl = normalized.baseUrl)
                if (cookieJar?.hasSessionCookie() == true) {
                    _ui.value = _ui.value.copy(
                        auth = AuthState.Main,
                        sessionRole = sessionRole,
                        listenerState = listenerState,
                        lease = lease,
                    )
                    loadPersistedQuickState()
                    if (autoSync) beginSessionSync()
                } else {
                    // A stored server URL without a session cookie has no
                    // authenticated role; legacy sessions default to primary.
                    sessionRole = SessionRole.Primary
                    store.remove(KEY_SESSION_ROLE)
                    _ui.value = _ui.value.copy(sessionRole = SessionRole.Primary)
                }
            }
        }
        if (autoSync) maybeAutoCheckUpdates()
    }

    /**
     * Called from real user interaction (Activity.onUserInteraction, widget
     * actions, and explicit user commands). Never called by polling, SSE,
     * stream heartbeats or background recovery. The server remains authoritative
     * about the once-per-day (or shorter TTL) renewal window.
     */
    fun noteUserActivity() {
        if (_ui.value.auth != AuthState.Main) return
        val dueAt = sessionRenewAfterAt ?: return
        if (clock() < dueAt) return
        if (sessionRenewalInFlight) return
        val client = api ?: return
        val generation = ++sessionRenewalGeneration
        sessionRenewalInFlight = true
        val job = scope.launch {
            try {
                val data = withContext(ioDispatcher) { client.refreshSession() }
                data.renewAfterSeconds?.let { seconds ->
                    sessionRenewAfterAt = clock() + max(0L, seconds) * 1000L
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 404 || e.status == 405) {
                    // Older servers without sliding renewal keep fixed sessions.
                    sessionRenewAfterAt = null
                }
                // 401 is handled by ApiClient's onUnauthorized; transient
                // failures remain due and retry only on the next user action.
            } catch (_: Exception) {
                // Keep the schedule due; never retry from a passive loop.
            } finally {
                if (sessionRenewalGeneration == generation) {
                    sessionRenewalInFlight = false
                    sessionRenewalJob = null
                }
            }
        }
        sessionRenewalJob = job
        if (job.isCompleted && sessionRenewalGeneration == generation) {
            sessionRenewalInFlight = false
            sessionRenewalJob = null
        }
    }

    private fun loadPersistedQuickState() {
        val recent = parseRecentSearches(plainStore.getString(KEY_RECENT_SEARCHES))
        val home = plainStore.getString(KEY_CACHE_HOME)?.let { raw ->
            runCatching { AppJson.decodeFromString(HomeData.serializer(), raw) }.getOrNull()
        }?.takeIf { it.available == true }
        val history = plainStore.getString(KEY_CACHE_HISTORY)?.let { raw ->
            runCatching { AppJson.decodeFromString(HistoryData.serializer(), raw) }.getOrNull()
        }?.takeIf { it.available == true }
        val library = plainStore.getString(KEY_CACHE_LIBRARY)?.let { raw ->
            runCatching { AppJson.decodeFromString(LibraryData.serializer(), raw) }.getOrNull()
        }?.takeIf { it.available == true }
        val queue = plainStore.getString(KEY_CACHE_QUEUE)?.let { raw ->
            runCatching { AppJson.decodeFromString(QueueData.serializer(), raw) }.getOrNull()
        }?.takeIf { it.available == true }
        homeCacheStale = home != null
        historyCacheStale = history != null
        libraryCacheStale = library != null
        queueCacheStale = queue != null
        _ui.update {
            it.copy(
                home = home ?: it.home,
                history = history ?: it.history,
                library = library ?: it.library,
                queue = queue ?: it.queue,
                recentSearches = recent,
            )
        }
    }

    private fun loadOrCreateListenerId(): String {
        val existing = store.getString(KEY_LISTENER_ID).orEmpty()
        if (LISTENER_ID_REGEX.matches(existing)) return existing
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        val id = bytes.joinToString("") { "%02x".format(it) }
        store.putString(KEY_LISTENER_ID, id)
        return id
    }

    private fun loadStoredLease(): StoredLease? {
        val raw = store.getString(KEY_LISTENER_LEASE) ?: return null
        val parsed = runCatching { AppJson.decodeFromString<StoredLease>(raw) }.getOrNull()
        if (parsed == null || parsed.leaseId.isBlank() || parsed.generation <= 0) {
            store.remove(KEY_LISTENER_LEASE)
            return null
        }
        return parsed
    }

    private fun persistLease() {
        val current = lease
        if (current == null) {
            store.remove(KEY_LISTENER_LEASE)
        } else {
            store.putString(KEY_LISTENER_LEASE, AppJson.encodeToString(StoredLease.serializer(), current))
        }
    }

    private fun setLease(newLease: StoredLease) {
        lease = newLease
        api?.leaseHeader = LeaseHeader(newLease.leaseId, newLease.generation)
        persistLease()
    }

    private fun clearLease() {
        lease = null
        api?.leaseHeader = null
        persistLease()
        _ui.update { it.copy(lease = null) }
    }

    private fun configureApi(normalizedBaseUrl: String) {
        baseUrl = normalizedBaseUrl
        val jar = PersistentCookieJar(store)
        cookieJar = jar
        api = ApiClient(
            baseUrl = normalizedBaseUrl,
            cookieJar = jar,
            onUnauthorized = { scope.launch { handleUnauthorized() } },
        ).also { client ->
            client.leaseHeader = lease?.let { LeaseHeader(it.leaseId, it.generation) }
        }
    }

    private fun apiOrThrow(): ApiClient = api ?: throw IOException("server is not configured")

    // ---- authentication/session persistence --------------------------------

    fun login(rawUrl: String, rawToken: String) {
        if (_ui.value.loginBusy) return
        val normalized = normalizeUrl(rawUrl).getOrElse { error ->
            _ui.update { it.copy(loginError = error.message ?: "Invalid server URL.") }
            return
        }
        val token = rawToken.trim()
        if (token.isEmpty()) {
            _ui.update { it.copy(loginError = "Enter the control token.") }
            return
        }
        scope.launch {
            _ui.update {
                it.copy(
                    loginBusy = true,
                    loginError = null,
                    serverUrl = normalized.baseUrl,
                    settingsOpen = false,
                    desktopOpen = false,
                    health = null,
                    healthBusy = false,
                    healthError = null,
                    healthCheckedAt = null,
                    update = withServerContext(it.update, null, false),
                )
            }
            try {
                stopSessionTransport()
                stopLocalAudioOnly()
                cancelJobsForSessionEnd()
                configureApi(normalized.baseUrl)
                try {
                    withContext(ioDispatcher) { apiOrThrow().login(token) }
                } catch (e: ApiException) {
                    throw e
                } catch (e: IOException) {
                    throw Exception("Could not connect to the server. Check the URL and network.", e)
                }
                store.putString(KEY_SERVER_URL, normalized.baseUrl)
                store.putString(KEY_SESSION_ROLE, SessionRole.Primary.storageValue())
                sessionRole = SessionRole.Primary
                clearLease()
                resetSessionFields()
                _ui.update {
                    it.copy(
                        auth = AuthState.Main,
                        serverUrl = normalized.baseUrl,
                        sessionRole = sessionRole,
                        loginBusy = false,
                        loginError = null,
                        pairingOpen = false,
                        pairingBusy = false,
                        pairingCandidate = null,
                        pairingError = null,
                        listenerState = listenerState,
                        lease = lease,
                    )
                }
                if (autoSync) {
                    beginSessionSync()
                    refreshServerHealth()
                    maybeAutoCheckUpdates()
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                cookieJar?.clear()
                store.remove(KEY_SERVER_URL)
                val message = when (e) {
                    is ApiException -> e.message ?: "Sign-in failed."
                    else -> e.message ?: "Sign-in failed."
                }
                _ui.update { it.copy(loginBusy = false, loginError = message) }
            }
        }
    }

    fun signOut() {
        if (loggingOut) return
        loggingOut = true
        _ui.update { it.copy(desktopOpen = false) }
        scope.launch {
            try {
                val leaseToRelease = lease
                stopSessionTransport()
                cancelJobsForSessionEnd()
                stopLocalAudioOnly()
                audioWanted = false
                pendingPauseVersion = null
                clearPendingPauseStore()
                withContext(ioDispatcher) {
                    val client = api
                    val jar = cookieJar
                    if (client != null) {
                        if (jar?.hasCookie(PersistentCookieJar.DESKTOP_COOKIE) == true) {
                            // End the temporary desktop before revoking the
                            // control session so its agent session is closed
                            // even if the logout request later fails.
                            runCatching { client.stopDesktop() }
                        }
                        if (leaseToRelease != null) {
                            runCatching {
                                client.releaseListener(
                                    ReleaseRequest(leaseToRelease.leaseId, leaseToRelease.generation, "pagehide"),
                                )
                            }
                        }
                        runCatching { client.logout() }
                    }
                }
                cookieJar?.clear()
                clearLease()
                store.remove(KEY_SERVER_URL)
                store.remove(KEY_SESSION_ROLE)
                sessionRole = SessionRole.Primary
                resetSessionFields()
                _ui.update {
                    it.copy(
                        auth = AuthState.Login,
                        serverUrl = baseUrl ?: it.serverUrl,
                        sessionRole = SessionRole.Primary,
                        loginBusy = false,
                        loginError = null,
                        pairingOpen = false,
                        pairingBusy = false,
                        pairingCandidate = null,
                        pairingError = null,
                        listenerState = "none",
                    )
                }
            } finally {
                loggingOut = false
            }
        }
    }

    private fun clearPendingPauseStore() {
        // Pending pause is intentionally in memory only; a fresh process must
        // inspect authoritative state before issuing a new intent version.
    }

    // ---- QR pairing (accessible manual fallback shares confirmation) -------

    fun openPairing() {
        if (_ui.value.auth != AuthState.Login) return
        _ui.update {
            it.copy(
                pairingOpen = true,
                pairingBusy = false,
                pairingCandidate = null,
                pairingError = null,
            )
        }
    }

    fun closePairing() {
        if (_ui.value.pairingBusy) return
        _ui.update {
            it.copy(
                pairingOpen = false,
                pairingBusy = false,
                pairingCandidate = null,
                pairingError = null,
            )
        }
    }

    fun backFromPairing() {
        if (_ui.value.pairingBusy) return
        if (_ui.value.pairingCandidate != null) {
            _ui.update { it.copy(pairingCandidate = null, pairingError = null) }
        } else {
            closePairing()
        }
    }

    fun onPairingQrScanned(raw: String) {
        if (_ui.value.pairingBusy) return
        when (val result = parsePairingQr(raw, normalizeUrl)) {
            is PairingParseResult.Success -> _ui.update {
                it.copy(pairingCandidate = result.candidate, pairingError = null)
            }
            is PairingParseResult.Failure -> _ui.update {
                it.copy(pairingCandidate = null, pairingError = result.message)
            }
        }
    }

    fun onManualPairing(serverUrl: String, pairingCode: String) {
        if (_ui.value.pairingBusy) return
        when (val result = parseManualPairing(serverUrl, pairingCode, normalizeUrl)) {
            is PairingParseResult.Success -> _ui.update {
                it.copy(pairingCandidate = result.candidate, pairingError = null)
            }
            is PairingParseResult.Failure -> _ui.update {
                it.copy(pairingCandidate = null, pairingError = result.message)
            }
        }
    }

    fun clearPairingError() {
        if (_ui.value.pairingError == null) return
        _ui.update { it.copy(pairingError = null) }
    }

    fun confirmPairing() {
        val candidate = _ui.value.pairingCandidate ?: return
        if (_ui.value.pairingBusy) return
        scope.launch {
            _ui.update { it.copy(pairingBusy = true, pairingError = null) }
            try {
                stopSessionTransport()
                stopLocalAudioOnly()
                cancelJobsForSessionEnd()
                configureApi(candidate.server.baseUrl)
                try {
                    withContext(ioDispatcher) { apiOrThrow().exchangePairing(candidate.grant, "Android device") }
                } catch (e: ApiException) {
                    throw e
                } catch (e: IOException) {
                    throw Exception("Could not connect to the server. Check the URL and network.", e)
                }
                store.putString(KEY_SERVER_URL, candidate.server.baseUrl)
                store.putString(KEY_SESSION_ROLE, SessionRole.Paired.storageValue())
                sessionRole = SessionRole.Paired
                clearLease()
                resetSessionFields()
                _ui.update {
                    it.copy(
                        auth = AuthState.Main,
                        serverUrl = candidate.server.baseUrl,
                        sessionRole = sessionRole,
                        loginBusy = false,
                        loginError = null,
                        pairingOpen = false,
                        pairingBusy = false,
                        pairingCandidate = null,
                        pairingError = null,
                        listenerState = listenerState,
                        lease = lease,
                    )
                }
                if (autoSync) {
                    beginSessionSync()
                    refreshServerHealth()
                    maybeAutoCheckUpdates()
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                cookieJar?.clear()
                val message = when (e) {
                    is ApiException -> e.message ?: "Pairing failed."
                    else -> e.message ?: "Pairing failed."
                }
                _ui.update {
                    it.copy(
                        pairingBusy = false,
                        pairingCandidate = null,
                        pairingError = message.take(240),
                    )
                }
            }
        }
    }

    private fun handleUnauthorized() {
        if (loggingOut || _ui.value.auth != AuthState.Main) return
        loggingOut = true
        _ui.update { it.copy(desktopOpen = false) }
        scope.launch {
            try {
                stopSessionTransport()
                cancelJobsForSessionEnd()
                stopLocalAudioOnly()
                audioWanted = false
                pendingPauseVersion = null
                cookieJar?.clear()
                clearLease()
                store.remove(KEY_SESSION_ROLE)
                sessionRole = SessionRole.Primary
                resetSessionFields()
                _ui.update {
                    it.copy(
                        auth = AuthState.Login,
                        sessionRole = SessionRole.Primary,
                        loginBusy = false,
                        loginError = "Session expired or authentication required. Sign in again.",
                        serverUrl = baseUrl ?: it.serverUrl,
                        listenerState = "none",
                    )
                }
            } finally {
                loggingOut = false
            }
        }
    }

    private fun resetSessionFields() {
        lastServerState = null
        playbackLabel = "unavailable"
        lease = null
        listenerState = "none"
        api?.leaseHeader = null
        displayedTrack = null
        displayedTrackKey = ""
        currentTrackKey = ""
        engineTrackKey = ""
        anchorPositionMs = 0L
        anchorAtElapsed = 0L
        anchorServerTimeMs = 0L
        latencyHintMs = 0L
        frozenPositionMs = null
        lastWarning = ""
        sessionRenewAfterAt = null
        lastLifecycleErrorShown = ""
        volumePreview = null
        volumeTarget = null
        lastVolumePercent = 100
        superseded = false
        supersedeGraceUntil = 0L
        lastListenerOwnerId = ""
        pendingPauseVersion = null
        pendingTakeoverSendPlay = false
        pendingSystemPause = false
        pendingSystemPauseNeedsServer = false
        pendingSystemPauseHadServerPlayback = false
        pendingSleepPause = false
        pendingSleepPauseHadServerPlayback = false
        pendingSleepPauseBanner = null
        sleepTimerRemainingMs = null
        sleepTimerSeekTarget = null
        likeJob?.cancel()
        likeJob = null
        likeRequestSeq += 1L
        likeLoadTrackKey = null
        lyricsJob?.cancel()
        lyricsJob = null
        lyricsRequestSeq += 1L
        sleepTimerJob?.cancel()
        sleepTimerJob = null
        sleepTimerTrackKey = ""
        sleepTimerPlaying = false
        queueClearJob?.cancel()
        queueClearJob = null
        homeCacheStale = false
        historyCacheStale = false
        recommendationsLoaded = false
        recommendationsBusy = false
        libraryCacheStale = false
        queueCacheStale = false
        homeBusy = false
        libraryBusy = false
        queueBusy = false
        homeRequestSeq += 1L
        historyBusy = false
        historySeq += 1
        plainStore.remove(KEY_CACHE_HOME)
        plainStore.remove(KEY_CACHE_HISTORY)
        plainStore.remove(KEY_CACHE_LIBRARY)
        plainStore.remove(KEY_CACHE_QUEUE)
        plainStore.remove(KEY_RECENT_SEARCHES)
        busy = false
        lifecycleBusy = false
        sseConnected = false
        lastSseEventElapsed = 0L
        refreshInFlight = false
        recoveryEpisodeStart = 0L
        recoveryAttempts = 0
        recoveryWindowKnown = false
        recoveryWindowMs = 30000L
        audioWanted = false
        audioLive = false
        audioStarting = false
        audioInterrupted = false
        needsExplicitPlay = false
        pendingStreamStart = null
        invalidateWebRtcAttempt()
        webRtcSessionPaused = false
        clearWebRtcLeaseTracking()
        resetWebRtcTransportPolicy()
        val carriedUpdate = withServerContext(_ui.value.update, null, false)
            .copy(busy = false, notice = null)
        _ui.value = AppUiState(
            auth = _ui.value.auth,
            serverUrl = baseUrl ?: _ui.value.serverUrl,
            listenerState = listenerState,
            lease = lease,
            transportPreference = transportPreference,
            update = carriedUpdate,
        )
    }

    private fun cancelJobsForSessionEnd() {
        sessionEpoch += 1L
        homeRequestSeq += 1L
        homeBusy = false
        homeJob?.cancel(); homeJob = null
        historyJob?.cancel(); historyJob = null
        recommendationsJob?.cancel(); recommendationsJob = null
        searchJob?.cancel(); searchJob = null
        libraryJob?.cancel(); libraryJob = null
        queueJob?.cancel(); queueJob = null
        playlistJob?.cancel(); playlistJob = null
        detailJobs.values.forEach { it.cancel() }
        detailJobs.clear()
        playUriJob?.cancel(); playUriJob = null
        volumeJob?.cancel(); volumeJob = null
        pendingPauseJob?.cancel(); pendingPauseJob = null
        bannerJob?.cancel(); bannerJob = null
        recoveryJob?.cancel(); recoveryJob = null
        sleepTimerJob?.cancel(); sleepTimerJob = null
        sleepTimerTrackKey = ""
        sleepTimerPlaying = false
        sleepTimerRemainingMs = null
        sleepTimerSeekTarget = null
        pendingSystemPause = false
        pendingSystemPauseNeedsServer = false
        pendingSystemPauseHadServerPlayback = false
        pendingSleepPause = false
        pendingSleepPauseHadServerPlayback = false
        pendingSleepPauseBanner = null
        queueClearJob?.cancel(); queueClearJob = null
        streamStartJob?.cancel(); streamStartJob = null
        webRtcStartJob?.cancel(); webRtcStartJob = null
        webRtcConnectDeferred?.cancel(); webRtcConnectDeferred = null
        webRtcRecoveryVerifyJob?.cancel(); webRtcRecoveryVerifyJob = null
        likeJob?.cancel(); likeJob = null
        likeRequestSeq += 1L
        likeLoadTrackKey = null
        lyricsJob?.cancel(); lyricsJob = null
        lyricsRequestSeq += 1L
        sseReconnectJob?.cancel(); sseReconnectJob = null
        syncJob?.cancel(); syncJob = null
        sessionRenewalGeneration += 1L
        sessionRenewalJob?.cancel(); sessionRenewalJob = null
        sessionRenewalInFlight = false
        refreshJob?.cancel(); refreshJob = null
        startupJob?.cancel(); startupJob = null
        startupSequence += 1
        artistLookupJob?.cancel(); artistLookupJob = null
        resolvedArtists.clear()
        sseInitialStatePending = false
    }

    // ---- SSE, polling fallback and state sync ------------------------------

    private fun beginSessionSync() {
        if (_ui.value.auth != AuthState.Main) return
        syncJob?.cancel()
        syncJob = scope.launch {
            refreshStateSuspend(showError = false, allowPlaybackEffects = false)
            if (_ui.value.auth != AuthState.Main) return@launch
            startSse()
            syncLoop()
        }
    }

    private suspend fun syncLoop() {
        while (currentCoroutineContext().isActive && _ui.value.auth == AuthState.Main) {
            delay(3000)
            if (_ui.value.auth != AuthState.Main) break
            if (!sseConnected) {
                refreshStateSuspend(showError = false, allowPlaybackEffects = false)
            } else if (lastSseEventElapsed > 0 && elapsed() - lastSseEventElapsed > 35_000) {
                reconnectSse()
                refreshStateSuspend(showError = false, allowPlaybackEffects = false)
            }
            if (pendingPauseVersion != null) retryPendingPauseIfNeeded()
            if (networkAvailable && audioWanted && pendingPauseVersion == null && !superseded && !audioLive && !audioStarting) {
                if (audioInterrupted) scheduleRecovery()
            }
        }
    }

    private fun startSse() {
        if (_ui.value.auth != AuthState.Main) return
        sseReconnectJob?.cancel()
        sseReconnectJob = null
        sseConnection?.cancel()
        sseConnection = null
        val client = api ?: return
        val connection = client.openEvents(object : SseListener {
            override fun onOpen() {
                scope.launch { handleSseOpen() }
            }

            override fun onEvent(event: SseEvent) {
                scope.launch { handleSseEvent(event) }
            }

            override fun onError(error: Throwable) {
                scope.launch { handleSseFailure() }
            }

            override fun onClosed() {
                scope.launch { handleSseFailure() }
            }
        })
        sseConnection = connection
        connection.start()
    }

    private fun reconnectSse() {
        sseConnection?.cancel()
        sseConnection = null
        sseConnected = false
        sseReconnectJob?.cancel()
        sseReconnectJob = null
        if (_ui.value.auth == AuthState.Main) startSse()
    }

    private fun handleSseOpen() {
        if (_ui.value.auth != AuthState.Main) return
        sseConnected = true
        // The first snapshot after a connect/reconnect only reconnects the UI;
        // it must never converge stale intents into starting local playback.
        sseInitialStatePending = true
        lastSseEventElapsed = elapsed()
        sseReconnectJob?.cancel()
        sseReconnectJob = null
        _ui.update { it.copy(sseConnected = true, liveUpdatesReconnecting = false) }
        retryPendingPauseIfNeeded()
        if (audioWanted && !audioLive && !audioStarting && pendingPauseVersion == null && !superseded) {
            if (audioInterrupted) scheduleRecovery()
        }
    }

    private fun handleSseFailure() {
        if (_ui.value.auth != AuthState.Main) return
        val wasConnected = sseConnected
        sseConnected = false
        sseConnection = null
        _ui.update {
            it.copy(
                sseConnected = false,
                liveUpdatesReconnecting = true,
                connectionKind = if (it.state?.connection == "connected") "stale" else it.connectionKind,
                connectionText = if (it.state?.connection == "connected") "Live updates reconnecting\u2026" else it.connectionText,
            )
        }
        if (wasConnected) {
            // Keep the fallback poll prompt, and recreate the EventSource-like
            // stream with bounded backoff.
        }
        if (sseReconnectJob?.isActive != true) {
            sseReconnectJob = scope.launch {
                delay(2500)
                if (_ui.value.auth == AuthState.Main) {
                    refreshStateSuspend(showError = false, allowPlaybackEffects = false)
                    startSse()
                }
            }
        }
    }

    private fun handleSseEvent(event: SseEvent) {
        if (_ui.value.auth != AuthState.Main) return
        lastSseEventElapsed = elapsed()
        try {
            when (event.name) {
                "state" -> {
                    val payload = AppJson.decodeFromString<StatePayload>(event.data)
                    val initialAfterConnect = sseInitialStatePending
                    sseInitialStatePending = false
                    applyState(payload, allowPlaybackEffects = !initialAfterConnect)
                }
                "position" -> {
                    val payload = AppJson.decodeFromString<PositionPayload>(event.data)
                    applyPositionPayload(payload)
                }
                "listener" -> {
                    val payload = AppJson.decodeFromString<ListenerEventPayload>(event.data)
                    applyListenerEvent(payload)
                }
            }
        } catch (_: Exception) {
            // A malformed frame is ignored; the next authoritative state or
            // reconnect refreshes the UI.
        }
    }

    fun refreshState() {
        scope.launch { refreshStateSuspend(showError = true) }
    }

    /** Complete the pull gesture once both playback and the requested list have settled. */
    fun refreshCurrent(): Job {
        noteUserActivity()
        val ui = _ui.value
        val listJob = when (ui.activeTab) {
            MainTab.Home -> { loadHome(true); homeJob }
            MainTab.Search -> if (ui.searchQuery.isBlank()) {
                loadHome(true)
                homeJob
            } else {
                submitSearch()
                searchJob
            }
            MainTab.Library -> if (ui.libraryTab == LibraryTab.History) {
                loadHistory(true)
                historyJob
            } else {
                loadLibrary(true)
                libraryJob
            }
            MainTab.Queue -> { loadQueue(true); queueJob }
        }
        return scope.launch {
            refreshStateSuspend(showError = true)
            listJob?.join()
        }
    }

    private suspend fun refreshStateSuspend(showError: Boolean, allowPlaybackEffects: Boolean = false): Boolean {
        if (_ui.value.auth != AuthState.Main) return false
        if (refreshInFlight) return false
        refreshInFlight = true
        try {
            val data = withContext(ioDispatcher) { apiOrThrow().getState() }
            applyState(data, allowPlaybackEffects = allowPlaybackEffects)
            if (pendingPauseVersion != null) retryPendingPauseIfNeeded()
            return true
        } catch (e: ApiException) {
            if (e.status != 401 && showError) {
                _ui.update { it.copy(connectionKind = "stale", connectionText = "Reconnecting\u2026") }
                showBanner("Connection problem. Retrying\u2026", isError = true)
            }
            return false
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (showError) {
                _ui.update { it.copy(connectionKind = "stale", connectionText = "Reconnecting\u2026") }
                showBanner("Connection problem. Retrying\u2026", isError = true)
            }
            return false
        } finally {
            refreshInFlight = false
        }
    }

    private fun stopSessionTransport() {
        syncJob?.cancel(); syncJob = null
        sseReconnectJob?.cancel(); sseReconnectJob = null
        sseConnection?.cancel(); sseConnection = null
        sseConnected = false
        recoveryJob?.cancel(); recoveryJob = null
        streamStartJob?.cancel(); streamStartJob = null
        pendingPauseJob?.cancel(); pendingPauseJob = null
        refreshJob?.cancel(); refreshJob = null
        refreshInFlight = false
        webRtcRecoveryVerifyJob?.cancel(); webRtcRecoveryVerifyJob = null
    }

    // ---- listener lease and takeover ---------------------------------------

    private fun applyClaimResult(data: ClaimResponse) {
        val newLeaseId = data.leaseId?.takeIf { it.isNotBlank() } ?: return
        val generation = data.generation
        if (generation <= 0) return
        val window = data.recovery?.windowMs ?: data.listener?.windowMs
        if (window != null && window > 0) {
            recoveryWindowMs = window.coerceIn(1000L, 600000L)
            recoveryWindowKnown = true
        }
        val state = data.state ?: "active"
        val newLease = StoredLease(
            leaseId = newLeaseId,
            generation = generation,
            streamPath = data.streamPath.orEmpty(),
            state = state,
        )
        setLease(newLease)
        listenerState = state
        lastListenerOwnerId = ""
        superseded = false
        supersedeGraceUntil = clock() + 2000L
        pendingTakeoverSendPlay = false
        _ui.update {
            it.copy(
                lease = newLease,
                listenerState = listenerState,
                superseded = false,
                takeover = null,
                listenerNotice = null,
            )
        }
    }

    private suspend fun performClaim(takeover: Boolean, gapMs: Long): ClaimResponse {
        val client = apiOrThrow()
        return claimMutex.withLock {
            var useTakeover = takeover
            var attempt = 0
            while (true) {
                val current = lease
                val request = ClaimRequest(
                    listenerId = listenerId,
                    takeover = useTakeover,
                    gapMs = gapMs.coerceIn(0L, 600000L),
                    leaseId = current?.leaseId,
                    generation = current?.generation,
                )
                try {
                    val result = withContext(ioDispatcher) { client.claimListener(request) }
                    applyClaimResult(result)
                    return@withLock result
                } catch (e: ApiException) {
                    val supersededMessage = e.status == 409 &&
                        e.message?.contains("superseded", ignoreCase = true) == true
                    val owner = e.listener?.listenerId
                    if (supersededMessage && !useTakeover && owner != null &&
                        owner == listenerId && attempt == 0
                    ) {
                        // The server already owns a lease for this listener id
                        // (for example a lost claim response). Reclaim it
                        // explicitly rather than treating it as another device.
                        attempt += 1
                        useTakeover = true
                        continue
                    }
                    throw e
                }
            }
            @Suppress("UNREACHABLE_CODE")
            error("unreachable")
        }
    }

    private suspend fun ensureListenerForPlay(): Boolean {
        if (lease != null && !superseded && listenerState == "active") return true
        return try {
            performClaim(takeover = false, gapMs = 0L)
            true
        } catch (e: ApiException) {
            if (e.status == 409 && e.message?.contains("busy", ignoreCase = true) == true) {
                showListenerBusy(playAfterTakeover = true, listener = e.listener)
                false
            } else if (e.status == 409 &&
                e.message?.contains("superseded", ignoreCase = true) == true
            ) {
                val owner = e.listener?.listenerId
                if (owner != null && owner != listenerId) {
                    handleSuperseded(owner)
                } else {
                    clearLease()
                    showListenerBusy(playAfterTakeover = true, listener = e.listener)
                }
                false
            } else {
                handleCommandError(e, "Listen")
                false
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            handleCommandError(e, "Listen")
            false
        }
    }

    private fun busyNoticeText(ownerId: String): String {
        val scopeKind = listenerScope(ownerId)
        return when (scopeKind) {
            "self" -> "This device already controls audio."
            else -> "Another device controls audio."
        }
    }

    private fun listenerScope(ownerId: String): String {
        if (ownerId.isBlank()) return "device"
        if (ownerId == listenerId) return "self"
        return "device"
    }

    private fun showListenerBusy(playAfterTakeover: Boolean, listener: ListenerInfo?) {
        val owner = listener?.listenerId?.takeIf { it.isNotBlank() }
        if (owner != null) lastListenerOwnerId = owner
        pendingTakeoverSendPlay = playAfterTakeover
        // A busy response means the presented lease (if any) is no longer ours.
        if (lease != null) clearLease()
        _ui.update {
            it.copy(
                listenerNotice = ListenerNotice(
                    text = busyNoticeText(lastListenerOwnerId),
                    actionLabel = "Take over",
                    action = NoticeAction.TakeOver,
                    tone = "error",
                ),
                takeover = null,
            )
        }
    }

    fun onListenerNoticeAction() {
        val notice = _ui.value.listenerNotice ?: return
        if (notice.action != NoticeAction.TakeOver) return
        openTakeoverPrompt()
    }

    private fun openTakeoverPrompt() {
        val scopeKind = listenerScope(lastListenerOwnerId)
        val title: String
        val text: String
        if (scopeKind == "self") {
            title = "Reconnect audio?"
            text = "Reconnect playback on this device."
        } else {
            title = "Move audio from another device?"
            text = "Taking over moves audio to this device and may stop playback on the other device."
        }
        _ui.update { it.copy(takeover = TakeoverPrompt(title, text)) }
    }

    fun dismissTakeover() {
        _ui.update { it.copy(takeover = null) }
    }

    fun confirmTakeover() {
        if (_ui.value.takeover == null) return
        val sendPlay = pendingTakeoverSendPlay
        _ui.update { it.copy(takeover = null) }
        takeOverAndListen(sendPlay)
    }

    private fun takeOverAndListen(sendPlay: Boolean) {
        if (busy) return
        busy = true
        _ui.update { it.copy(busy = true) }
        scope.launch {
            var claimedLeaseId: String? = null
            try {
                performClaim(takeover = true, gapMs = 0L)
                claimedLeaseId = lease?.leaseId
                _ui.update { it.copy(listenerNotice = null, takeover = null, superseded = false) }
                if (sendPlay) {
                    val version = nextIntentVersion()
                    pendingPauseVersion = null
                    audioWanted = true
                    needsExplicitPlay = false
                    val data = withContext(ioDispatcher) { apiOrThrow().play(version) }
                    if (superseded) return@launch
                    applyState(data)
                    if (superseded) return@launch
                    superseded = false
                    needsExplicitPlay = false
                    audioWanted = true
                    audioInterrupted = false
                    frozenPositionMs = null
                    pendingTakeoverSendPlay = false
                    startAudioInternal(recovery = false)
                } else {
                    // The takeover came from a recovery/command busy path:
                    // claiming ownership must not start audio by itself.
                    superseded = false
                    audioWanted = false
                    needsExplicitPlay = true
                    audioInterrupted = false
                    pendingTakeoverSendPlay = false
                    _ui.update {
                        it.copy(
                            audioState = "Audio moved to this device. Press play to resume.",
                            audioTone = AudioTone.Idle,
                            superseded = false,
                        )
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 409 &&
                    e.message?.contains("superseded", ignoreCase = true) == true
                ) {
                    handleSuperseded(e.listener?.listenerId)
                } else if (e is ApiException && e.status == 409 &&
                    e.message?.contains("busy", ignoreCase = true) == true
                ) {
                    showListenerBusy(playAfterTakeover = true, listener = e.listener)
                } else {
                    if (claimedLeaseId != null && !audioLive &&
                        !(e is ApiException && (e.status == 401 || e.status == 409))
                    ) {
                        releaseLeaseBestEffort(claimedLeaseId, "takeover-failed")
                    }
                    handleCommandError(e, "Take over")
                }
            } finally {
                busy = false
                _ui.update { it.copy(busy = false) }
            }
        }
    }

    private fun handleSuperseded(ownerId: String?) {
        if (ownerId != null && ownerId.isNotBlank()) lastListenerOwnerId = ownerId
        if (superseded) return
        superseded = true
        audioWanted = false
        audioInterrupted = true
        needsExplicitPlay = true
        pendingPauseVersion = null
        cancelRecovery()
        recoveryEpisodeStart = 0L
        stopLocalAudioOnly()
        clearLease()
        val where = if (listenerScope(lastListenerOwnerId) == "self") "this device" else "another device"
        pendingTakeoverSendPlay = true
        _ui.update {
            it.copy(
                superseded = true,
                listenerState = it.listenerState,
                audioState = "Audio moved to $where. Press play or take over.",
                audioTone = AudioTone.Error,
                listenerNotice = ListenerNotice(
                    text = "Audio moved to $where.",
                    actionLabel = "Take over",
                    action = NoticeAction.TakeOver,
                    tone = "error",
                ),
            )
        }
    }

    // ---- authoritative state and intents -----------------------------------

    internal fun ingestState(data: StatePayload) = applyState(data)

    private fun absorbIntentVersion(value: Long?) {
        if (value == null || value <= 0) return
        if (value > serverIntentVersion) serverIntentVersion = value
        if (value > intentVersion) {
            intentVersion = value
            store.putString(KEY_INTENT_VERSION, intentVersion.toString())
        }
    }

    private fun nextIntentVersion(): Long {
        intentVersion = max(intentVersion, serverIntentVersion) + 1L
        store.putString(KEY_INTENT_VERSION, intentVersion.toString())
        return intentVersion
    }

    private fun applyState(data: StatePayload, allowPlaybackEffects: Boolean = true) {
        data.sessionRenewAfterSeconds?.let { seconds ->
            sessionRenewAfterAt = clock() + max(0L, seconds) * 1000L
        }
        lastServerState = data
        val wasPlaying = _statePlayingBefore()
        val playback = resolvePlayback(data)
        playbackLabel = playback
        val showTrack = playbackShowsTrack(playback, data.track)
        val nextTrackKey = trackKeyOf(data.track, data)
        val serverTimeMs = parseServerTimeMs(data.serverTime)
        val trackChanged = nextTrackKey != currentTrackKey

        if (trackChanged || serverTimeMs >= anchorServerTimeMs) {
            val rawPosition = data.positionMs ?: anchorPositionMs
            anchorPositionMs = adjustedPositionMs(
                positionMs = rawPosition,
                serverTimeMs = serverTimeMs,
                nowEpochMs = clock(),
                playing = data.playing == true,
            )
            anchorAtElapsed = elapsed()
            anchorServerTimeMs = serverTimeMs
        }
        currentTrackKey = nextTrackKey
        displayedTrack = if (showTrack) data.track else null
        displayedTrackKey = if (showTrack) nextTrackKey else ""

        data.intentVersion?.let { version ->
            serverIntentVersion = max(serverIntentVersion, version)
            absorbIntentVersion(version)
        }
        applyListenerInfoInternal(data.listener, data.intent, data.intentVersion)
        adoptLeaseFromState(data)

        val serverFraction = data.volume?.coerceIn(0.0, 1.0)
        var incomingVolume = _ui.value.volumePercent
        if (serverFraction != null) {
            incomingVolume = (serverFraction * 100.0).roundToInt().coerceIn(0, 100)
            if (volumePreview == null) {
                if (incomingVolume > 0) lastVolumePercent = incomingVolume
            }
        }
        val (connectionKind, connectionText) = connectionForPlayback(data, playback)
        val lifecycle = data.lifecycle
        val loginRequired = playback == "login_required"
        val duration = durationOf(data)
        val nextLyrics = nextLyricsForCurrentTrack(_ui.value.lyrics, _ui.value.lyricsOpen)
        val pendingLyricsLoad = nextLyrics
            ?.takeIf { it.status == LyricsStatus.Loading && it.uri.isNotEmpty() }
            ?.let { it.uri to it.trackKey }
        if (nextLyrics != null) cancelLyricsJob()

        _ui.update { current ->
            current.copy(
                state = data,
                playback = playback,
                displayedTrack = displayedTrack,
                trackKey = nextTrackKey,
                durationMs = duration,
                positionMs = if (audioInterrupted && frozenPositionMs != null) frozenPositionMs!! else anchorPositionMs,
                volumePercent = incomingVolume,
                volumePreview = volumePreview,
                repeatMode = data.repeat ?: "none",
                connectionKind = connectionKind,
                connectionText = connectionText,
                loginRequired = loginRequired,
                listenerState = listenerState,
                lease = lease,
                superseded = superseded,
                audioState = _ui.value.audioState,
                audioTone = _ui.value.audioTone,
                lyrics = nextLyrics ?: current.lyrics,
            )
        }

        data.lifecycle?.error?.takeIf { it.isNotBlank() && it != lastLifecycleErrorShown }?.let { err ->
            lastLifecycleErrorShown = err
            showBanner("Lifecycle: $err", isError = true)
        }
        if (data.warning != null && data.warning != lastWarning) {
            lastWarning = data.warning
            showBanner(data.warning, isError = true)
        } else if (data.warning == null) {
            lastWarning = ""
        }
        if (data.reconciled == false && data.warning == null) {
            showBanner("Spotify did not confirm the last command.", isError = true)
        }
        if (!wasPlaying && data.playing == true && audioLive) {
            anchorAtElapsed = elapsed()
        }

        if (allowPlaybackEffects) {
            handlePendingPauseAfterState(data)
            if (_ui.value.sleepTimerMode == "end") {
                val explicitSleepSeek = sleepTimerSeekTarget?.let { target ->
                    abs(anchorPositionMs - target) <= END_OF_TRACK_SEEK_MATCH_MS
                } == true
                if (sleepTimerTrackKey.isNotBlank() && nextTrackKey != sleepTimerTrackKey) {
                    onSleepTimerFired("end")
                } else {
                    syncEndOfTrackTimer(explicitSeek = explicitSleepSeek)
                }
            }

            // An active listener whose lease is gone or stale must stop local audio
            // and settle into the explicit-play/expired state.
            if (loginRequired && (audioWanted || audioLive || audioStarting)) {
                audioWanted = false
                audioInterrupted = false
                needsExplicitPlay = false
                frozenPositionMs = null
                cancelRecovery()
                stopLocalAudioOnly()
            }
            if (listenerState == "expired" && audioWanted && pendingPauseVersion == null) {
                stopForExpired("listener expired")
            }

            // Remote user pause/play intent convergence (multi-device control).
            val intent = data.intent
            if (intent?.kind == "pause" && intent.source == "user" && audioWanted &&
                pendingPauseVersion == null &&
                (intent.version ?: 0L) >= intentVersion
            ) {
                pauseLocallyFromServer()
            } else if (intent?.kind == "play" && intent.source == "user" && !audioWanted &&
                lease != null && !superseded && !busy && pendingPauseVersion == null &&
                listenerState in listOf("active", "interrupted", "disconnected")
            ) {
                resumeFromRemotePlayIntent()
            }

            // A lease/generation rotation invalidates any WebRTC attachment bound to
            // the old generation; never keep using the stale session or lease.
            handleWebRtcLeaseRotationIfNeeded()

            // Once the server confirms a different track, start a fresh HTTP stream
            // so the native player does not keep playing the previous track's buffer.
            // WebRTC stays connected and only refreshes the Media3 metadata/timeline.
            if (trackChanged && audioWanted && !superseded &&
                pendingPauseVersion == null && lease != null &&
                displayedTrackKey.isNotBlank() && displayedTrackKey != engineTrackKey
            ) {
                if (activeTransport == PlaybackTransport.WebRtc && (audioLive || audioStarting)) {
                    engineTrackKey = displayedTrackKey
                    val info = currentTrackInfo()
                    engine?.updateWebRtcMetadata(
                        info.title,
                        info.artist,
                        info.album,
                        info.artworkUrl,
                        info.durationMs,
                    )
                } else if (audioLive) {
                    startAudioInternal(recovery = false)
                }
            }
        } else {
            // Startup/reconnect snapshots refresh UI state only. They never send
            // playback commands, claim/release leases, start/stop audio, or
            // converge remote intents into playback.
            handlePendingPauseAfterState(data)
        }

        if (pendingLyricsLoad != null) {
            launchLyricsLoad(pendingLyricsLoad.first, pendingLyricsLoad.second)
        }
        if (_ui.value.activeTab == MainTab.Home &&
            (_ui.value.home == null || homeCacheStale) &&
            playback != "login_required" &&
            (lifecycle?.state == null || lifecycle?.state == "ready" || lifecycle?.state == "unavailable")
        ) {
            loadHome(false)
        }
        if (_ui.value.activeTab == MainTab.Library &&
            _ui.value.libraryTab == LibraryTab.History &&
            (_ui.value.history == null || historyCacheStale) &&
            _ui.value.historyStatus?.isError != true &&
            playback != "login_required" &&
            (lifecycle?.state == null || lifecycle?.state == "ready" || lifecycle?.state == "unavailable")
        ) {
            loadHistory(false)
        }
    }

    private var lastLifecycleErrorShown: String = ""

    private fun applyPositionPayload(payload: PositionPayload) {
        val serverTimeMs = parseServerTimeMs(payload.serverTime)
        if (serverTimeMs > 0 && serverTimeMs < anchorServerTimeMs) return
        val key = payload.trackKey.orEmpty()
        if (key.isNotBlank() && currentTrackKey.isNotBlank() && key != currentTrackKey) return
        val position = payload.positionMs ?: return
        anchorPositionMs = adjustedPositionMs(
            positionMs = position,
            serverTimeMs = serverTimeMs,
            nowEpochMs = clock(),
            playing = payload.playing == true,
        )
        anchorAtElapsed = elapsed()
        if (serverTimeMs > 0) anchorServerTimeMs = serverTimeMs
        payload.latencyHintMs?.let { latency ->
            if (latency in 0..5000) latencyHintMs = latency
        }
        if (!audioInterrupted) {
            val duration = durationOf(_ui.value.state)
            val displayed = if (duration > 0) clamp(anchorPositionMs, 0L, duration) else max(0L, anchorPositionMs)
            _ui.update { it.copy(positionMs = displayed) }
        }
        if (_ui.value.sleepTimerMode == "end") syncEndOfTrackTimer()
    }

    private fun _statePlayingBefore(): Boolean = _ui.value.state?.playing == true

    private fun applyListenerEvent(payload: ListenerEventPayload) {
        applyListenerInfoInternal(payload.listener, payload.intent, payload.intentVersion ?: payload.intent?.version)
            .let { }
        _ui.update { it.copy(listenerState = listenerState, lease = lease) }
        if (payload.intent?.kind == "pause" && payload.intent.source == "user" && audioWanted &&
            pendingPauseVersion == null &&
            (payload.intent.version ?: 0L) >= intentVersion
        ) {
            pauseLocallyFromServer()
        } else if (payload.intent?.kind == "play" && payload.intent.source == "user" && !audioWanted &&
            lease != null && !superseded && !busy && pendingPauseVersion == null &&
            listenerState in listOf("active", "interrupted", "disconnected")
        ) {
            resumeFromRemotePlayIntent()
        }
        if (listenerState == "expired" && audioWanted && pendingPauseVersion == null) {
            stopForExpired("listener expired")
        }
    }

    private fun applyListenerInfoInternal(
        listener: ListenerInfo?,
        intent: IntentPayload?,
        intentVersionValue: Long?,
    ) {
        intentVersionValue?.let { absorbIntentVersion(it) }
        if (listener != null) {
            if (!listener.state.isNullOrBlank()) listenerState = listener.state
            if (!listener.listenerId.isNullOrBlank()) {
                lastListenerOwnerId = listener.listenerId
            } else if (listener.state == "none") {
                lastListenerOwnerId = ""
            }
            val window = listener.windowMs
            if (window != null && window > 0) {
                recoveryWindowMs = window.coerceIn(1000L, 600000L)
                recoveryWindowKnown = true
            }
            if (lease != null && !listener.listenerId.isNullOrBlank() &&
                listener.listenerId != listenerId && listener.state == "active" &&
                clock() > supersedeGraceUntil
            ) {
                handleSuperseded(listener.listenerId)
            }
        }
        if (intent != null) {
            intent.version?.let { absorbIntentVersion(it) }
        }
        intentVersionValue?.let { serverIntentVersion = max(serverIntentVersion, it) }
    }

    private fun adoptLeaseFromState(data: StatePayload) {
        val audio = data.audio
        val audioLeaseId = audio?.leaseId?.takeIf { it.isNotBlank() } ?: return
        val owner = data.listener?.listenerId
        if (!owner.isNullOrBlank() && owner != listenerId) return
        val generation = audio.generation ?: 0L
        if (generation <= 0L && lease != null) return
        val existing = lease
        if (existing != null) {
            if (existing.leaseId != audioLeaseId) return
            if (generation > 0 && generation < existing.generation) return
        }
        val state = data.listener?.state ?: existing?.state ?: "active"
        val updated = StoredLease(
            leaseId = audioLeaseId,
            generation = if (generation > 0) generation else (existing?.generation ?: 1L),
            streamPath = audio.streamPath?.takeIf { it.isNotBlank() } ?: existing?.streamPath.orEmpty(),
            state = state,
        )
        if (updated != existing) {
            setLease(updated)
        }
        if (data.listener?.state != null) listenerState = data.listener.state
    }

    private fun handlePendingPauseAfterState(data: StatePayload) {
        val pending = pendingPauseVersion ?: return
        val intent = data.intent
        if (intent?.kind == "pause" && intent.source == "user" &&
            (intent.version ?: 0L) >= pending
        ) {
            pendingPauseVersion = null
            _ui.update { it.copy(audioState = "Paused", audioTone = AudioTone.Idle) }
        }
    }

    private fun pauseLocallyFromServer() {
        audioWanted = false
        audioInterrupted = false
        needsExplicitPlay = false
        frozenPositionMs = null
        pendingPauseVersion = null
        cancelRecovery()
        recoveryEpisodeStart = 0L
        pauseLocalAudioOnly()
        _ui.update { it.copy(audioState = "Paused", audioTone = AudioTone.Idle) }
    }

    private fun pauseLocalAudioOnly() {
        streamStartJob?.cancel()
        streamStartJob = null
        val wasWebRtcStarting = activeTransport == PlaybackTransport.WebRtc && audioStarting && !audioLive
        audioLive = false
        audioStarting = false
        audioInterrupted = false
        pendingStreamStart = null
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        if (wasWebRtcStarting) {
            invalidateWebRtcAttempt()
            engine?.stopWebRtc()
            webRtcSessionPaused = false
            _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
            setTransport(PlaybackTransport.None, fallback = false)
        } else if (activeTransport == PlaybackTransport.WebRtc) {
            webRtcSessionPaused = true
            _ui.update { it.copy(webRtcStatsPaused = true, autoRecoveryVerifying = false) }
        } else {
            webRtcSessionPaused = false
            _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
        }
        engine?.pauseLocal()
        engineTrackKey = ""
    }

    private fun resumeFromRemotePlayIntent() {
        if (busy || superseded || pendingPauseVersion != null) return
        if (lease == null) return
        scope.launch {
            if (busy || superseded || audioWanted) return@launch
            try {
                val result = performClaim(takeover = false, gapMs = 0L)
                if (audioWanted) return@launch
                if (result.state == "expired" || result.requiresExplicitPlay == true) {
                    needsExplicitPlay = true
                    _ui.update { it.copy(audioState = "Press play to resume.", audioTone = AudioTone.Error) }
                    return@launch
                }
                audioWanted = true
                audioInterrupted = false
                needsExplicitPlay = false
                frozenPositionMs = null
                _ui.update { it.copy(audioState = "Audio connecting\u2026", audioTone = AudioTone.Idle) }
                startAudioInternal(recovery = false)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 409 &&
                    e.message?.contains("busy", ignoreCase = true) == true
                ) {
                    audioWanted = false
                    needsExplicitPlay = true
                    showListenerBusy(playAfterTakeover = false, listener = e.listener)
                } else if (e !is ApiException || e.status != 401) {
                    audioWanted = false
                    _ui.update { it.copy(audioState = "Press play to resume.", audioTone = AudioTone.Error) }
                }
            }
        }
    }

    // ---- transport and server commands -------------------------------------

    private fun setBusy(value: Boolean) {
        busy = value
        _ui.update { it.copy(busy = value) }
        if (!value) handlePendingPausesAfterBusy()
    }

    private fun handlePendingPausesAfterBusy() {
        val systemPause = pendingSystemPause
        val systemNeedsServer = pendingSystemPauseNeedsServer
        val hadServerPlayback = pendingSystemPauseHadServerPlayback || pendingSleepPauseHadServerPlayback
        val sleepPause = pendingSleepPause
        val sleepBanner = pendingSleepPauseBanner
        pendingSystemPause = false
        pendingSystemPauseNeedsServer = false
        pendingSystemPauseHadServerPlayback = false
        pendingSleepPause = false
        pendingSleepPauseHadServerPlayback = false
        pendingSleepPauseBanner = null
        if (!systemPause && !sleepPause) return
        val ui = _ui.value
        if (ui.auth != AuthState.Main || ui.superseded) return
        val wantsServerPause = sleepPause || (systemPause && systemNeedsServer)
        val ownsPlayingNow = ui.state?.playing == true && ui.lease != null
        val ownsPlayback = ownsPlayingNow || (hadServerPlayback && ui.lease != null)
        if (wantsServerPause && ownsPlayback && pendingPauseVersion == null) {
            pauseEverything(explicit = true)
        }
        if (sleepPause) {
            showBanner(
                if (ownsPlayback || pendingPauseVersion != null) {
                    sleepBanner ?: "Sleep timer ended. Paused."
                } else {
                    "Sleep timer ended."
                },
                isError = false,
            )
        }
    }

    fun togglePlay() {
        noteUserActivity()
        if (busy || lifecycleBusy) return
        val s = _ui.value.state ?: return
        val lifecycleState = s.lifecycle?.state ?: "unavailable"
        val mprisReady = s.available == true && s.connection == "connected"
        if (!mprisReady && (lifecycleState == "stopped" || lifecycleState == "failed")) {
            startSpotify()
            return
        }
        if (lifecycleState == "starting") {
            showBanner("Spotify is starting. Tap Play when it is ready.", isError = false)
            return
        }
        if (lifecycleState == "stopping") {
            showBanner("Spotify is stopping. Try again shortly.", isError = false)
            return
        }
        val caps = s.capabilities ?: Capabilities()
        if (s.playing != true && caps.play != true && caps.pause != true) {
            showBanner(LOGIN_REQUIRED_HINT, isError = false)
            return
        }
        val wantPlay = s.playing != true || pendingPauseVersion != null || needsExplicitPlay
        if (wantPlay) startPlaybackIntent() else pauseEverything(explicit = true)
    }

    /** Called from the MediaSession player when a system play command arrives. */
    fun onSystemPlay() {
        if (busy || lifecycleBusy) return
        if (audioWanted && (audioLive || audioStarting)) return
        val s = _ui.value.state ?: return
        val lifecycleState = s.lifecycle?.state ?: "unavailable"
        val mprisReady = s.available == true && s.connection == "connected"
        if (!mprisReady && (lifecycleState == "stopped" || lifecycleState == "failed")) {
            startSpotify()
            return
        }
        if (lifecycleState == "starting" || lifecycleState == "stopping") return
        val caps = s.capabilities ?: Capabilities()
        if (caps.play != true && caps.pause != true && s.playing != true) return
        startPlaybackIntent()
    }

    /** Called from the MediaSession player when a system pause command arrives. */
    fun onSystemPause() {
        val ui = _ui.value
        val localActive = audioWanted || audioLive || audioStarting || pendingStreamStart != null
        val ownsRemotePlayback = ui.lease != null && !ui.superseded && ui.state?.playing == true
        if (busy) {
            // Audio focus loss / becoming-noisy / notification pause must still
            // win if it lands while a transport command is in flight. Stop local
            // output immediately; only send a server pause when this client had
            // active or owned playback (never pause unrelated Spotify playback).
            pendingSystemPause = true
            if (localActive || ownsRemotePlayback) {
                pendingSystemPauseNeedsServer = true
                pendingSystemPauseHadServerPlayback =
                    ownsRemotePlayback || audioLive || audioStarting
                prepareLocalPause()
            } else {
                pendingSystemPauseNeedsServer = false
                pendingSystemPauseHadServerPlayback = false
            }
            return
        }
        if (!localActive && !ownsRemotePlayback) return
        pauseEverything(explicit = true)
    }

    private fun startPlaybackIntent() {
        if (busy) return
        pendingPauseJob?.cancel()
        pendingPauseJob = null
        setBusy(true)
        scope.launch {
            var claimedLeaseId: String? = null
            try {
                val hadLease = lease != null && !superseded && listenerState == "active"
                val ready = ensureListenerForPlay()
                if (!ready) return@launch
                if (pendingSystemPause) return@launch
                if (!hadLease) claimedLeaseId = lease?.leaseId
                if (superseded) {
                    pendingTakeoverSendPlay = true
                    openTakeoverPrompt()
                    return@launch
                }
                val version = nextIntentVersion()
                pendingPauseVersion = null
                audioWanted = true
                needsExplicitPlay = false
                audioInterrupted = false
                frozenPositionMs = null
                val data = withContext(ioDispatcher) { apiOrThrow().play(version) }
                if (superseded) return@launch
                applyState(data)
                if (superseded) return@launch
                if (pendingSystemPause) return@launch
                audioWanted = true
                startAudioInternal(recovery = false)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 409 &&
                    e.message?.contains("superseded", ignoreCase = true) == true
                ) {
                    handleSuperseded(e.listener?.listenerId)
                } else if (e is ApiException && e.status == 409 &&
                    e.message?.contains("busy", ignoreCase = true) == true
                ) {
                    showListenerBusy(playAfterTakeover = true, listener = e.listener)
                } else {
                    if (claimedLeaseId != null && !audioLive &&
                        !(e is ApiException && (e.status == 401 || e.status == 409))
                    ) {
                        releaseLeaseBestEffort(claimedLeaseId, "play-failed")
                    }
                    handleCommandError(e, "Play")
                }
            } finally {
                setBusy(false)
            }
        }
    }

    private fun releaseLeaseBestEffort(expectedLeaseId: String, reason: String) {
        val current = lease ?: return
        if (current.leaseId != expectedLeaseId || current.generation <= 0) return
        val client = api ?: return
        scope.launch {
            runCatching {
                withContext(ioDispatcher) {
                    client.releaseListener(ReleaseRequest(current.leaseId, current.generation, reason))
                }
            }
            if (lease?.leaseId == expectedLeaseId) clearLease()
        }
    }

    /**
     * Stop local output immediately and clear playback intent so a later
     * in-flight state response cannot restart audio before the queued server
     * pause is sent.
     */
    private fun prepareLocalPause() {
        cancelRecovery()
        recoveryEpisodeStart = 0L
        audioWanted = false
        audioInterrupted = false
        needsExplicitPlay = false
        frozenPositionMs = null
        pauseLocalAudioOnly()
        _ui.update {
            it.copy(
                state = it.state?.copy(playing = false),
                playback = if (it.playback == "playing") "idle" else it.playback,
                audioState = "Paused \u2014 syncing\u2026",
                audioTone = AudioTone.Idle,
            )
        }
    }

    private fun pauseEverything(explicit: Boolean) {
        if (busy) return
        if (!explicit) {
            audioWanted = false
            audioInterrupted = false
            needsExplicitPlay = false
            frozenPositionMs = null
            cancelRecovery()
            stopLocalAudioOnly()
            _ui.update { it.copy(audioState = "Paused", audioTone = AudioTone.Idle) }
            return
        }
        prepareLocalPause()
        setBusy(true)
        pendingPauseJob?.cancel()
        pendingPauseJob = null
        val version = nextIntentVersion()
        pendingPauseVersion = version
        scope.launch {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().pause(version) }
                absorbIntentVersion(version)
                if (pendingPauseVersion == version) pendingPauseVersion = null
                applyState(data)
                if (pendingPauseVersion == null) {
                    _ui.update { it.copy(audioState = "Paused", audioTone = AudioTone.Idle) }
                }
            } catch (e: ApiException) {
                if (e.status == 401) return@launch
                if (e.status == 409 && e.message?.contains("superseded", ignoreCase = true) == true) {
                    handleSuperseded(e.listener?.listenerId)
                    return@launch
                }
                if (e.status == 409 && e.message?.contains("stale intent", ignoreCase = true) == true) {
                    e.intentVersion?.let { absorbIntentVersion(it) }
                    // Pending pause remains; the next state snapshot or
                    // reconnect resolves whether the pause intent won.
                    if (pendingPauseVersion == version) {
                        refreshStateSuspend(showError = false)
                    }
                }
                // Keep pendingPauseVersion for retry on next sync/SSE.
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                // Network failure keeps the pending pause for retry.
            } finally {
                setBusy(false)
            }
        }
    }

    private fun retryPendingPauseIfNeeded() {
        val version = pendingPauseVersion ?: return
        if (pendingPauseJob?.isActive == true) return
        if (busy) return
        pendingPauseJob = scope.launch {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().pause(version) }
                if (pendingPauseVersion == version) pendingPauseVersion = null
                absorbIntentVersion(version)
                applyState(data)
                if (pendingPauseVersion == null) {
                    _ui.update { it.copy(audioState = "Paused", audioTone = AudioTone.Idle) }
                }
            } catch (e: ApiException) {
                if (e.status == 401) return@launch
                if (e.status == 409 && e.message?.contains("stale intent", ignoreCase = true) == true) {
                    e.intentVersion?.let { absorbIntentVersion(it) }
                    pendingPauseVersion = null
                    val data = runCatching {
                        withContext(ioDispatcher) { apiOrThrow().getState() }
                    }.getOrNull()
                    if (data != null) {
                        applyState(data)
                        val intent = data.intent
                        if (intent?.kind == "pause" && (intent.version ?: 0L) >= version) {
                            _ui.update { it.copy(audioState = "Paused", audioTone = AudioTone.Idle) }
                        } else {
                            _ui.update {
                                it.copy(
                                    audioState = "Playback changed on another device. Press play to resume.",
                                    audioTone = AudioTone.Error,
                                )
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            } finally {
                pendingPauseJob = null
            }
        }
    }

    fun nextTrack(): Boolean {
        noteUserActivity()
        return sendMutation("Next") { it.next() }
    }

    fun previousTrack(): Boolean {
        noteUserActivity()
        return sendMutation("Previous") { it.previous() }
    }

    // ---- track favorites ----------------------------------------------------

    private fun cancelLikeJob() {
        likeJob?.cancel()
        likeJob = null
        likeRequestSeq += 1L
        likeLoadTrackKey = null
    }

    private fun isLikeRequestCurrent(seq: Long, uri: String, trackKey: String): Boolean {
        val ui = _ui.value
        if (ui.auth != AuthState.Main || seq != likeRequestSeq) return false
        if (ui.like.uri != uri || ui.trackKey != trackKey || displayedTrackKey != trackKey) return false
        return spotifyTrackUri(displayedTrack ?: ui.state?.track) == uri
    }

    /** Called by the app's state observer/service to lazily load the current track's favorite state. */
    fun ensureCurrentLikeKnown() {
        if (_ui.value.auth != AuthState.Main) return
        syncLikeForCurrentTrack()
    }

    private fun syncLikeForCurrentTrack() {
        val uri = spotifyTrackUri(displayedTrack)
        val current = _ui.value.like
        if (uri == null) {
            if (current != TrackLikeState() || likeJob?.isActive == true) {
                cancelLikeJob()
                _ui.update { it.copy(like = TrackLikeState()) }
            }
            return
        }
        if (current.uri == uri &&
            ((current.loading && likeLoadTrackKey == displayedTrackKey) ||
                current.failed || current.source != LikeSource.None)
        ) {
            return
        }
        startLikeLoad(uri)
    }

    private fun startLikeLoad(uri: String) {
        val normalized = normalizeSpotifyTrackUri(uri) ?: return
        cancelLikeJob()
        val seq = likeRequestSeq
        val trackKey = displayedTrackKey
        likeLoadTrackKey = trackKey
        _ui.update { state ->
            state.copy(like = TrackLikeState(uri = normalized, loading = true))
        }
        likeJob = scope.launch {
            try {
                // Spotify can publish track metadata before its library bridge is ready.
                suspend fun readFavorite(): TrackLikedResponse? {
                    val backoff = longArrayOf(800L, 2000L, 5000L)
                    var attempt = 0
                    while (true) {
                        try {
                            return withContext(ioDispatcher) { apiOrThrow().getTrackLiked(normalized) }
                        } catch (e: ApiException) {
                            if (attempt >= backoff.size || e.status !in 502..504) throw e
                            delay(backoff[attempt++])
                            if (!isLikeRequestCurrent(seq, normalized, trackKey)) {
                                restartLikeLoadForCurrentTrack(normalized, trackKey)
                                return null
                            }
                        }
                    }
                }
                val response = readFavorite() ?: return@launch
                if (!isLikeRequestCurrent(seq, normalized, trackKey)) return@launch
                if (response.uri != normalized) {
                    _ui.update { state ->
                        if (state.like.uri == normalized) {
                            state.copy(like = state.like.copy(loading = false, failed = true))
                        } else {
                            state
                        }
                    }
                    return@launch
                }
                _ui.update { state ->
                    if (state.like.uri == normalized) {
                        state.copy(
                            like = TrackLikeState(
                                uri = normalized,
                                liked = response.liked,
                                source = LikeSource.Server,
                            ),
                        )
                    } else {
                        state
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!isLikeRequestCurrent(seq, normalized, trackKey)) return@launch
                _ui.update { state ->
                    if (state.like.uri == normalized) {
                        state.copy(like = state.like.copy(loading = false, failed = true))
                    } else {
                        state
                    }
                }
            }
        }
    }

    private fun restartLikeLoadForCurrentTrack(uri: String, requestTrackKey: String) {
        val state = _ui.value
        if (state.auth != AuthState.Main ||
            displayedTrackKey == requestTrackKey ||
            state.like.uri != uri ||
            !state.like.loading ||
            spotifyTrackUri(displayedTrack) != uri
        ) {
            return
        }
        startLikeLoad(uri)
    }

    /**
     * Toggle the current track's favorite. Optional expectations come from
     * notification/lockscreen custom commands and widget actions; a mismatch
     * drops the stale click instead of acting on a different track/state.
     * Returns true when the action was accepted (or queued on the network).
     */
    fun toggleLike(
        expectedTrackKey: String? = null,
        expectedUri: String? = null,
        expectedLiked: Boolean? = null,
    ): Boolean {
        noteUserActivity()
        val ui = _ui.value
        if (ui.auth != AuthState.Main) return false
        val currentUri = spotifyTrackUri(ui.displayedTrack ?: ui.state?.track) ?: return false
        val trackKey = ui.trackKey
        if (!currentUri.isNotBlank() || ui.displayedTrack?.let { spotifyTrackUri(it) } != currentUri) {
            return false
        }
        if (expectedTrackKey != null &&
            (expectedTrackKey != trackKey || displayedTrackKey != trackKey)
        ) {
            return false
        }
        if (expectedUri != null && expectedUri != currentUri) return false
        val like = ui.like
        if (like.busy || like.loading) return false
        if (like.uri != currentUri) return false
        // A command that supplied stale expectations must never fall back to
        // in-app retry/toggle semantics when expectedLiked is missing.
        if (expectedLiked == null && (expectedTrackKey != null || expectedUri != null)) return false

        if (expectedLiked == null) {
            // In-app tap: re-check unknown/unavailable state with GET only.
            if (!like.ready) {
                if (like.failed || like.source == LikeSource.None) {
                    startLikeLoad(currentUri)
                    return true
                }
                return false
            }
        } else {
            if (!like.ready || like.liked != expectedLiked) return false
        }
        if (!like.ready) return false

        val target = !like.liked
        startLikeMutation(currentUri, trackKey, target)
        return true
    }

    /**
     * Like-only action for the Now Playing artwork double-tap. It never
     * unlikes an already-liked track, re-checks unknown/failed state with GET
     * only, and requires an exact server confirmation for the same track.
     */
    fun likeCurrentTrack(
        expectedTrackKey: String? = null,
        expectedUri: String? = null,
    ): Boolean {
        val ui = _ui.value
        if (ui.auth != AuthState.Main) return false
        val currentUri = spotifyTrackUri(ui.displayedTrack ?: ui.state?.track) ?: return false
        val trackKey = ui.trackKey
        if (ui.displayedTrack?.let { spotifyTrackUri(it) } != currentUri) return false
        if (expectedTrackKey != null &&
            (expectedTrackKey != trackKey || displayedTrackKey != trackKey)
        ) {
            return false
        }
        if (expectedUri != null && expectedUri != currentUri) return false
        val like = ui.like
        if (like.busy || like.loading) return false
        if (like.uri != currentUri) return false
        if (!like.ready) {
            if (like.failed || like.source == LikeSource.None) {
                startLikeLoad(currentUri)
                return true
            }
            return false
        }
        if (like.liked) return false
        startLikeMutation(currentUri, trackKey, target = true)
        return true
    }

    private fun clearStaleLikeBusy(uri: String) {
        _ui.update { state ->
            if (state.like.uri == uri && state.like.busy) {
                state.copy(like = state.like.copy(busy = false))
            } else {
                state
            }
        }
    }

    private fun reconcileStaleLikeMutation(uri: String, requestTrackKey: String, seq: Long) {
        if (seq != likeRequestSeq) return
        val state = _ui.value
        if (state.auth != AuthState.Main || state.like.uri != uri) return
        if ((state.trackKey != requestTrackKey || displayedTrackKey != requestTrackKey) &&
            spotifyTrackUri(displayedTrack) == uri
        ) {
            startLikeLoad(uri)
        } else {
            clearStaleLikeBusy(uri)
        }
    }

    private fun startLikeMutation(currentUri: String, trackKey: String, target: Boolean) {
        cancelLikeJob()
        val seq = likeRequestSeq
        _ui.update { state ->
            if (state.like.uri == currentUri) {
                state.copy(like = state.like.copy(busy = true, failed = false))
            } else {
                state
            }
        }
        likeJob = scope.launch {
            try {
                val response = withContext(ioDispatcher) {
                    apiOrThrow().setTrackLiked(currentUri, target)
                }
                if (!isLikeRequestCurrent(seq, currentUri, trackKey)) {
                    reconcileStaleLikeMutation(currentUri, trackKey, seq)
                    return@launch
                }
                if (response.uri != currentUri || response.liked != target) {
                    _ui.update { state ->
                        if (state.like.uri == currentUri) {
                            state.copy(like = state.like.copy(busy = false, failed = true))
                        } else {
                            state
                        }
                    }
                    showBanner("Favorite change was not confirmed for this track.", isError = true)
                    return@launch
                }
                _ui.update { state ->
                    if (state.like.uri == currentUri) {
                        state.copy(
                            like = TrackLikeState(
                                uri = currentUri,
                                liked = target,
                                source = LikeSource.Server,
                            ),
                        )
                    } else {
                        state
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!isLikeRequestCurrent(seq, currentUri, trackKey)) {
                    reconcileStaleLikeMutation(currentUri, trackKey, seq)
                    return@launch
                }
                if (e is ApiException && e.status == 401) {
                    return@launch
                }
                _ui.update { state ->
                    if (state.like.uri == currentUri) {
                        state.copy(like = state.like.copy(busy = false, failed = true))
                    } else {
                        state
                    }
                }
                handleCommandError(e, "Favorite")
            }
        }
    }

    // ---- Spotify lyrics ----------------------------------------------------

    private fun cancelLyricsJob() {
        lyricsJob?.cancel()
        lyricsJob = null
        lyricsRequestSeq += 1L
    }

    private fun currentLyricsTarget(): Pair<String, String> {
        val track = displayedTrack ?: return "" to displayedTrackKey
        val uri = spotifyTrackUri(track) ?: return "" to displayedTrackKey
        return uri to displayedTrackKey
    }

    private fun isLyricsRequestCurrent(seq: Long, uri: String, trackKey: String): Boolean {
        val ui = _ui.value
        if (ui.auth != AuthState.Main || seq != lyricsRequestSeq) return false
        if (ui.lyrics.uri != uri || ui.lyrics.trackKey != trackKey ||
            ui.lyrics.status != LyricsStatus.Loading
        ) return false
        val (targetUri, targetKey) = currentLyricsTarget()
        return targetUri == uri && targetKey == trackKey
    }

    private fun nextLyricsForCurrentTrack(current: LyricsState, open: Boolean): LyricsState? {
        val (uri, trackKey) = currentLyricsTarget()
        if (current.uri == uri && current.trackKey == trackKey) return null
        if (uri.isEmpty()) {
            val reason = if (displayedTrack != null) "no_uri" else "no_track"
            return LyricsState(
                uri = "",
                trackKey = trackKey,
                status = LyricsStatus.Unavailable,
                reason = reason,
            )
        }
        return if (open) {
            LyricsState(uri = uri, trackKey = trackKey, status = LyricsStatus.Loading)
        } else {
            LyricsState(uri = uri, trackKey = trackKey, status = LyricsStatus.Idle)
        }
    }

    private fun startLyricsLoad(uri: String, trackKey: String) {
        cancelLyricsJob()
        _ui.update { state ->
            state.copy(
                lyrics = LyricsState(
                    uri = uri,
                    trackKey = trackKey,
                    status = LyricsStatus.Loading,
                ),
            )
        }
        launchLyricsLoad(uri, trackKey)
    }

    private fun launchLyricsLoad(uri: String, trackKey: String) {
        val seq = lyricsRequestSeq
        lyricsJob = scope.launch {
            try {
                val response = withContext(ioDispatcher) { apiOrThrow().getLyrics(uri) }
                if (!isLyricsRequestCurrent(seq, uri, trackKey)) return@launch
                val next = if (response.available) {
                    LyricsState(
                        uri = uri,
                        trackKey = trackKey,
                        status = LyricsStatus.Ready,
                        synced = response.synced,
                        lines = response.lines,
                    )
                } else {
                    LyricsState(
                        uri = uri,
                        trackKey = trackKey,
                        status = LyricsStatus.Unavailable,
                        reason = response.reason ?: "unavailable",
                    )
                }
                _ui.update { state ->
                    if (state.lyrics.uri == uri && state.lyrics.trackKey == trackKey) {
                        state.copy(lyrics = next)
                    } else {
                        state
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 401) {
                    // ApiClient's unauthorized callback handles the session.
                    // Close/reset lyrics immediately too so no loading overlay
                    // can survive into the login transition.
                    cancelLyricsJob()
                    _ui.update { state ->
                        state.copy(lyricsOpen = false, lyrics = LyricsState())
                    }
                    return@launch
                }
                if (!isLyricsRequestCurrent(seq, uri, trackKey)) return@launch
                val next = when (e.status) {
                    404, 405, 501 -> LyricsState(
                        uri = uri,
                        trackKey = trackKey,
                        status = LyricsStatus.Unavailable,
                        reason = "unsupported",
                    )
                    429 -> LyricsState(
                        uri = uri,
                        trackKey = trackKey,
                        status = LyricsStatus.Failed,
                        reason = "rate_limited",
                    )
                    504 -> LyricsState(
                        uri = uri,
                        trackKey = trackKey,
                        status = LyricsStatus.Failed,
                        reason = "timeout",
                    )
                    else -> LyricsState(
                        uri = uri,
                        trackKey = trackKey,
                        status = LyricsStatus.Failed,
                        reason = "failed",
                    )
                }
                _ui.update { state ->
                    if (state.lyrics.uri == uri && state.lyrics.trackKey == trackKey) {
                        state.copy(lyrics = next)
                    } else {
                        state
                    }
                }
            } catch (e: Exception) {
                if (!isLyricsRequestCurrent(seq, uri, trackKey)) return@launch
                _ui.update { state ->
                    if (state.lyrics.uri == uri && state.lyrics.trackKey == trackKey) {
                        state.copy(
                            lyrics = LyricsState(
                                uri = uri,
                                trackKey = trackKey,
                                status = LyricsStatus.Failed,
                                reason = "failed",
                            ),
                        )
                    } else {
                        state
                    }
                }
            }
        }
    }

    fun openLyrics() {
        if (_ui.value.auth != AuthState.Main) return
        val (uri, trackKey) = currentLyricsTarget()
        val current = _ui.value.lyrics
        if (uri.isEmpty()) {
            cancelLyricsJob()
            val reason = if (displayedTrack != null) "no_uri" else "no_track"
            _ui.update { state ->
                state.copy(
                    lyricsOpen = true,
                    lyrics = LyricsState(
                        uri = "",
                        trackKey = trackKey,
                        status = LyricsStatus.Unavailable,
                        reason = reason,
                    ),
                )
            }
            return
        }
        if (current.uri == uri && current.trackKey == trackKey &&
            current.status != LyricsStatus.Idle && current.status != LyricsStatus.Failed
        ) {
            _ui.update { it.copy(lyricsOpen = true) }
            return
        }
        _ui.update { it.copy(lyricsOpen = true) }
        startLyricsLoad(uri, trackKey)
    }

    fun closeLyrics() {
        if (!_ui.value.lyricsOpen) return
        _ui.update { it.copy(lyricsOpen = false) }
    }

    fun retryLyrics() {
        if (_ui.value.auth != AuthState.Main) return
        val (uri, trackKey) = currentLyricsTarget()
        if (uri.isEmpty()) {
            cancelLyricsJob()
            val reason = if (displayedTrack != null) "no_uri" else "no_track"
            _ui.update { state ->
                state.copy(
                    lyrics = LyricsState(
                        uri = "",
                        trackKey = trackKey,
                        status = LyricsStatus.Unavailable,
                        reason = reason,
                    ),
                )
            }
            return
        }
        startLyricsLoad(uri, trackKey)
    }

    /**
     * Cycle repeat none -> context/all -> track/one -> none. An expected mode
     * rejects stale notification/widget clicks. Unavailable repeat capability
     * never sends a command.
     */
    fun cycleRepeat(expectedMode: String? = null): Boolean {
        noteUserActivity()
        val ui = _ui.value
        if (ui.auth != AuthState.Main || busy) return false
        ui.state ?: return false
        if (ui.superseded || ui.transportDisabled) return false
        if (ui.capabilities.repeat != true) {
            if (expectedMode == null) {
                showBanner("Repeat is not available for this player.", isError = false)
            }
            return false
        }
        if (expectedMode != null && expectedMode != ui.repeatMode) return false
        val next = nextRepeatMode(ui.repeatMode)
        return sendMutation("Repeat") { it.setRepeat(next) }
    }

    /** Sets a specific Spotify repeat mode when the player supports mutations. */
    fun setRepeatMode(mode: String): Boolean {
        noteUserActivity()
        if (mode !in REPEAT_MODES) return false
        val ui = _ui.value
        if (ui.auth != AuthState.Main || busy) return false
        ui.state ?: return false
        if (ui.superseded || ui.transportDisabled) return false
        if (ui.capabilities.repeat != true) {
            showBanner("Repeat is not available for this player.", isError = false)
            return false
        }
        if (ui.repeatMode == mode) return true
        return sendMutation("Repeat") { it.setRepeat(mode) }
    }

    /** Entry point for validated widget PendingIntent actions. */
    fun handleWidgetAction(
        action: String,
        expectedTrackKey: String? = null,
        expectedUri: String? = null,
        expectedLiked: Boolean? = null,
        expectedRepeatMode: String? = null,
        expectedPlaying: Boolean? = null,
    ): Boolean {
        val ui = _ui.value
        if (ui.auth != AuthState.Main) return false
        noteUserActivity()
        return when (action) {
            WidgetAction.PLAY_PAUSE -> {
                if (expectedTrackKey == null || expectedPlaying == null) return false
                if (!widgetCanTogglePlay(ui)) return false
                if (widgetSnapshotOf(ui).trackKey != expectedTrackKey) return false
                if (ui.isPlaying != expectedPlaying) return false
                togglePlay()
                true
            }
            WidgetAction.LIKE -> {
                if (expectedTrackKey == null || expectedUri == null || expectedLiked == null) {
                    return false
                }
                if (!widgetCanToggleLike(ui)) return false
                if (widgetSnapshotOf(ui).trackKey != expectedTrackKey) return false
                toggleLike(
                    expectedTrackKey = expectedTrackKey,
                    expectedUri = expectedUri,
                    expectedLiked = expectedLiked,
                )
            }
            WidgetAction.REPEAT -> {
                if (expectedRepeatMode == null) return false
                cycleRepeat(expectedMode = expectedRepeatMode)
            }
            else -> false
        }
    }

    fun seekTo(positionMs: Long) {
        noteUserActivity()
        if (_ui.value.busy) return
        val duration = durationOf(_ui.value.state)
        var target = max(0L, positionMs)
        if (duration > 0) target = min(duration, target)
        if (_ui.value.sleepTimerMode == "end") sleepTimerSeekTarget = target
        if (!sendMutation("Seek") { it.seek(target) }) sleepTimerSeekTarget = null
    }

    private fun sendMutation(label: String, call: suspend (ApiClient) -> StatePayload): Boolean {
        if (busy) return false
        setBusy(true)
        scope.launch {
            try {
                val data = withContext(ioDispatcher) { call(apiOrThrow()) }
                applyState(data)
                if (data.reconciled == false) {
                    showBanner("$label was not confirmed by Spotify.", isError = true)
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 409 &&
                    e.message?.contains("superseded", ignoreCase = true) == true
                ) {
                    handleSuperseded(e.listener?.listenerId)
                } else {
                    handleCommandError(e, label)
                }
            } finally {
                if (label == "Seek") sleepTimerSeekTarget = null
                setBusy(false)
            }
        }
        return true
    }

    fun previewVolume(percent: Int) {
        val clamped = percent.coerceIn(0, 100)
        volumePreview = clamped
        _ui.update { it.copy(volumePreview = clamped) }
    }

    fun commitVolume(percent: Int) {
        noteUserActivity()
        val clamped = percent.coerceIn(0, 100)
        volumeTarget = clamped
        volumePreview = clamped
        if (clamped > 0) lastVolumePercent = clamped
        _ui.update { it.copy(volumePreview = clamped) }
        if (volumeJob?.isActive == true) return
        volumeJob = scope.launch {
            try {
                while (true) {
                    val target = volumeTarget ?: break
                    volumeTarget = null
                    try {
                        val data = withContext(ioDispatcher) { apiOrThrow().setVolume(target / 100.0) }
                        if (volumeTarget == null) {
                            volumePreview = null
                        }
                        applyState(data)
                        if (volumeTarget == null) {
                            _ui.update { it.copy(volumePreview = null, volumePercent = target) }
                        }
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        if (volumeTarget == null) {
                            volumePreview = null
                            _ui.update { it.copy(volumePreview = null) }
                        }
                        handleCommandError(e, "Volume")
                    }
                }
            } finally {
                volumeJob = null
                if (volumeTarget != null && !busy) {
                    // A target queued at the very end is picked up by the next
                    // commit call; state still shows the preview.
                }
            }
        }
    }

    fun toggleMute() {
        noteUserActivity()
        val current = _ui.value.effectiveVolumePercent
        if (current > 0) {
            lastVolumePercent = current
            commitVolume(0)
        } else {
            commitVolume(if (lastVolumePercent > 0) lastVolumePercent else 50)
        }
    }

    fun startSpotify() {
        noteUserActivity()
        if (lifecycleBusy) return
        lifecycleBusy = true
        _ui.update { it.copy(lifecycleBusy = true) }
        showBanner("Starting Spotify. This can take a few seconds; tap Play when it is ready.", isError = false)
        scope.launch {
            try {
                val status = withContext(ioDispatcher) { apiOrThrow().startLifecycle() }
                applyLifecycle(status)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                handleLifecycleError(e, "Start")
            } finally {
                lifecycleBusy = false
                _ui.update { it.copy(lifecycleBusy = false) }
            }
        }
    }

    fun stopSpotify() {
        noteUserActivity()
        if (_ui.value.sessionRole != SessionRole.Primary) {
            showBanner("Stopping Spotify requires the primary control session.", isError = true)
            return
        }
        if (lifecycleBusy) return
        lifecycleBusy = true
        _ui.update { it.copy(lifecycleBusy = true) }
        showBanner("Stopping Spotify\u2026", isError = false)
        scope.launch {
            try {
                val status = withContext(ioDispatcher) { apiOrThrow().stopLifecycle() }
                applyLifecycle(status)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                handleLifecycleError(e, "Stop")
            } finally {
                lifecycleBusy = false
                _ui.update { it.copy(lifecycleBusy = false) }
            }
        }
    }

    private fun applyLifecycle(status: LifecycleStatus) {
        if (status.state.isNullOrBlank()) return
        _ui.update { current ->
            val old = current.state ?: return@update current
            val updated = old.copy(lifecycle = status)
            val playback = resolvePlayback(updated)
            val (kind, label) = connectionForPlayback(updated, playback)
            current.copy(
                state = updated,
                playback = playback,
                connectionKind = kind,
                connectionText = label,
                loginRequired = playback == "login_required",
            )
        }
        lastServerState = _ui.value.state
    }

    private fun handleLifecycleError(error: Throwable, label: String) {
        if (error is ApiException) {
            if (error.status == 401) return
            error.lifecycle?.let { applyLifecycle(it) }
            val text = when (error.status) {
                503 -> "Spotify lifecycle is unavailable. Check the lifecycle agent."
                429 -> "Too many commands. Wait a moment."
                else -> "$label failed: ${error.message ?: "unknown error"}"
            }
            showBanner(text, isError = true)
        } else {
            showBanner("$label failed: ${error.message ?: "connection problem"}", isError = true)
        }
    }

    private fun handleCommandError(error: Throwable, label: String) {
        if (error is ApiException) {
            if (error.status == 401) return
            if (error.status == 409 && error.message?.contains("superseded", ignoreCase = true) == true) {
                handleSuperseded(error.listener?.listenerId)
                return
            }
            if (error.status == 409 && error.message?.contains("stale intent", ignoreCase = true) == true) {
                showBanner("Playback state changed. Refreshing\u2026", isError = false)
                if (error.state != null) applyState(error.state) else refreshState()
                return
            }
            if (error.status == 409 && error.message?.contains("busy", ignoreCase = true) == true) {
                showListenerBusy(playAfterTakeover = false, listener = error.listener)
                return
            }
            if (error.state != null) applyState(error.state)
            val text = when (error.status) {
                409 -> "$label is not available for this item."
                503 -> "Spotify is unavailable right now."
                429 -> "Too many commands. Wait a moment."
                504 -> "$label timed out."
                else -> "$label failed: ${error.message ?: "unknown error"}"
            }
            showBanner(text, isError = true)
        } else {
            showBanner("$label failed: ${error.message ?: "connection problem"}", isError = true)
        }
    }

    // ---- audio engine, recovery and lockscreen bridge ----------------------

    fun attachPlaybackEngine(engine: PlaybackEngine?) {
        this.engine = engine
        if (engine == null) return
        val pending = pendingStreamStart
        if (pending != null) {
            pendingStreamStart = null
            engine.playStream(pending.url, pending.title, pending.artist, pending.album, pending.artworkUrl)
        }
    }

    fun streamingClient(): OkHttpClient = api?.streamingClient() ?: fallbackStreamClient

    internal fun serverBaseUrl(): String? = baseUrl

    fun onEnginePlaying() {
        if (!audioWanted || pendingPauseVersion != null || superseded) {
            engine?.stopLocal()
            return
        }
        if (activeTransport == PlaybackTransport.WebRtc) {
            if (!leaseMatchesWebRtc()) {
                handleWebRtcLeaseRotationIfNeeded()
                return
            }
            // Ignore duplicate/late callbacks after pause, rotation or fallback
            // unless a current WebRTC start/resume is waiting for media progress.
            if (!audioStarting || webRtcConnectDeferred == null) return
            webRtcBudget.recordSuccess()
            webRtcSessionPaused = false
            val connected = webRtcConnectDeferred
            webRtcConnectDeferred = null
            connected?.complete(Unit)
        } else if (!audioStarting) {
            return
        }
        streamStartJob?.cancel()
        streamStartJob = null
        audioLive = true
        audioStarting = false
        audioInterrupted = false
        needsExplicitPlay = false
        recoveryAttempts = 0
        recoveryEpisodeStart = 0L
        frozenPositionMs = null
        if (activeTransport == PlaybackTransport.WebRtc && autoFallbackActive) {
            autoRecoveryVerifying = true
            startWebRtcRecoveryVerify()
        } else {
            cancelWebRtcRecoveryVerify()
        }
        _ui.update {
            it.copy(
                audioState = "Audio live",
                audioTone = AudioTone.Live,
                autoRecoveryVerifying = autoRecoveryVerifying,
                webRtcTrouble = webRtcTrouble,
                webRtcTroubleReason = webRtcTroubleReason,
                transportFallbackReason = if (autoFallbackActive) autoFallbackReasonText else "",
            )
        }
    }

    fun onEngineError(message: String) {
        if (activeTransport == PlaybackTransport.WebRtc) {
            if (audioStarting && !audioLive) {
                val attemptId = webRtcAttemptSeq
                if (isCurrentWebRtcAttempt(attemptId)) {
                    fallbackFromWebRtc(
                        attemptId,
                        recovery = false,
                        reason = "WebRTC couldn't connect",
                    )
                }
                // Stale WebRTC error after the attempt was invalidated is ignored.
                return
            } else if (audioLive) {
                when (transportPreference) {
                    PlaybackTransportPreference.WebRtc -> {
                        markExplicitWebRtcTrouble("WebRTC connection lost", announce = true)
                    }
                    PlaybackTransportPreference.Auto -> {
                        markAutoFallback("WebRTC connection lost")
                        announceAutoFallback("WebRTC connection lost")
                    }
                    PlaybackTransportPreference.Http -> Unit
                }
            }
        }
        handleAudioInterruption("media error")
    }

    /**
     * Live WebRTC statistics callback from the playback session. Interval
     * deltas drive sustained-degradation fallback in Auto (or a Switch to HTTP
     * offer in explicit WebRTC); a healthy full window is required before Auto
     * recovery is declared.
     */
    fun onWebRtcStats(sample: WebRtcRtpStats) {
        val ui = _ui.value
        if (ui.auth != AuthState.Main || activeTransport != PlaybackTransport.WebRtc) return
        if (!audioWanted || pendingPauseVersion != null || superseded || webRtcSessionPaused) return
        if (!audioLive && !audioStarting) return
        val now = elapsed()
        val window = if (audioLive) {
            webRtcQualityMonitor.add(sample, now)
        } else {
            WebRtcQualityWindow()
        }
        _ui.update {
            it.copy(
                webRtcStats = WebRtcStatsUi(
                    sample = sample,
                    window = window,
                    observedAtElapsedMs = now,
                    live = audioLive,
                ),
                webRtcStatsPaused = false,
                autoRecoveryVerifying = autoRecoveryVerifying,
            )
        }
        if (!audioLive) return
        if (window.degraded) {
            handleWebRtcDegradation(window)
            return
        }
        if (window.healthy) {
            if (autoFallbackActive && autoRecoveryVerifying) {
                completeAutoRecovery()
            } else if (transportPreference == PlaybackTransportPreference.WebRtc && webRtcTrouble) {
                clearExplicitWebRtcTrouble(announce = true)
            }
        }
    }

    private fun handleWebRtcDegradation(window: WebRtcQualityWindow) {
        val reason = "WebRTC audio degraded (${window.degradeReason})"
        when (transportPreference) {
            PlaybackTransportPreference.Auto -> {
                if (autoFallbackActive && activeTransport == PlaybackTransport.Http) return
                markAutoFallback(reason)
                announceAutoFallback(reason)
                switchToHttpAfterWebRtcDegradation()
            }
            PlaybackTransportPreference.WebRtc -> {
                markExplicitWebRtcTrouble(reason, announce = true)
            }
            PlaybackTransportPreference.Http -> Unit
        }
    }

    private fun switchToHttpAfterWebRtcDegradation() {
        webRtcAttemptSeq += 1L
        val job = webRtcStartJob
        webRtcStartJob = null
        job?.cancel()
        val connected = webRtcConnectDeferred
        webRtcConnectDeferred = null
        connected?.cancel()
        webRtcSessionPaused = false
        engine?.stopWebRtc()
        clearWebRtcLeaseTracking()
        audioStarting = false
        audioLive = false
        engineTrackKey = ""
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
        if (!audioWanted || pendingPauseVersion != null || superseded) {
            setTransport(PlaybackTransport.None, fallback = false)
            return
        }
        val currentLease = lease
        val currentBase = baseUrl
        if (currentLease == null || currentBase == null) {
            setTransport(PlaybackTransport.None, fallback = false)
            return
        }
        startHttpInternal(
            recovery = false,
            currentBase = currentBase,
            currentLease = currentLease,
            info = currentTrackInfo(),
        )
    }

    fun onEngineEnded() {
        handleAudioInterruption("ended")
    }

    fun currentPositionMs(): Long {
        val ui = _ui.value
        val duration = durationOf(ui.state)
        val pos: Long = when {
            audioInterrupted && frozenPositionMs != null -> frozenPositionMs!!
            pendingPauseVersion != null -> anchorPositionMs
            (ui.state?.playing == true || audioLive) ->
                interpolatedPositionMs(anchorPositionMs, anchorAtElapsed, elapsed(), true, duration)
            else -> anchorPositionMs
        }
        return if (duration > 0) clamp(pos, 0L, duration) else max(0L, pos)
    }

    private fun currentTrackInfo(): TrackPlaybackInfo {
        val track = displayedTrack ?: _ui.value.state?.track
        return TrackPlaybackInfo(
            title = track?.title?.takeIf { it.isNotBlank() } ?: "Remote Audio",
            artist = track?.artist.orEmpty(),
            album = track?.album.orEmpty(),
            artworkUrl = track?.artworkUrl.orEmpty(),
            durationMs = durationOf(_ui.value.state),
        )
    }

    private fun invalidateWebRtcAttempt() {
        webRtcAttemptSeq += 1L
        val job = webRtcStartJob
        webRtcStartJob = null
        job?.cancel()
        val connected = webRtcConnectDeferred
        webRtcConnectDeferred = null
        connected?.cancel()
    }

    private fun isCurrentWebRtcAttempt(attemptId: Long): Boolean =
        attemptId == webRtcAttemptSeq &&
            activeTransport == PlaybackTransport.WebRtc &&
            audioStarting && !audioLive && audioWanted &&
            pendingPauseVersion == null && !superseded

    private fun leaseStillCurrent(expected: StoredLease): Boolean {
        val current = lease ?: return false
        return current.leaseId == expected.leaseId && current.generation == expected.generation
    }

    private fun leaseMatchesWebRtc(): Boolean {
        val current = lease ?: return false
        return current.leaseId == webRtcLeaseId && current.generation == webRtcLeaseGeneration
    }

    private fun clearWebRtcLeaseTracking() {
        webRtcLeaseId = ""
        webRtcLeaseGeneration = 0L
    }

    private fun handleWebRtcLeaseRotationIfNeeded() {
        if (activeTransport != PlaybackTransport.WebRtc) return
        val current = lease
        if (current != null &&
            current.leaseId == webRtcLeaseId &&
            current.generation == webRtcLeaseGeneration
        ) {
            return
        }
        val shouldRestart = audioWanted && pendingPauseVersion == null && !superseded && current != null
        invalidateWebRtcAttempt()
        webRtcSessionPaused = false
        engine?.stopWebRtc()
        audioStarting = false
        audioLive = false
        engineTrackKey = ""
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
        clearWebRtcLeaseTracking()
        setTransport(PlaybackTransport.None, fallback = false)
        if (shouldRestart) {
            startAudioInternal(recovery = false)
        }
    }

    private fun handleWebRtcLeaseConflict(attemptId: Long) {
        if (!isCurrentWebRtcAttempt(attemptId)) return
        webRtcAttemptSeq += 1L
        webRtcStartJob = null
        val connected = webRtcConnectDeferred
        webRtcConnectDeferred = null
        connected?.cancel()
        webRtcSessionPaused = false
        webRtcBudget.recordFailure(elapsed())
        engine?.stopWebRtc()
        clearWebRtcLeaseTracking()
        clearWebRtcStatsAndPolicy()
        audioStarting = false
        audioLive = false
        audioWanted = false
        needsExplicitPlay = true
        recoveryEpisodeStart = 0L
        cancelRecovery()
        engineTrackKey = ""
        setTransport(PlaybackTransport.None, fallback = false)
        clearLease()
        lastListenerOwnerId = ""
        showListenerBusy(playAfterTakeover = false, listener = null)
        _ui.update {
            it.copy(
                audioState = "Listener lease changed. Press play or take over.",
                audioTone = AudioTone.Error,
            )
        }
        refreshState()
    }

    private fun abortWebRtcAttemptForUnauthorized(attemptId: Long) {
        if (attemptId != webRtcAttemptSeq) return
        webRtcAttemptSeq += 1L
        webRtcStartJob = null
        val connected = webRtcConnectDeferred
        webRtcConnectDeferred = null
        connected?.cancel()
        webRtcSessionPaused = false
        engine?.stopWebRtc()
        clearWebRtcLeaseTracking()
        clearWebRtcStatsAndPolicy()
        audioStarting = false
        audioLive = false
        audioWanted = false
        needsExplicitPlay = true
        cancelRecovery()
        engineTrackKey = ""
        setTransport(PlaybackTransport.None, fallback = false)
        clearLease()
    }

    private fun setTransport(active: PlaybackTransport, fallback: Boolean) {
        val keepStats = active == PlaybackTransport.WebRtc
        _ui.update {
            it.copy(
                transportPreference = transportPreference,
                activeTransport = active,
                transportFallback = fallback,
                transportFallbackReason = if (autoFallbackActive) autoFallbackReasonText else "",
                autoRecoveryVerifying = autoRecoveryVerifying,
                webRtcTrouble = webRtcTrouble,
                webRtcTroubleReason = webRtcTroubleReason,
                webRtcStats = if (keepStats) it.webRtcStats else null,
                webRtcStatsPaused = if (keepStats) it.webRtcStatsPaused else false,
            )
        }
    }

    private fun cancelWebRtcRecoveryVerify() {
        webRtcRecoveryVerifyJob?.cancel()
        webRtcRecoveryVerifyJob = null
    }

    private fun startWebRtcRecoveryVerify() {
        cancelWebRtcRecoveryVerify()
        if (transportPreference != PlaybackTransportPreference.Auto || !autoFallbackActive) return
        webRtcRecoveryVerifyJob = scope.launch {
            delay(WEBRTC_RECOVERY_VERIFY_TIMEOUT_MS)
            webRtcRecoveryVerifyJob = null
            if (transportPreference == PlaybackTransportPreference.Auto &&
                autoFallbackActive && autoRecoveryVerifying &&
                activeTransport == PlaybackTransport.WebRtc && audioLive &&
                audioWanted && pendingPauseVersion == null && !superseded
            ) {
                val reason = "WebRTC recovery not confirmed (quality stats missing)"
                markAutoFallback(reason)
                announceAutoFallback(reason)
                switchToHttpAfterWebRtcDegradation()
            }
        }
    }

    private fun resetWebRtcTransportPolicy() {
        webRtcBudget.reset()
        webRtcQualityMonitor.reset()
        autoFallbackActive = false
        autoFallbackReasonText = ""
        autoRetryNotBeforeElapsed = 0L
        autoFallbackCount = 0
        verifiedNetworkChange = false
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        webRtcTrouble = false
        webRtcTroubleReason = ""
    }

    private fun clearWebRtcStatsAndPolicy() {
        resetWebRtcTransportPolicy()
        _ui.update {
            it.copy(
                webRtcStats = null,
                webRtcStatsPaused = false,
                transportPreference = transportPreference,
                transportFallback = false,
                transportFallbackReason = "",
                autoRecoveryVerifying = false,
                webRtcTrouble = false,
                webRtcTroubleReason = "",
            )
        }
    }

    private fun markAutoFallback(reason: String) {
        val now = elapsed()
        autoFallbackActive = true
        autoFallbackReasonText = reason.take(96)
        autoFallbackCount += 1
        val multiplier = 1L shl (autoFallbackCount - 1).coerceIn(0, 3)
        val cooldown = min(WEBRTC_FALLBACK_COOLDOWN_MS * multiplier, WEBRTC_FALLBACK_MAX_COOLDOWN_MS)
        autoRetryNotBeforeElapsed = now + cooldown
        verifiedNetworkChange = false
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        webRtcBudget.recordFailure(now)
    }

    private fun announceAutoFallback(reason: String) {
        showBanner(
            "Switched to HTTP: ${reason.take(96)}. Will retry WebRTC after cooldown.",
            isError = false,
        )
    }

    private fun markExplicitWebRtcTrouble(reason: String, announce: Boolean) {
        if (transportPreference != PlaybackTransportPreference.WebRtc) return
        val text = reason.take(120)
        val wasTrouble = webRtcTrouble
        webRtcTrouble = true
        webRtcTroubleReason = text
        _ui.update {
            it.copy(
                webRtcTrouble = true,
                webRtcTroubleReason = text,
                transportPreference = transportPreference,
            )
        }
        if (announce && !wasTrouble) {
            showBanner("$text. Switch to HTTP if this continues.", isError = true)
        }
    }

    private fun clearExplicitWebRtcTrouble(announce: Boolean) {
        if (!webRtcTrouble) return
        webRtcTrouble = false
        webRtcTroubleReason = ""
        _ui.update {
            it.copy(
                webRtcTrouble = false,
                webRtcTroubleReason = "",
            )
        }
        if (announce) showBanner("WebRTC is healthy again.", isError = false)
    }

    private fun completeAutoRecovery() {
        autoFallbackActive = false
        autoFallbackReasonText = ""
        autoFallbackCount = 0
        autoRetryNotBeforeElapsed = 0L
        verifiedNetworkChange = false
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        webRtcBudget.recordSuccess()
        setTransport(PlaybackTransport.WebRtc, fallback = false)
        showBanner("WebRTC recovered \u2014 using WebRTC.", isError = false)
    }

    private fun enterExplicitWebRtcUnavailable(reason: String) {
        webRtcAttemptSeq += 1L
        webRtcStartJob?.cancel()
        webRtcStartJob = null
        val connected = webRtcConnectDeferred
        webRtcConnectDeferred = null
        connected?.cancel()
        webRtcSessionPaused = false
        streamStartJob?.cancel()
        streamStartJob = null
        pendingStreamStart = null
        cancelRecovery()
        audioWanted = false
        audioStarting = false
        audioLive = false
        audioInterrupted = false
        needsExplicitPlay = true
        engineTrackKey = ""
        engine?.stopWebRtc()
        clearWebRtcLeaseTracking()
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        webRtcTrouble = true
        webRtcTroubleReason = reason.take(120)
        _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
        setTransport(PlaybackTransport.None, fallback = false)
        setAudioStatus(
            "WebRTC unavailable \u2014 Switch to HTTP or press play to retry.",
            AudioTone.Error,
        )
        showBanner("WebRTC failed: ${reason.take(96)}. Switch to HTTP or try again.", isError = true)
    }

    private fun webRtcAttemptAllowed(recovery: Boolean): Boolean {
        if (!transportPreference.usesWebRtc()) return false
        if (engine?.supportsWebRtc() != true) return false
        if (!webRtcBudget.canAttempt(elapsed())) return false
        if (autoFallbackActive) {
            if (elapsed() < autoRetryNotBeforeElapsed) return false
            if (recovery && !verifiedNetworkChange) return false
        }
        return true
    }

    private suspend fun <T> awaitEngineResult(
        block: ((Result<T>) -> Unit) -> Unit,
    ): Result<T> {
        val deferred = CompletableDeferred<Result<T>>()
        try {
            block { result -> deferred.complete(result) }
        } catch (e: Exception) {
            deferred.complete(Result.failure(e))
        }
        return deferred.await()
    }

    private fun startAudioInternal(recovery: Boolean) {
        if (!audioWanted || pendingPauseVersion != null || superseded) return
        val currentLease = lease ?: return
        val currentBase = baseUrl ?: return
        if (!recovery) {
            needsExplicitPlay = false
            audioInterrupted = false
            frozenPositionMs = null
        }
        cancelPendingRecoveryJobOnly()
        val info = currentTrackInfo()
        val metadataKey = displayedTrackKey.takeIf { it.isNotBlank() } ?: currentTrackKey

        // Resume a paused-but-connected WebRTC session without new signalling.
        // The session must deliver fresh decoded media progress before it is
        // marked live again; otherwise the bounded watchdog falls back to HTTP.
        if (transportPreference.usesWebRtc() && activeTransport == PlaybackTransport.WebRtc &&
            webRtcSessionPaused && leaseMatchesWebRtc() && engine?.supportsWebRtc() == true
        ) {
            engine?.updateWebRtcMetadata(
                info.title,
                info.artist,
                info.album,
                info.artworkUrl,
                info.durationMs,
            )
            if (engine?.resumeWebRtc() == true) {
                val attemptId = ++webRtcAttemptSeq
                webRtcStartJob?.cancel()
                val connected = CompletableDeferred<Unit>()
                val previous = webRtcConnectDeferred
                webRtcConnectDeferred = connected
                previous?.cancel()
                streamStartJob?.cancel()
                streamStartJob = null
                audioStarting = true
                audioLive = false
                engineTrackKey = metadataKey
                webRtcSessionPaused = false
                webRtcQualityMonitor.reset()
                cancelWebRtcRecoveryVerify()
                verifiedNetworkChange = false
                autoRecoveryVerifying = autoFallbackActive
                _ui.update {
                    it.copy(
                        webRtcStats = null,
                        webRtcStatsPaused = false,
                        autoRecoveryVerifying = autoRecoveryVerifying,
                    )
                }
                setTransport(PlaybackTransport.WebRtc, fallback = false)
                setAudioStatus(
                    if (recovery) "Reconnecting WebRTC\u2026" else "Connecting WebRTC\u2026",
                    if (recovery) AudioTone.Error else AudioTone.Idle,
                )
                webRtcStartJob = scope.launch {
                    val ok = withTimeoutOrNull(WEBRTC_START_TIMEOUT_MS) {
                        connected.await()
                        true
                    }
                    if (ok != true) {
                        fallbackFromWebRtc(
                            attemptId,
                            recovery,
                            cancelActiveJob = false,
                            reason = "WebRTC resume timed out",
                        )
                    }
                }
                return
            }
            webRtcSessionPaused = false
            if (transportPreference == PlaybackTransportPreference.WebRtc) {
                enterExplicitWebRtcUnavailable("WebRTC couldn't resume")
                return
            }
            markAutoFallback("WebRTC couldn't resume")
            announceAutoFallback("WebRTC couldn't resume")
            engine?.stopWebRtc()
            clearWebRtcLeaseTracking()
            webRtcQualityMonitor.reset()
            _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
            setTransport(PlaybackTransport.None, fallback = false)
        }
        if (activeTransport == PlaybackTransport.None) {
            webRtcSessionPaused = false
        }

        if (webRtcAttemptAllowed(recovery)) {
            startWebRtcInternal(recovery, currentLease, info)
            return
        }
        if (transportPreference == PlaybackTransportPreference.WebRtc) {
            val reason = when {
                engine?.supportsWebRtc() != true -> "WebRTC is unavailable on this device"
                !webRtcBudget.canAttempt(elapsed()) -> "WebRTC retry limit reached"
                else -> "WebRTC is not ready yet"
            }
            enterExplicitWebRtcUnavailable(reason)
            return
        }
        startHttpInternal(recovery, currentBase, currentLease, info)
    }

    private fun startHttpInternal(
        recovery: Boolean,
        currentBase: String,
        currentLease: StoredLease,
        info: TrackPlaybackInfo,
    ) {
        invalidateWebRtcAttempt()
        webRtcSessionPaused = false
        clearWebRtcLeaseTracking()
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        _ui.update {
            it.copy(
                webRtcStats = null,
                webRtcStatsPaused = false,
                autoRecoveryVerifying = false,
            )
        }
        val url = streamUrl(
            baseUrl = currentBase,
            leaseId = currentLease.leaseId,
            generation = currentLease.generation,
            streamPath = currentLease.streamPath,
            nowMs = clock(),
        )
        audioStarting = true
        audioLive = false
        engineTrackKey = displayedTrackKey.takeIf { it.isNotBlank() } ?: currentTrackKey
        setTransport(
            PlaybackTransport.Http,
            fallback = transportPreference == PlaybackTransportPreference.Auto && autoFallbackActive,
        )
        val currentEngine = engine
        if (currentEngine != null) {
            pendingStreamStart = null
            currentEngine.playStream(url, info.title, info.artist, info.album, info.artworkUrl)
        } else {
            pendingStreamStart = PendingStreamStart(url, info.title, info.artist, info.album, info.artworkUrl)
        }
        setAudioStatus(
            if (recovery) "Audio interrupted \u2014 reconnecting\u2026" else "Connecting audio\u2026",
            if (recovery) AudioTone.Error else AudioTone.Idle,
        )
        streamStartJob?.cancel()
        streamStartJob = scope.launch {
            delay(12_000L)
            if (audioStarting && audioWanted && !audioLive && !superseded) {
                handleAudioInterruption("stream start timeout")
            }
        }
    }

    private fun startWebRtcInternal(
        recovery: Boolean,
        currentLease: StoredLease,
        info: TrackPlaybackInfo,
    ) {
        val attemptId = ++webRtcAttemptSeq
        webRtcStartJob?.cancel()
        webRtcStartJob = null
        val connected = CompletableDeferred<Unit>()
        val previous = webRtcConnectDeferred
        webRtcConnectDeferred = connected
        previous?.cancel()
        webRtcSessionPaused = false
        webRtcLeaseId = currentLease.leaseId
        webRtcLeaseGeneration = currentLease.generation
        webRtcBudget.recordAttempt(elapsed())
        webRtcQualityMonitor.reset()
        cancelWebRtcRecoveryVerify()
        verifiedNetworkChange = false
        autoRecoveryVerifying = autoFallbackActive
        streamStartJob?.cancel()
        streamStartJob = null
        audioStarting = true
        audioLive = false
        engineTrackKey = displayedTrackKey.takeIf { it.isNotBlank() } ?: currentTrackKey
        _ui.update {
            it.copy(
                webRtcStats = null,
                webRtcStatsPaused = false,
                autoRecoveryVerifying = autoRecoveryVerifying,
            )
        }
        setTransport(PlaybackTransport.WebRtc, fallback = false)
        setAudioStatus(
            if (recovery) "Reconnecting WebRTC\u2026" else "Connecting WebRTC\u2026",
            if (recovery) AudioTone.Error else AudioTone.Idle,
        )
        val leaseForStart = currentLease
        webRtcStartJob = scope.launch {
            val outcome = withTimeoutOrNull(WEBRTC_START_TIMEOUT_MS) {
                try {
                    val client = apiOrThrow()
                    val status = withContext(ioDispatcher) { client.getWebRtcStatus() }
                    if (!status.enabled) {
                        return@withTimeoutOrNull WebRtcStartOutcome.Disabled
                    }
                    if (!isCurrentWebRtcAttempt(attemptId) ||
                        !leaseStillCurrent(leaseForStart)
                    ) {
                        return@withTimeoutOrNull WebRtcStartOutcome.Failed
                    }
                    val currentEngine = engine ?: return@withTimeoutOrNull WebRtcStartOutcome.Failed
                    val offer = awaitEngineResult { callback ->
                        currentEngine.prepareWebRtcOffer(
                            info.title,
                            info.artist,
                            info.album,
                            info.artworkUrl,
                            info.durationMs,
                            callback,
                        )
                    }
                    if (offer.isFailure || !isCurrentWebRtcAttempt(attemptId) ||
                        !leaseStillCurrent(leaseForStart)
                    ) {
                        return@withTimeoutOrNull WebRtcStartOutcome.Failed
                    }
                    if (!isReceiveOnlyAudioOffer(offer.getOrThrow())) {
                        return@withTimeoutOrNull WebRtcStartOutcome.Failed
                    }
                    val answer = withContext(ioDispatcher) { client.postWebRtcOffer(offer.getOrThrow()) }
                    if (!isCurrentWebRtcAttempt(attemptId) || !leaseStillCurrent(leaseForStart)) {
                        return@withTimeoutOrNull WebRtcStartOutcome.Failed
                    }
                    val applied = awaitEngineResult { callback ->
                        currentEngine.setWebRtcAnswer(answer.sdp, callback)
                    }
                    if (applied.isFailure || !isCurrentWebRtcAttempt(attemptId) ||
                        !leaseStillCurrent(leaseForStart)
                    ) {
                        return@withTimeoutOrNull WebRtcStartOutcome.Failed
                    }
                    connected.await()
                    WebRtcStartOutcome.Live
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiException) {
                    when (e.status) {
                        401 -> WebRtcStartOutcome.Unauthorized
                        409 -> WebRtcStartOutcome.Conflict
                        else -> WebRtcStartOutcome.Failed
                    }
                } catch (_: Exception) {
                    WebRtcStartOutcome.Failed
                }
            } ?: WebRtcStartOutcome.Failed
            when (outcome) {
                WebRtcStartOutcome.Live -> Unit
                WebRtcStartOutcome.Failed ->
                    fallbackFromWebRtc(
                        attemptId,
                        recovery,
                        cancelActiveJob = false,
                        reason = "WebRTC couldn't start",
                    )
                WebRtcStartOutcome.Disabled ->
                    fallbackFromWebRtc(
                        attemptId,
                        recovery,
                        cancelActiveJob = false,
                        reason = "WebRTC is disabled on the server",
                    )
                WebRtcStartOutcome.Conflict -> handleWebRtcLeaseConflict(attemptId)
                WebRtcStartOutcome.Unauthorized -> abortWebRtcAttemptForUnauthorized(attemptId)
            }
        }
    }

    private fun fallbackFromWebRtc(
        attemptId: Long,
        recovery: Boolean,
        cancelActiveJob: Boolean = true,
        reason: String = "WebRTC unavailable",
    ) {
        if (!isCurrentWebRtcAttempt(attemptId)) return
        if (transportPreference == PlaybackTransportPreference.WebRtc) {
            enterExplicitWebRtcUnavailable(reason)
            return
        }
        webRtcAttemptSeq += 1L
        val job = webRtcStartJob
        webRtcStartJob = null
        val connected = webRtcConnectDeferred
        webRtcConnectDeferred = null
        if (cancelActiveJob) {
            job?.cancel()
            connected?.cancel()
        }
        webRtcSessionPaused = false
        markAutoFallback(reason)
        engine?.stopWebRtc()
        clearWebRtcLeaseTracking()
        audioStarting = false
        audioLive = false
        engineTrackKey = ""
        webRtcQualityMonitor.reset()
        _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
        if (!audioWanted || pendingPauseVersion != null || superseded) {
            setTransport(PlaybackTransport.None, fallback = false)
            return
        }
        val currentLease = lease
        val currentBase = baseUrl
        if (currentLease == null || currentBase == null) {
            setTransport(PlaybackTransport.None, fallback = false)
            return
        }
        announceAutoFallback(reason)
        startHttpInternal(recovery, currentBase, currentLease, currentTrackInfo())
    }

    private fun setAudioStatus(text: String, tone: AudioTone) {
        _ui.update { it.copy(audioState = text, audioTone = tone) }
    }

    private fun handleAudioInterruption(reason: String) {
        if (!audioWanted || pendingPauseVersion != null || superseded) return
        if (audioInterrupted && recoveryJob?.isActive == true) return
        if (!audioLive && !audioStarting && pendingStreamStart == null) return
        beginRecoveryEpisode()
        streamStartJob?.cancel()
        streamStartJob = null
        invalidateWebRtcAttempt()
        webRtcSessionPaused = false
        clearWebRtcLeaseTracking()
        if (audioLive) frozenPositionMs = currentPositionMs()
        else if (frozenPositionMs == null) frozenPositionMs = anchorPositionMs
        audioInterrupted = true
        audioLive = false
        audioStarting = false
        pendingStreamStart = null
        webRtcSessionPaused = false
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        _ui.update { it.copy(webRtcStatsPaused = false, autoRecoveryVerifying = false) }
        engine?.stopLocal()
        setTransport(PlaybackTransport.None, fallback = false)
        setAudioStatus("Audio interrupted \u2014 reconnecting\u2026", AudioTone.Error)
        scheduleRecovery()
    }

    private fun beginRecoveryEpisode() {
        if (recoveryEpisodeStart == 0L) recoveryEpisodeStart = elapsed()
    }

    private fun recoveryGapMs(): Long {
        if (recoveryEpisodeStart == 0L) return 0L
        return max(0L, elapsed() - recoveryEpisodeStart)
    }

    private fun cancelPendingRecoveryJobOnly() {
        recoveryJob?.cancel()
        recoveryJob = null
    }

    private fun cancelRecovery() {
        recoveryJob?.cancel()
        recoveryJob = null
        recoveryAttempts = 0
        recoveryEpisodeStart = 0L
    }

    private fun scheduleRecovery() {
        if (!audioWanted || pendingPauseVersion != null || superseded) return
        cancelPendingRecoveryJobOnly()
        if (!networkAvailable) return
        if (recoveryEpisodeStart != 0L && recoveryWindowKnown && recoveryGapMs() > recoveryWindowMs) {
            stopForExpired("window exhausted")
            return
        }
        val backoff = longArrayOf(1500, 2000, 3000, 4000, 5000)[min(recoveryAttempts, 4)]
        var delayMs = backoff
        if (recoveryEpisodeStart != 0L && recoveryWindowKnown) {
            val remaining = recoveryWindowMs - recoveryGapMs()
            if (remaining <= 0) {
                stopForExpired("window exhausted")
                return
            }
            val urgent = remaining < 4000
            val minSpacing = if (urgent) 1000L else 2000L
            if (urgent || recoveryAttempts > 0) {
                delayMs = max(delayMs, minSpacing)
            }
            val maxSleep = max(1000L, remaining - 500L)
            delayMs = min(delayMs, maxSleep)
        }
        recoveryJob = scope.launch {
            delay(delayMs)
            attemptRecoverySuspend()
        }
    }

    private suspend fun attemptRecoverySuspend() {
        if (!audioWanted || pendingPauseVersion != null || superseded) return
        if (!networkAvailable) return
        if (recoveryEpisodeStart != 0L && recoveryWindowKnown && recoveryGapMs() > recoveryWindowMs) {
            stopForExpired("window exhausted")
            return
        }
        val gapMs = recoveryGapMs()
        recoveryAttempts += 1
        try {
            val result = performClaim(takeover = false, gapMs = gapMs)
            if (!audioWanted || pendingPauseVersion != null || superseded) return
            if (result.state == "expired" || result.requiresExplicitPlay == true) {
                stopForExpired("requires explicit play")
                return
            }
            if (recoveryWindowKnown && recoveryGapMs() > recoveryWindowMs) {
                stopForExpired("window exhausted")
                return
            }
            if (result.resumable != true && result.playing == false) {
                stopForExpired("requires explicit play")
                return
            }
            setAudioStatus("Audio interrupted \u2014 reconnecting\u2026", AudioTone.Error)
            startAudioInternal(recovery = true)
        } catch (e: ApiException) {
            if (e.status == 401) return
            if (e.status == 409 && e.message?.contains("superseded", ignoreCase = true) == true) {
                val owner = e.listener?.listenerId
                if (owner != null && owner != listenerId) handleSuperseded(owner)
                else showListenerBusy(playAfterTakeover = false, listener = e.listener)
                return
            }
            if (e.status == 409 && e.message?.contains("busy", ignoreCase = true) == true) {
                showListenerBusy(playAfterTakeover = false, listener = e.listener)
                audioWanted = false
                needsExplicitPlay = true
                recoveryEpisodeStart = 0L
                cancelPendingRecoveryJobOnly()
                setAudioStatus("Listener is in use on another device. Press play to resume.", AudioTone.Error)
                return
            }
            if (recoveryEpisodeStart != 0L && recoveryWindowKnown && recoveryGapMs() >= recoveryWindowMs) {
                stopForExpired("window exhausted")
            } else {
                scheduleRecovery()
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (recoveryEpisodeStart != 0L && recoveryWindowKnown && recoveryGapMs() >= recoveryWindowMs) {
                stopForExpired("window exhausted")
            } else {
                scheduleRecovery()
            }
        }
    }

    private fun stopForExpired(reason: String? = null) {
        cancelRecovery()
        streamStartJob?.cancel()
        streamStartJob = null
        invalidateWebRtcAttempt()
        webRtcSessionPaused = false
        clearWebRtcLeaseTracking()
        webRtcQualityMonitor.reset()
        autoRecoveryVerifying = false
        cancelWebRtcRecoveryVerify()
        recoveryEpisodeStart = 0L
        audioWanted = false
        audioLive = false
        audioStarting = false
        audioInterrupted = true
        needsExplicitPlay = true
        pendingStreamStart = null
        engine?.stopLocal()
        _ui.update {
            it.copy(
                audioState = "Connection lost. Press play to resume.",
                audioTone = AudioTone.Error,
                webRtcStatsPaused = false,
                autoRecoveryVerifying = false,
            )
        }
        setTransport(PlaybackTransport.None, fallback = false)
    }

    private fun stopLocalAudioOnly() {
        streamStartJob?.cancel()
        streamStartJob = null
        invalidateWebRtcAttempt()
        webRtcSessionPaused = false
        clearWebRtcLeaseTracking()
        audioLive = false
        audioStarting = false
        audioInterrupted = false
        pendingStreamStart = null
        engine?.stopLocal()
        engineTrackKey = ""
        clearWebRtcStatsAndPolicy()
        setTransport(PlaybackTransport.None, fallback = false)
    }

    fun onNetworkLost() {
        networkAvailable = false
        if (_ui.value.auth != AuthState.Main) return
        if (audioWanted && pendingPauseVersion == null && !superseded && activeTransport == PlaybackTransport.WebRtc) {
            when (transportPreference) {
                PlaybackTransportPreference.Auto -> {
                    markAutoFallback("Network lost")
                    announceAutoFallback("Network lost")
                }
                PlaybackTransportPreference.WebRtc -> {
                    markExplicitWebRtcTrouble("Network lost", announce = false)
                }
                PlaybackTransportPreference.Http -> Unit
            }
        }
        if (audioWanted && pendingPauseVersion == null && !superseded) {
            handleAudioInterruption("offline")
        }
        _ui.update { it.copy(connectionKind = "disconnected", connectionText = "Offline") }
    }

    fun onNetworkAvailable() {
        networkAvailable = true
        if (_ui.value.auth != AuthState.Main) return
        if (transportPreference == PlaybackTransportPreference.Auto && autoFallbackActive) {
            // A verified network change can make Auto recovery eligible, but it
            // must never interrupt healthy HTTP playback. Retries still wait for
            // the cooldown and a safe play/track boundary (or active recovery
            // when playback was already interrupted).
            verifiedNetworkChange = true
        }
        scope.launch {
            val healthyHttp = transportPreference == PlaybackTransportPreference.Auto &&
                autoFallbackActive && audioWanted && pendingPauseVersion == null &&
                !superseded && audioLive && activeTransport == PlaybackTransport.Http
            showBanner(
                if (healthyHttp) networkHandoverBanner() else "Network restored. Reconnecting\u2026",
                isError = false,
            )
            reconnectSse()
            refreshStateSuspend(showError = false)
            retryPendingPauseIfNeeded()
            if (audioWanted && pendingPauseVersion == null && !superseded && !audioLive) {
                beginRecoveryEpisode()
                if (audioStarting) {
                    handleAudioInterruption("network restored")
                } else {
                    audioInterrupted = true
                    audioLive = false
                    audioStarting = false
                    webRtcSessionPaused = false
                    invalidateWebRtcAttempt()
                    clearWebRtcLeaseTracking()
                    webRtcQualityMonitor.reset()
                    autoRecoveryVerifying = false
                    cancelWebRtcRecoveryVerify()
                    engine?.stopLocal()
                    setTransport(PlaybackTransport.None, fallback = false)
                    setAudioStatus("Audio interrupted \u2014 reconnecting\u2026", AudioTone.Error)
                    scheduleRecovery()
                }
            }
        }
    }

    private fun networkHandoverBanner(): String {
        val waitMs = (autoRetryNotBeforeElapsed - elapsed()).coerceAtLeast(0L)
        val waitSeconds = (waitMs + 999L) / 1000L
        return if (waitSeconds > 0L) {
            "Network restored. HTTP playback continues; WebRTC will retry at the next play or track change after ${waitSeconds}s cooldown."
        } else {
            "Network restored. HTTP playback continues; WebRTC will retry at the next play or track change."
        }
    }

    // ---- navigation and discovery -----------------------------------------

    fun showTab(tab: MainTab) {
        val current = _ui.value
        val retappedSearch = tab == MainTab.Search &&
            current.activeTab == MainTab.Search &&
            !current.playerOpen &&
            current.playlist == null
        _ui.update {
            it.copy(
                activeTab = tab,
                playerOpen = false,
                lyricsOpen = false,
                searchFocusNonce = if (retappedSearch) it.searchFocusNonce + 1 else it.searchFocusNonce,
            )
        }
        when (tab) {
            MainTab.Home -> loadHome(false)
            MainTab.Search -> Unit
            MainTab.Library -> if (_ui.value.libraryTab == LibraryTab.History) loadHistory(false) else loadLibrary(false)
            MainTab.Queue -> loadQueue(false)
        }
    }

    fun openPlayer() {
        _ui.update { it.copy(playerOpen = true) }
    }

    fun closePlayer() {
        _ui.update { it.copy(playerOpen = false, lyricsOpen = false) }
    }

    // ---- settings, embedded desktop and diagnostics ------------------------

    fun openSettings() {
        if (_ui.value.auth != AuthState.Main) return
        _ui.update {
            it.copy(
                settingsOpen = true,
                playerOpen = false,
                lyricsOpen = false,
                playlist = null,
            )
        }
        refreshServerHealth()
        if (autoSync) maybeAutoCheckUpdates()
    }

    fun closeSettings() {
        _ui.update { it.copy(settingsOpen = false) }
    }

    /** Runs at most one automatic GitHub check per 24 hours when enabled. */
    fun maybeAutoCheckUpdates() {
        if (updateJob?.isActive == true) return
        if (!updateChecker.isEnabled()) {
            val disabled = updateChecker.initialState(
                serverVersion = currentServerVersion(),
                serverOffline = currentServerOffline(),
            )
            _ui.update { it.copy(update = disabled) }
            return
        }
        if (updateChecker.cacheFresh()) {
            val cached = updateChecker.initialState(
                serverVersion = currentServerVersion(),
                serverOffline = currentServerOffline(),
            )
            _ui.update { it.copy(update = cached) }
            return
        }
        requestUpdateCheck(manual = false)
    }

    /** Manual refresh for Settings; repeated requests are throttled for a minute. */
    fun checkForUpdates() {
        requestUpdateCheck(manual = true)
    }

    fun setUpdateChecksEnabled(enabled: Boolean) {
        val state = updateChecker.setEnabled(
            enabled = enabled,
            serverVersion = currentServerVersion(),
            serverOffline = currentServerOffline(),
        )
        _ui.update { it.copy(update = state) }
        if (enabled && autoSync) maybeAutoCheckUpdates()
    }

    private fun requestUpdateCheck(manual: Boolean) {
        if (!manual && !updateChecker.isEnabled()) {
            maybeAutoCheckUpdates()
            return
        }
        if (!manual && updateChecker.cacheFresh()) {
            maybeAutoCheckUpdates()
            return
        }
        if (manual && _ui.value.update.busy) return
        if (!manual && updateJob?.isActive == true) return
        _ui.update { it.copy(update = it.update.copy(busy = true, notice = null)) }
        updateJob = scope.launch {
            try {
                val result = withContext(ioDispatcher) {
                    updateChecker.check(
                        manual = manual,
                        serverVersion = currentServerVersion(),
                        serverOffline = currentServerOffline(),
                    )
                }
                if (!manual && !updateChecker.isEnabled()) {
                    val disabled = updateChecker.initialState(
                        serverVersion = currentServerVersion(),
                        serverOffline = currentServerOffline(),
                    )
                    _ui.update { it.copy(update = disabled) }
                    return@launch
                }
                var next = result.state.copy(busy = false)
                next = if (result.throttled) {
                    next.copy(
                        notice = "Update check was run recently. Try again in ${result.retryAfterSeconds} seconds.",
                    )
                } else {
                    next.copy(notice = null)
                }
                next = withServerContext(
                    next,
                    currentServerVersion(),
                    currentServerOffline(),
                )
                _ui.update { it.copy(update = next) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _ui.update {
                    it.copy(
                        update = it.update.copy(
                            busy = false,
                            state = if (it.update.state == "idle") "error" else it.update.state,
                            error = e.message ?: "Could not check for updates.",
                        ),
                    )
                }
            }
        }
    }

    private fun currentServerVersion(): String? =
        _ui.value.health?.version?.trim()?.takeIf { it.isNotEmpty() }

    private fun currentServerOffline(): Boolean =
        _ui.value.auth == AuthState.Main && _ui.value.healthError != null

    /**
     * Persisted playback transport preference.
     * Auto tries WebRTC first and falls back to HTTP automatically; HTTP only
     * never attempts WebRTC; explicit WebRTC never silently changes transport.
     */
    fun setPlaybackTransportPreference(preference: PlaybackTransportPreference) {
        if (preference == transportPreference) return
        val previous = transportPreference
        transportPreference = preference
        plainStore.putString(KEY_PLAYBACK_TRANSPORT, preference.storageValue())
        plainStore.remove(KEY_PREFER_WEBRTC)
        resetWebRtcTransportPolicy()
        if (preference.usesWebRtc()) engine?.warmUpWebRtc()
        _ui.update { current ->
            current.copy(
                transportPreference = preference,
                transportFallback = false,
                transportFallbackReason = "",
                autoRecoveryVerifying = false,
                webRtcTrouble = false,
                webRtcTroubleReason = "",
                webRtcStats = null,
                webRtcStatsPaused = false,
            )
        }
        if (preference == PlaybackTransportPreference.Http && audioWanted &&
            (activeTransport == PlaybackTransport.WebRtc ||
                (previous == PlaybackTransportPreference.WebRtc &&
                    activeTransport == PlaybackTransport.None))
        ) {
            // HTTP only (or an explicit Switch to HTTP) takes effect immediately
            // if WebRTC was playing/starting or explicitly waiting to retry.
            webRtcSessionPaused = false
            invalidateWebRtcAttempt()
            clearWebRtcLeaseTracking()
            webRtcQualityMonitor.reset()
            autoRecoveryVerifying = false
            cancelWebRtcRecoveryVerify()
            if (activeTransport == PlaybackTransport.WebRtc) {
                webRtcBudget.recordFailure(elapsed())
            }
            engine?.stopWebRtc()
            audioStarting = false
            audioLive = false
            engineTrackKey = ""
            startAudioInternal(recovery = false)
        }
    }

    /** Legacy boolean API: true maps explicit WebRTC, false maps HTTP only. */
    fun setPlaybackPreferWebRtc(enabled: Boolean) {
        setPlaybackTransportPreference(
            if (enabled) PlaybackTransportPreference.WebRtc else PlaybackTransportPreference.Http,
        )
    }

    /**
     * Explicit action offered when explicit WebRTC fails or degrades: persist
     * HTTP only, clear the offer, and resume over HTTP when playback was active.
     */
    fun switchToHttp() {
        if (_ui.value.auth != AuthState.Main) return
        val wasExplicitWebRtc = transportPreference == PlaybackTransportPreference.WebRtc
        if (transportPreference != PlaybackTransportPreference.Http) {
            setPlaybackTransportPreference(PlaybackTransportPreference.Http)
        }
        if (!wasExplicitWebRtc) return
        // Already HTTP (including a manual preference change while HTTP was
        // playing): only persist/clear the preference, never restart playback.
        if (activeTransport == PlaybackTransport.Http) return
        val currentLease = lease ?: return
        if (superseded || pendingPauseVersion != null) return
        val serverPlaying = _ui.value.state?.playing == true
        if (!audioWanted && !serverPlaying) return
        cancelRecovery()
        audioWanted = true
        audioInterrupted = false
        needsExplicitPlay = false
        frozenPositionMs = null
        startAudioInternal(recovery = false)
    }

    /** Pure read for the Now Playing Connection details dialog; never touches playback. */
    fun connectionDetails(): ConnectionDetails = buildConnectionDetails(_ui.value, elapsed())

    /**
     * Opens the embedded Spotify Desktop/noVNC viewer when the lifecycle
     * client is running. Mirrors the web SettingsView lifecycle protection.
     */
    fun openDesktop(): Boolean {
        val ui = _ui.value
        if (ui.auth != AuthState.Main || ui.desktopOpen) return false
        // Sensitive desktop access is primary-only even if the UI is bypassed.
        if (ui.sessionRole != SessionRole.Primary) return false
        if (ui.desktopBlocked) return false
        if (desktopBridgeSeed() == null) {
            showBanner("Desktop is unavailable. Check the server connection and try again.", isError = true)
            return false
        }
        _ui.update { it.copy(desktopOpen = true) }
        return true
    }

    /** Short-lived cookies for the desktop WebView bridge. Never persisted in UI state. */
    fun desktopBridgeSeed(): DesktopBridgeSeed? {
        if (_ui.value.auth != AuthState.Main) return null
        if (_ui.value.sessionRole != SessionRole.Primary) return null
        val currentBase = baseUrl ?: return null
        val normalized = normalizeUrl(currentBase).getOrNull() ?: return null
        if (!normalized.https) return null
        val jar = cookieJar ?: return null
        val session = jar.cookieValue(PersistentCookieJar.SESSION_COOKIE) ?: return null
        val csrf = jar.csrfToken()
        if (!DesktopWebPolicy.isSafeCookieValue(session) || !DesktopWebPolicy.isSafeCookieValue(csrf)) {
            return null
        }
        val desktopUrl = DesktopWebPolicy.desktopUrl(normalized)
        if (!DesktopWebPolicy.isAllowedSameHttpsOrigin(desktopUrl, normalized)) return null
        return DesktopBridgeSeed(
            base = normalized,
            desktopUrl = desktopUrl,
            sessionCookie = session,
            csrfCookie = csrf,
        )
    }

    /**
     * Keeps a copy of the WebView-issued temporary desktop cookie in the
     * encrypted jar so logout/server cleanup can explicitly stop the agent.
     */
    fun rememberDesktopCookie(rawCookieValue: String?) {
        val value = rawCookieValue?.trim().orEmpty()
        if (!DesktopWebPolicy.isSafeCookieValue(value)) return
        val ui = _ui.value
        if (ui.auth != AuthState.Main || !ui.desktopOpen) return
        val currentBase = baseUrl ?: return
        val jar = cookieJar ?: return
        val url = currentBase.toHttpUrlOrNull() ?: return
        runCatching {
            jar.importHostCookie(url, PersistentCookieJar.DESKTOP_COOKIE, value, httpOnly = true)
        }
    }

    /**
     * Closes the embedded viewer and best-effort stops the temporary desktop.
     * The optional cookie was read from the WebView before it was destroyed.
     */
    fun closeDesktop(desktopCookie: String? = null) {
        _ui.update { it.copy(desktopOpen = false) }
        val client = api
        val jar = cookieJar
        val currentBase = baseUrl
        if (_ui.value.auth != AuthState.Main || client == null || jar == null || currentBase == null) {
            jar?.removeCookie(PersistentCookieJar.DESKTOP_COOKIE)
            return
        }
        scope.launch {
            var imported: String? = null
            try {
                withContext(ioDispatcher) {
                    val candidate = desktopCookie?.trim()?.takeIf(DesktopWebPolicy::isSafeCookieValue)
                    if (candidate != null) {
                        val url = currentBase.toHttpUrlOrNull()
                        if (url != null && runCatching {
                                jar.importHostCookie(url, PersistentCookieJar.DESKTOP_COOKIE, candidate, httpOnly = true)
                            }.isSuccess
                        ) {
                            imported = candidate
                        }
                    }
                    if (jar.hasCookie(PersistentCookieJar.DESKTOP_COOKIE)) {
                        runCatching { client.stopDesktop() }
                    }
                }
            } finally {
                val current = jar.cookieValue(PersistentCookieJar.DESKTOP_COOKIE)
                if (current != null && (imported == null || current == imported)) {
                    jar.removeCookie(PersistentCookieJar.DESKTOP_COOKIE)
                }
            }
        }
    }

    /** Refreshes the unauthenticated /healthz diagnostics for the Settings screen. */
    fun refreshServerHealth() {
        val ui = _ui.value
        if (ui.auth != AuthState.Main || ui.healthBusy) return
        val client = api ?: return
        val requestServerUrl = ui.serverUrl
        _ui.update { it.copy(healthBusy = true, healthError = null) }
        scope.launch {
            try {
                val health = withContext(ioDispatcher) { client.getHealth() }
                if (_ui.value.auth != AuthState.Main || _ui.value.serverUrl != requestServerUrl) return@launch
                _ui.update {
                    it.copy(
                        health = health,
                        healthBusy = false,
                        healthError = null,
                        healthCheckedAt = clock(),
                        update = withServerContext(it.update, health.version, false),
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (_ui.value.auth != AuthState.Main || _ui.value.serverUrl != requestServerUrl) return@launch
                val message = when (e) {
                    is ApiException -> when (e.status) {
                        429 -> "The server is busy. Try again shortly."
                        else -> e.message ?: "Server health check failed."
                    }
                    else -> e.message ?: "Could not reach the server."
                }
                _ui.update {
                    it.copy(
                        healthBusy = false,
                        healthError = message,
                        healthCheckedAt = clock(),
                        update = withServerContext(it.update, it.health?.version, true),
                    )
                }
            }
        }
    }

    fun setLibraryTab(tab: LibraryTab) {
        _ui.update { it.copy(libraryTab = tab, libraryFilter = "") }
        if (tab == LibraryTab.History) loadHistory(false) else loadLibrary(false)
    }

    fun setLibraryFilter(value: String) {
        _ui.update { it.copy(libraryFilter = value) }
    }

    fun clearLibraryFilter() {
        _ui.update { it.copy(libraryFilter = "") }
    }

    fun dismissBanner() {
        bannerJob?.cancel()
        bannerJob = null
        _ui.update { it.copy(banner = null) }
    }

    private fun showBanner(text: String, isError: Boolean) {
        if (text.isBlank()) return
        bannerJob?.cancel()
        _ui.update { it.copy(banner = Banner(text.take(220), isError)) }
        bannerJob = scope.launch {
            delay(9000)
            _ui.update { current ->
                if (current.banner?.text == text.take(220)) current.copy(banner = null) else current
            }
        }
    }

    private fun discoveryReadyState(statusSink: (DiscoveryStatus?) -> Unit, loadingLabel: String): Boolean {
        val ui = _ui.value
        val playback = ui.playback
        val lifecycle = ui.state?.lifecycle?.state ?: "unavailable"
        if (playback == "login_required") {
            statusSink(DiscoveryStatus("Sign in to Spotify to load your music.", false))
            return false
        }
        if (lifecycle == "starting") {
            statusSink(DiscoveryStatus("Spotify is starting\u2026", false))
            return false
        }
        if (lifecycle == "stopping") {
            statusSink(DiscoveryStatus("Spotify is stopping\u2026", false))
            return false
        }
        if (lifecycle == "stopped" || lifecycle == "failed") {
            statusSink(DiscoveryStatus("Start Spotify to load your music.", false))
            return false
        }
        if (ui.state == null) {
            statusSink(DiscoveryStatus("Connecting\u2026", false))
            return false
        }
        if (ui.homeBusy || historyBusy || libraryBusy || queueBusy) return false
        statusSink(DiscoveryStatus(loadingLabel, false))
        return true
    }

    private fun isHomeRequestCurrent(epoch: Long, seq: Long): Boolean =
        !loggingOut &&
            sessionEpoch == epoch &&
            homeRequestSeq == seq &&
            _ui.value.auth == AuthState.Main

    private fun homeUnavailableMessage(data: HomeData): String =
        data.error?.takeIf { it.isNotBlank() } ?: "Discovery is unavailable. Basic playback still works."

    private fun isRetryableHomeUnavailable(error: String?): Boolean {
        val normalized = error?.trim()?.lowercase().orEmpty()
        return normalized.isEmpty() || normalized in HOME_RETRYABLE_ERRORS
    }

    private fun isRetryableHomeFailure(error: Throwable): Boolean = when (error) {
        is ApiException -> error.status in 500..599 || error.status == 408 || error.status == 425
        is IOException -> true
        else -> false
    }

    private fun homeRetryLifecycleReady(): Boolean {
        val ui = _ui.value
        if (ui.loginRequired || ui.playback == "login_required") return false
        return when (ui.state?.lifecycle?.state ?: "unavailable") {
            "stopped", "failed", "stopping" -> false
            else -> true
        }
    }

    fun loadHome(force: Boolean = false) {
        val ui = _ui.value
        if (ui.home != null && ui.home.available == true && !force) {
            if (homeCacheStale) {
                homeCacheStale = false
                loadHome(true)
            } else if (!recommendationsLoaded) {
                loadRecommendations(false)
            }
            return
        }
        if (homeBusy) return
        if (!discoveryReadyState({ status -> _ui.update { it.copy(homeStatus = status) } }, "Loading your music\u2026")) {
            return
        }
        val epoch = sessionEpoch
        val seq = ++homeRequestSeq
        homeBusy = true
        _ui.update { it.copy(homeBusy = true) }
        homeJob?.cancel()
        homeJob = scope.launch {
            var failureMessage: String? = null
            try {
                for (attempt in 0..HOME_RETRY_DELAYS_MS.size) {
                    if (!isHomeRequestCurrent(epoch, seq)) return@launch
                    var retryable = false
                    try {
                        val data = withContext(ioDispatcher) { apiOrThrow().getHome() }
                        if (!isHomeRequestCurrent(epoch, seq)) return@launch
                        if (data.available == true) {
                            plainStore.putString(
                                KEY_CACHE_HOME,
                                AppJson.encodeToString(HomeData.serializer(), data),
                            )
                            _ui.update { current ->
                                if (!loggingOut && sessionEpoch == epoch &&
                                    homeRequestSeq == seq && current.auth == AuthState.Main
                                ) {
                                    current.copy(home = data, homeStatus = null)
                                } else {
                                    current
                                }
                            }
                            loadRecommendations(force)
                            return@launch
                        }
                        failureMessage = homeUnavailableMessage(data)
                        retryable = isRetryableHomeUnavailable(data.error)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (!isHomeRequestCurrent(epoch, seq)) return@launch
                        if (e is ApiException && e.status == 401) return@launch
                        if (e is ApiException && e.status == 429) {
                            _ui.update {
                                it.copy(searchCooldownSeconds = (e.retryAfterSeconds ?: 1L).toInt().coerceAtLeast(1))
                            }
                        }
                        failureMessage = discoveryErrorText(e, "Home")
                        retryable = isRetryableHomeFailure(e)
                    }
                    if (!retryable || attempt >= HOME_RETRY_DELAYS_MS.size) break
                    if (!homeRetryLifecycleReady()) break
                    delay(HOME_RETRY_DELAYS_MS[attempt])
                    if (!isHomeRequestCurrent(epoch, seq)) return@launch
                }
                if (!isHomeRequestCurrent(epoch, seq)) return@launch
                val message = failureMessage ?: "Discovery is unavailable. Basic playback still works."
                _ui.update { current ->
                    if (!loggingOut && sessionEpoch == epoch &&
                        homeRequestSeq == seq && current.auth == AuthState.Main
                    ) {
                        current.copy(
                            home = HomeData(available = false, error = message),
                            homeStatus = DiscoveryStatus(message, true),
                        )
                    } else {
                        current
                    }
                }
            } finally {
                if (homeRequestSeq == seq) {
                    homeBusy = false
                    homeCacheStale = false
                    _ui.update { current ->
                        if (homeRequestSeq == seq) current.copy(homeBusy = false) else current
                    }
                }
            }
        }
    }

    fun loadHistory(force: Boolean = false) {
        if (historyBusy) return
        val ui = _ui.value
        if (ui.history != null && ui.history.available == true && !force) {
            if (historyCacheStale) {
                if (ui.historyStatus?.isError == true) return
                // Keep the stale marker until a refresh succeeds; explicit
                // revisits may retry, while repeated failures stay latched.
                loadHistory(true)
            }
            return
        }
        if (!discoveryReadyState({ status -> _ui.update { it.copy(historyStatus = status) } }, "Loading history\u2026")) {
            return
        }
        val existing = ui.history?.takeIf { it.available == true }
        val targetLimit = existing?.let(::historyWindowLimit) ?: HISTORY_PAGE_SIZE
        historyBusy = true
        historySeq += 1
        val seq = historySeq
        _ui.update { it.copy(historyBusy = true, historyLoadingMore = false) }
        historyJob?.cancel()
        historyJob = scope.launch {
            try {
                val data = withContext(ioDispatcher) {
                    apiOrThrow().getHistory(offset = 0, limit = targetLimit)
                }
                if (seq != historySeq) return@launch
                val page = normalizeHistoryPage(data, 0, targetLimit)
                if (page.available == true) {
                    historyCacheStale = false
                    plainStore.putString(
                        KEY_CACHE_HISTORY,
                        AppJson.encodeToString(HistoryData.serializer(), page),
                    )
                    _ui.update {
                        it.copy(
                            history = page,
                            historyStatus = null,
                        )
                    }
                } else {
                    val message = page.error?.takeIf { e -> e.isNotBlank() }
                        ?: "Discovery is unavailable. Basic playback still works."
                    val retained = _ui.value.history?.available == true
                    _ui.update {
                        it.copy(
                            history = if (retained) it.history else HistoryData(available = false, error = message),
                            historyStatus = DiscoveryStatus(message, true),
                        )
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (seq != historySeq) return@launch
                if (e is ApiException && e.status == 401) return@launch
                if (e is ApiException && e.status == 429) {
                    _ui.update { it.copy(searchCooldownSeconds = (e.retryAfterSeconds ?: 1L).toInt().coerceAtLeast(1)) }
                }
                val message = discoveryErrorText(e, "History")
                val retained = _ui.value.history?.available == true
                _ui.update {
                    it.copy(
                        history = if (retained) it.history else HistoryData(available = false, error = message),
                        historyStatus = DiscoveryStatus(message, true),
                    )
                }
            } finally {
                if (seq == historySeq) {
                    historyBusy = false
                    _ui.update { it.copy(historyBusy = false, historyLoadingMore = false) }
                }
            }
        }
    }

    fun loadMoreHistory() {
        val ui = _ui.value
        val current = ui.history ?: return
        if (!historyCanLoadMore(current) ||
            ui.historyLoadingMore || historyBusy || ui.historyBusy
        ) return
        val windowLimit = historyWindowLimit(current)
        val targetLimit = minOf(HISTORY_MAX_LIMIT, windowLimit + HISTORY_PAGE_SIZE)
        if (targetLimit <= windowLimit) return
        val seq = historySeq
        _ui.update { it.copy(historyLoadingMore = true, historyStatus = null) }
        historyJob = scope.launch {
            try {
                val data = withContext(ioDispatcher) {
                    apiOrThrow().getHistory(offset = 0, limit = targetLimit)
                }
                if (seq != historySeq) return@launch
                val page = normalizeHistoryPage(data, 0, targetLimit)
                if (page.available != true) {
                    val message = page.error?.takeIf { e -> e.isNotBlank() }
                        ?: "Discovery is unavailable. Basic playback still works."
                    _ui.update {
                        it.copy(
                            historyLoadingMore = false,
                            historyStatus = DiscoveryStatus(message, true),
                        )
                    }
                    return@launch
                }
                historyCacheStale = false
                plainStore.putString(
                    KEY_CACHE_HISTORY,
                    AppJson.encodeToString(HistoryData.serializer(), page),
                )
                _ui.update { state ->
                    if (state.history?.available != true) {
                        state.copy(historyLoadingMore = false)
                    } else {
                        state.copy(
                            history = page,
                            historyLoadingMore = false,
                            historyStatus = null,
                        )
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (seq != historySeq) return@launch
                if (e is ApiException && e.status == 401) {
                    _ui.update { it.copy(historyLoadingMore = false) }
                    return@launch
                }
                _ui.update {
                    it.copy(
                        historyLoadingMore = false,
                        historyStatus = DiscoveryStatus(discoveryErrorText(e, "History"), true),
                    )
                }
            } finally {
                if (seq == historySeq && _ui.value.historyLoadingMore) {
                    _ui.update { it.copy(historyLoadingMore = false) }
                }
            }
        }
    }

    fun loadRecommendations(force: Boolean = false) {
        if (recommendationsBusy) return
        if (recommendationsLoaded && !force) return
        val ui = _ui.value
        val state = ui.state ?: return
        val lifecycle = state.lifecycle?.state ?: "unavailable"
        if (ui.loginRequired || state.playback == "login_required") return
        if (lifecycle == "starting" || lifecycle == "stopping" || lifecycle == "stopped" || lifecycle == "failed") {
            return
        }
        recommendationsBusy = true
        recommendationsJob?.cancel()
        recommendationsJob = scope.launch {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().getRecommendations() }
                if (data.available == true) {
                    recommendationsLoaded = true
                    _ui.update { it.copy(recommendations = data.sections) }
                }
                // Unavailable shelves stay retryable on a later Home visit; only
                // a successful response closes the retry latch.
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                // Shelf failures degrade silently; Home remains usable and retryable.
            } finally {
                recommendationsBusy = false
            }
        }
    }

    fun loadLibrary(force: Boolean = false) {
        val ui = _ui.value
        if (ui.library != null && !force) {
            if (libraryCacheStale) {
                libraryCacheStale = false
                loadLibrary(true)
            }
            return
        }
        if (libraryBusy) return
        if (!discoveryReadyState({ status -> _ui.update { it.copy(libraryStatus = status) } }, "Loading your library\u2026")) {
            return
        }
        libraryBusy = true
        _ui.update { it.copy(libraryBusy = true) }
        libraryJob?.cancel()
        libraryJob = scope.launch {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().getLibrary() }
                val available = data.available == true
                if (available) {
                    plainStore.putString(KEY_CACHE_LIBRARY, AppJson.encodeToString(LibraryData.serializer(), data))
                }
                _ui.update {
                    it.copy(
                        library = data,
                        libraryStatus = if (available) null else DiscoveryStatus(
                            data.error?.takeIf { e -> e.isNotBlank() }
                                ?: "Discovery is unavailable. Basic playback still works.",
                            true,
                        ),
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                val message = discoveryErrorText(e, "Library")
                _ui.update {
                    it.copy(
                        library = LibraryData(available = false, error = message),
                        libraryStatus = DiscoveryStatus(message, true),
                    )
                }
            } finally {
                libraryBusy = false
                libraryCacheStale = false
                _ui.update { it.copy(libraryBusy = false) }
            }
        }
    }

    fun loadQueue(force: Boolean = false) {
        val ui = _ui.value
        if (ui.queue != null && !force) {
            if (queueCacheStale) {
                queueCacheStale = false
                loadQueue(true)
            }
            return
        }
        if (queueBusy) return
        if (!discoveryReadyState({ status -> _ui.update { it.copy(queueStatus = status) } }, "Loading the queue\u2026")) {
            return
        }
        queueBusy = true
        _ui.update { it.copy(queueBusy = true) }
        queueJob?.cancel()
        queueJob = scope.launch {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().getQueue() }
                val availableQueue = data.copy(available = true)
                plainStore.putString(KEY_CACHE_QUEUE, AppJson.encodeToString(QueueData.serializer(), availableQueue))
                _ui.update {
                    it.copy(
                        queue = availableQueue,
                        queueStatus = null,
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                val message = discoveryErrorText(e, "Queue")
                _ui.update {
                    it.copy(
                        queue = QueueData(available = false, error = message),
                        queueStatus = DiscoveryStatus(message, true),
                    )
                }
            } finally {
                queueBusy = false
                queueCacheStale = false
                _ui.update { it.copy(queueBusy = false) }
            }
        }
    }

    fun onSearchQueryChange(value: String) {
        _ui.update { it.copy(searchQuery = value) }
        searchSeq += 1
        val seq = searchSeq
        searchJob?.cancel()
        searchJob = null
        val query = value.trim()
        if (query.isEmpty()) {
            _ui.update {
                it.copy(
                    searchResults = null,
                    searchStatus = null,
                    searchBusy = false,
                    searchCooldownSeconds = 0,
                )
            }
            return
        }
        if (clock() < searchCooldownUntil) {
            val seconds = ((searchCooldownUntil - clock() + 999) / 1000).toInt().coerceAtLeast(1)
            _ui.update {
                it.copy(
                    searchStatus = DiscoveryStatus("Too many searches. Try again in ${seconds}s.", true),
                    searchCooldownSeconds = seconds,
                )
            }
            return
        }
        searchJob = scope.launch {
            delay(350)
            runSearch(query, seq)
        }
    }

    fun submitSearch() {
        val query = _ui.value.searchQuery.trim()
        if (query.isEmpty()) return
        if (clock() < searchCooldownUntil) {
            val seconds = ((searchCooldownUntil - clock() + 999) / 1000).toInt().coerceAtLeast(1)
            _ui.update {
                it.copy(searchStatus = DiscoveryStatus("Too many searches. Try again in ${seconds}s.", true))
            }
            return
        }
        rememberSearch(query)
        searchJob?.cancel()
        searchSeq += 1
        val seq = searchSeq
        searchJob = scope.launch { runSearch(query, seq) }
    }

    fun submitRecentSearch(value: String) {
        val query = normalizeRecentSearch(value)
        if (query.isEmpty()) return
        _ui.update { it.copy(searchQuery = query) }
        if (clock() < searchCooldownUntil) {
            val seconds = ((searchCooldownUntil - clock() + 999) / 1000).toInt().coerceAtLeast(1)
            _ui.update {
                it.copy(searchStatus = DiscoveryStatus("Too many searches. Try again in ${seconds}s.", true))
            }
            return
        }
        rememberSearch(query)
        searchJob?.cancel()
        searchSeq += 1
        val seq = searchSeq
        searchJob = scope.launch { runSearch(query, seq) }
    }

    fun clearRecentSearches() {
        plainStore.remove(KEY_RECENT_SEARCHES)
        _ui.update { it.copy(recentSearches = emptyList()) }
    }

    private fun rememberSearch(query: String) {
        val current = _ui.value.recentSearches
        val next = addRecentSearch(current, query)
        if (next == current) return
        plainStore.putString(KEY_RECENT_SEARCHES, encodeRecentSearches(next))
        _ui.update { it.copy(recentSearches = next) }
    }

    fun clearSearch() {
        _ui.update { it.copy(searchQuery = "") }
        onSearchQueryChange("")
    }

    fun retrySearch() {
        submitSearch()
    }

    private suspend fun runSearch(query: String, seq: Int) {
        if (seq != searchSeq) return
        if (clock() < searchCooldownUntil) {
            val seconds = ((searchCooldownUntil - clock() + 999) / 1000).toInt().coerceAtLeast(1)
            _ui.update {
                it.copy(searchStatus = DiscoveryStatus("Too many searches. Try again in ${seconds}s.", true))
            }
            return
        }
        val ui = _ui.value
        val lifecycle = ui.state?.lifecycle?.state ?: "unavailable"
        if (ui.playback == "login_required") {
            _ui.update { it.copy(searchStatus = DiscoveryStatus("Sign in to Spotify to search.", true)) }
            return
        }
        if (lifecycle == "starting" || lifecycle == "stopping") {
            _ui.update { it.copy(searchStatus = DiscoveryStatus("Spotify is not ready.", true)) }
            return
        }
        if (lifecycle == "stopped" || lifecycle == "failed") {
            val ready = ensureSpotifyReady()
            if (!ready) {
                _ui.update { it.copy(searchStatus = DiscoveryStatus("Spotify could not start.", true)) }
                return
            }
        }
        if (seq != searchSeq) return
        _ui.update {
            it.copy(
                searchStatus = DiscoveryStatus("Searching\u2026", false),
                searchBusy = true,
                searchCooldownSeconds = 0,
            )
        }
        try {
            val data = withContext(ioDispatcher) { apiOrThrow().search(query) }
            if (seq != searchSeq) return
            _ui.update {
                it.copy(
                    searchResults = data,
                    searchStatus = null,
                    searchBusy = false,
                )
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (seq != searchSeq) return
            if (e is ApiException && e.status == 401) return
            if (e is ApiException && e.status == 429) {
                val seconds = (e.retryAfterSeconds ?: 1L).coerceAtLeast(1L)
                searchCooldownUntil = clock() + seconds * 1000
                _ui.update {
                    it.copy(
                        searchStatus = DiscoveryStatus("Too many searches. Try again in ${seconds}s.", true),
                        searchCooldownSeconds = seconds.toInt(),
                        searchBusy = false,
                    )
                }
            } else {
                _ui.update {
                    it.copy(
                        searchStatus = DiscoveryStatus(discoveryErrorText(e, "Search"), true),
                        searchBusy = false,
                    )
                }
            }
        }
    }

    /**
     * Called when the Activity enters the foreground. Refreshes state and, only
     * when the self-hosted Spotify process is stopped/failed, starts it. Never
     * sends a play/pause command or converges remote playback intents.
     */
    fun onAppForeground() {
        if (autoSync) {
            maybeAutoCheckUpdates()
            if (_ui.value.auth == AuthState.Main) refreshServerHealth()
        }
        if (_ui.value.auth != AuthState.Main) return
        ensureSpotifyOnForeground(restart = false)
    }

    /** Explicit Reload/Retry for a failed or stalled launch/connect startup. */
    fun retrySpotifyStartup() {
        if (_ui.value.auth != AuthState.Main) return
        noteUserActivity()
        ensureSpotifyOnForeground(restart = true)
    }

    private fun ensureSpotifyOnForeground(restart: Boolean) {
        if (!restart && startupJob?.isActive == true) return
        startupJob?.cancel()
        val seq = ++startupSequence
        val cached = _ui.value.state
        val cachedReady = cached != null &&
            isSpotifyRunning(cached.lifecycle?.state) &&
            isSpotifyConnected(cached)
        if (!cachedReady) {
            _ui.update {
                it.copy(spotifyStartup = SpotifyStartupState(SpotifyStartupPhase.Starting))
            }
        } else if (_ui.value.spotifyStartup.canRetry) {
            _ui.update { it.copy(spotifyStartup = SpotifyStartupState()) }
        }
        startupJob = scope.launch {
            try {
                if (seq != startupSequence || _ui.value.auth != AuthState.Main) return@launch
                val client = api
                if (client == null) {
                    setSpotifyStartupPhase(seq, SpotifyStartupPhase.Failed, "Audio Share server is not configured.")
                    return@launch
                }
                suspend fun readState(): StatePayload? {
                    return try {
                        withContext(ioDispatcher) { client.getState() }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (e is ApiException && e.status == 401) return null
                        null
                    }
                }

                val initial = readState()
                if (seq != startupSequence || _ui.value.auth != AuthState.Main) return@launch
                if (initial == null) {
                    setSpotifyStartupPhase(
                        seq,
                        SpotifyStartupPhase.Failed,
                        "Could not connect to the Audio Share server. Check your connection and Reload.",
                    )
                    return@launch
                }
                val initialState: StatePayload = initial
                applyState(initialState, allowPlaybackEffects = false)
                if (seq != startupSequence || _ui.value.auth != AuthState.Main) return@launch

                val initialLifecycle = initialState.lifecycle?.state ?: "unavailable"
                if (isSpotifyRunning(initialLifecycle) &&
                    (isSpotifyConnected(initialState) || initialState.playback == "login_required")
                ) {
                    clearSpotifyStartup(seq)
                    retryHomeDiscoveryAfterSpotifyReady()
                    return@launch
                }
                if (initialLifecycle == "unavailable" &&
                    !(isSpotifyConnected(initialState) || initialState.playback == "login_required")
                ) {
                    val detail = initialState.lifecycle?.error?.takeIf { it.isNotBlank() }
                    setSpotifyStartupPhase(
                        seq,
                        SpotifyStartupPhase.Failed,
                        if (detail != null) {
                            "Spotify lifecycle is unavailable: ${detail.take(120)}"
                        } else {
                            "Spotify lifecycle is unavailable. Check the server and Reload."
                        },
                    )
                    return@launch
                }

                var startRequested = false
                if (initialLifecycle == "stopped" || initialLifecycle == "failed") {
                    if (!requestSpotifyLifecycleStart(seq, client)) return@launch
                    startRequested = true
                }

                val outcome = withTimeoutOrNull(SPOTIFY_STARTUP_TIMEOUT_MS) {
                    var current: StatePayload = initialState
                    while (true) {
                        if (seq != startupSequence || _ui.value.auth != AuthState.Main) {
                            return@withTimeoutOrNull "cancelled"
                        }
                        val lifecycle = current.lifecycle?.state ?: "unavailable"
                        if (lifecycle == "failed") {
                            val detail = current.lifecycle?.error?.takeIf { it.isNotBlank() }
                            val message = if (detail != null) {
                                "Spotify failed to start: ${detail.take(120)}"
                            } else {
                                "Spotify failed to start."
                            }
                            return@withTimeoutOrNull "failed:$message"
                        }
                        if (lifecycle == "stopped" && !startRequested) {
                            startRequested = true
                            if (!requestSpotifyLifecycleStart(seq, client)) {
                                return@withTimeoutOrNull "cancelled"
                            }
                        }
                        if (isSpotifyRunning(lifecycle) &&
                            (isSpotifyConnected(current) || current.playback == "login_required")
                        ) {
                            return@withTimeoutOrNull "ready"
                        }
                        if (lifecycle == "unavailable" &&
                            (isSpotifyConnected(current) || current.playback == "login_required")
                        ) {
                            return@withTimeoutOrNull "ready"
                        }
                        delay(SPOTIFY_STARTUP_POLL_MS)
                        if (seq != startupSequence || _ui.value.auth != AuthState.Main) {
                            return@withTimeoutOrNull "cancelled"
                        }
                        val next = readState() ?: continue
                        applyState(next, allowPlaybackEffects = false)
                        current = next
                    }
                    @Suppress("UNREACHABLE_CODE")
                    "cancelled"
                }
                when {
                    outcome == "ready" -> {
                        clearSpotifyStartup(seq)
                        retryHomeDiscoveryAfterSpotifyReady()
                    }
                    outcome == "cancelled" -> Unit
                    outcome == null -> setSpotifyStartupPhase(
                        seq,
                        SpotifyStartupPhase.Stalled,
                        "Spotify is taking longer than expected. Check the server and Reload.",
                    )
                    outcome.startsWith("failed:") -> setSpotifyStartupPhase(
                        seq,
                        SpotifyStartupPhase.Failed,
                        outcome.removePrefix("failed:"),
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                setSpotifyStartupPhase(
                    seq,
                    SpotifyStartupPhase.Failed,
                    "Could not start Spotify. ${e.message?.take(100).orEmpty()}".trim(),
                )
            }
        }
    }

    private fun isSpotifyRunning(lifecycle: String?): Boolean =
        lifecycle in setOf("ready", "idle", "playing", "starting")

    private fun isSpotifyConnected(data: StatePayload?): Boolean =
        data?.available == true && data.connection == "connected"

    private suspend fun requestSpotifyLifecycleStart(seq: Int, client: ApiClient): Boolean {
        return try {
            val status = withContext(ioDispatcher) { client.startLifecycle() }
            if (seq != startupSequence || _ui.value.auth != AuthState.Main) return false
            applyLifecycle(status)
            when (status.state) {
                "failed" -> {
                    val detail = status.error?.takeIf { it.isNotBlank() }
                    setSpotifyStartupPhase(
                        seq,
                        SpotifyStartupPhase.Failed,
                        if (detail != null) "Spotify failed to start: ${detail.take(120)}" else "Spotify failed to start.",
                    )
                    false
                }
                "stopped" -> {
                    setSpotifyStartupPhase(
                        seq,
                        SpotifyStartupPhase.Failed,
                        "Spotify did not start. Check the lifecycle agent and Reload.",
                    )
                    false
                }
                else -> true
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (seq != startupSequence) return false
            if (e is ApiException && e.status == 401) return false
            val message = when {
                e is ApiException && e.status == 503 ->
                    "Spotify lifecycle is unavailable. Check the lifecycle agent and Reload."
                e is ApiException && e.status == 429 -> "Too many requests. Wait a moment and Reload."
                else -> "Spotify could not be started. ${e.message?.take(100).orEmpty()}".trim()
            }
            setSpotifyStartupPhase(seq, SpotifyStartupPhase.Failed, message)
            false
        }
    }

    private fun setSpotifyStartupPhase(seq: Int, phase: SpotifyStartupPhase, message: String = "") {
        if (seq != startupSequence || _ui.value.auth != AuthState.Main) return
        _ui.update {
            it.copy(spotifyStartup = SpotifyStartupState(phase = phase, message = message))
        }
    }

    private fun clearSpotifyStartup(seq: Int) {
        if (seq != startupSequence || _ui.value.auth != AuthState.Main) return
        _ui.update { it.copy(spotifyStartup = SpotifyStartupState()) }
    }

    /** Retry Home once Spotify is connected if the earlier startup-time load failed. */
    private fun retryHomeDiscoveryAfterSpotifyReady() {
        val current = _ui.value
        if (current.home?.available == true || homeBusy) return
        loadHome(force = true)
    }

    /**
     * Resolve a displayed artist name through the existing discovery search
     * endpoint, then open its profile. A known validated URI skips the lookup.
     */
    fun openArtistByName(rawName: String, knownUri: String? = null) {
        val name = rawName.trim()
        val uri = knownUri?.trim().orEmpty()
        if (uri.isNotEmpty() && ARTIST_URI_REGEX.matches(uri)) {
            openArtist(DiscoveryArtist(uri = uri, name = name.ifBlank { "Artist" }))
            return
        }
        if (name.isEmpty() || _ui.value.auth != AuthState.Main) return
        val cacheKey = name.lowercase()
        resolvedArtists[cacheKey]?.let { cached ->
            openArtist(cached)
            return
        }
        artistLookupJob?.cancel()
        artistLookupJob = scope.launch {
            try {
                val results = withContext(ioDispatcher) { apiOrThrow().search(name) }
                if (_ui.value.auth != AuthState.Main) return@launch
                val wanted = name.lowercase()
                val match = results.artists.firstOrNull { artist ->
                    val artistUri = artist.uri?.trim().orEmpty()
                    !artist.name.isNullOrBlank() &&
                        artist.name.trim().lowercase() == wanted &&
                        ARTIST_URI_REGEX.matches(artistUri)
                }
                if (match == null) {
                    showBanner("Artist not found on Spotify: ${name.take(80)}", isError = true)
                    return@launch
                }
                resolvedArtists[cacheKey] = match
                openArtist(match)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                showBanner(discoveryErrorText(e, "Artist"), isError = true)
            }
        }
    }

    private suspend fun ensureSpotifyReady(timeoutMs: Long = 20000L): Boolean {
        val client = api ?: return false
        val initial = _ui.value.state
        val lifecycle = initial?.lifecycle?.state ?: "unavailable"
        if (lifecycle == "unavailable") {
            return initial?.available == true && initial.connection == "connected"
        }
        if (initial?.available == true && initial.connection == "connected" && lifecycle == "ready") return true
        if (lifecycle == "stopped" || lifecycle == "failed") {
            try {
                val status = withContext(ioDispatcher) { client.startLifecycle() }
                applyLifecycle(status)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                handleLifecycleError(e, "Start")
                return false
            }
        }
        val deadline = elapsed() + timeoutMs
        while (elapsed() < deadline) {
            if (_ui.value.auth != AuthState.Main) return false
            val data = runCatching { withContext(ioDispatcher) { client.getState() } }.getOrNull()
            if (data != null) {
                applyState(data, allowPlaybackEffects = false)
                if (data.lifecycle?.state == "failed") return false
                if (data.available == true && data.connection == "connected" &&
                    data.lifecycle?.state == "ready"
                ) {
                    return true
                }
            }
            delay(400)
        }
        return false
    }

    fun playUri(uri: String) {
        noteUserActivity()
        val target = uri.trim()
        if (target.isEmpty() || busy) return
        if (playUriJob?.isActive == true) return
        setBusy(true)
        playUriJob = scope.launch {
            try {
                if (_ui.value.playback == "login_required") {
                    showBanner("Sign in to Spotify first.", isError = true)
                    return@launch
                }
                val ready = ensureSpotifyReady()
                if (!ready) {
                    showBanner(
                        if (_ui.value.playback == "login_required") "Sign in to Spotify first."
                        else "Spotify could not start.",
                        isError = true,
                    )
                    return@launch
                }
                val client = apiOrThrow()
                withContext(ioDispatcher) { client.playUri(target) }
                // /api/play-uri records a server-side play intent; advance the
                // local version so a following pause is ordered after it even
                // if SSE has not delivered the new intent version yet.
                nextIntentVersion()
                invalidateQueueCache()
                showBanner("Playing\u2026", isError = false)
                val hadLease = lease != null && !superseded && listenerState == "active"
                val listening = ensureListenerForPlay()
                if (listening && !superseded) {
                    audioWanted = true
                    needsExplicitPlay = false
                    audioInterrupted = false
                    frozenPositionMs = null
                    pendingPauseVersion = null
                    if (!hadLease) {
                        // The explicit play-uri intent is already recorded
                        // server-side; claim/listener state is authoritative.
                    }
                    startAudioInternal(recovery = false)
                }
                if (_ui.value.activeTab == MainTab.Queue) loadQueue(true)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                if (e is ApiException && e.status == 409 &&
                    e.message?.contains("busy", ignoreCase = true) == true
                ) {
                    showListenerBusy(playAfterTakeover = true, listener = e.listener)
                } else if (e is ApiException && e.status == 409 &&
                    e.message?.contains("superseded", ignoreCase = true) == true
                ) {
                    handleSuperseded(e.listener?.listenerId)
                } else {
                    showBanner(discoveryErrorText(e, "Play"), isError = true)
                }
            } finally {
                setBusy(false)
            }
        }
    }

    private fun invalidateQueueCache() {
        queueCacheStale = false
        plainStore.remove(KEY_CACHE_QUEUE)
        _ui.update { it.copy(queue = null) }
    }

    fun addToQueue(uri: String) {
        noteUserActivity()
        if (uri.isBlank()) return
        scope.launch {
            try {
                withContext(ioDispatcher) { apiOrThrow().addToQueue(uri) }
                invalidateQueueCache()
                showBanner("Added to queue", isError = false)
                if (_ui.value.activeTab == MainTab.Queue) loadQueue(true)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                showBanner(discoveryErrorText(e, "Add to queue"), isError = true)
            }
        }
    }

    fun removeFromQueue(uri: String, queueUid: String? = null) {
        noteUserActivity()
        if (uri.isBlank()) return
        if (queueUid.isNullOrBlank() && _ui.value.queue?.queue.orEmpty().count { it.uri == uri } > 1) {
            showBanner("Refreshing the queue so one copy can be removed safely.", isError = false)
            loadQueue(true)
            return
        }
        scope.launch {
            try {
                withContext(ioDispatcher) { apiOrThrow().removeFromQueue(uri, queueUid) }
                invalidateQueueCache()
                showBanner("Removed from queue", isError = false)
                loadQueue(true)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                showBanner(discoveryErrorText(e, "Remove from queue"), isError = true)
            }
        }
    }

    /** Remove every item in the "Queued" list one by one, targeting its unique queue id when available. */
    fun clearQueue() {
        noteUserActivity()
        if (queueClearJob?.isActive == true || _ui.value.queueClearing || busy) return
        val queued = _ui.value.queue?.queue.orEmpty()
            .mapNotNull { track -> track.uri?.takeIf { it.isNotBlank() }?.let { it to track.queueUid } }
        if (queued.isEmpty()) {
            showBanner("The queue is already empty.", isError = false)
            return
        }
        _ui.update { it.copy(queueClearing = true) }
        queueClearJob?.cancel()
        queueClearJob = scope.launch {
            var removed = 0
            var failure: String? = null
            var unauthorized = false
            try {
                val client = apiOrThrow()
                for ((uri, queueUid) in queued) {
                    try {
                        withContext(ioDispatcher) { client.removeFromQueue(uri, queueUid) }
                        removed += 1
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        if (e is ApiException && e.status == 401) {
                            unauthorized = true
                            break
                        }
                        if (e is ApiException && (e.status == 404 || e.status == 409)) continue
                        failure = discoveryErrorText(e, "Clear queue")
                        break
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) {
                    unauthorized = true
                } else {
                    failure = discoveryErrorText(e, "Clear queue")
                }
            } finally {
                invalidateQueueCache()
                _ui.update { it.copy(queueClearing = false) }
                if (!unauthorized && _ui.value.auth == AuthState.Main) {
                    loadQueue(true)
                    val message = failure?.let { "Cleared $removed of ${queued.size} queued tracks. $it" }
                        ?: if (removed == 1) "Cleared 1 queued track" else "Cleared $removed queued tracks"
                    showBanner(message, isError = failure != null)
                }
            }
        }
    }

    // ---- sleep timer --------------------------------------------------------

    private fun cancelSleepTimerJob() {
        sleepTimerJob?.cancel()
        sleepTimerJob = null
    }

    private fun remainingTrackMs(): Long {
        val duration = durationOf(_ui.value.state)
        return max(0L, duration - currentPositionMs())
    }

    private fun scheduleEndOfTrackTimer(endsAt: Long) {
        cancelSleepTimerJob()
        val waitMs = max(0L, endsAt - clock())
        sleepTimerJob = scope.launch {
            delay(waitMs)
            sleepTimerJob = null
            onSleepTimerFired("end")
        }
    }

    /**
     * Keep "End of track" anchored to the actual track clock. Pausing freezes
     * the remaining countdown and cancels the pending wall-clock job, resuming
     * re-arms it for the remaining time, explicit seeks reschedule, and a
     * repeat-one wrap at the old boundary pauses instead of restarting a full
     * track countdown. Unknown durations rely on the track-change boundary.
     */
    private fun syncEndOfTrackTimer(explicitSeek: Boolean = false) {
        val ui = _ui.value
        if (ui.sleepTimerMode != "end") return
        val duration = durationOf(ui.state)
        val playing = ui.state?.playing == true
        if (duration <= 0L) {
            cancelSleepTimerJob()
            sleepTimerRemainingMs = null
            if (ui.sleepTimerEndsAt != null) {
                _ui.update { it.copy(sleepTimerEndsAt = null) }
            }
            sleepTimerPlaying = playing
            return
        }
        val remaining = max(0L, duration - currentPositionMs())
        val previousRemaining = sleepTimerRemainingMs
        val oldEndsAt = ui.sleepTimerEndsAt
        val jumpedBack = previousRemaining != null &&
            remaining > previousRemaining + END_OF_TRACK_JUMP_TOLERANCE_MS
        val wrappedToStart = remaining >= duration - END_OF_TRACK_BOUNDARY_TOLERANCE_MS
        val nearOldEnd = oldEndsAt != null &&
            clock() >= oldEndsAt - END_OF_TRACK_BOUNDARY_TOLERANCE_MS
        if (!explicitSeek && playing && ui.repeatMode == "track" &&
            jumpedBack && wrappedToStart && nearOldEnd
        ) {
            onSleepTimerFired("end")
            return
        }
        val remainingChanged = previousRemaining == null ||
            abs(remaining - previousRemaining) > END_OF_TRACK_JUMP_TOLERANCE_MS
        sleepTimerRemainingMs = remaining
        if (playing) {
            val targetEndsAt = clock() + sleepTimerDurationMs("end", remaining)
            val drift = oldEndsAt?.let { abs(targetEndsAt - it) } ?: Long.MAX_VALUE
            val changed = drift > END_OF_TRACK_RESCHEDULE_TOLERANCE_MS
            if (changed) {
                _ui.update { it.copy(sleepTimerEndsAt = targetEndsAt) }
            }
            if (sleepTimerJob?.isActive != true || changed) {
                scheduleEndOfTrackTimer(if (changed) targetEndsAt else oldEndsAt ?: targetEndsAt)
            }
            sleepTimerPlaying = true
        } else {
            cancelSleepTimerJob()
            if (sleepTimerPlaying || remainingChanged || oldEndsAt == null) {
                val frozenEndsAt = clock() + sleepTimerDurationMs("end", remaining)
                _ui.update { it.copy(sleepTimerEndsAt = frozenEndsAt) }
            }
            sleepTimerPlaying = false
        }
    }

    fun setSleepTimer(mode: String) {
        if (mode !in SLEEP_TIMER_MODES) return
        if (mode == "off") {
            cancelSleepTimerJob()
            sleepTimerTrackKey = ""
            sleepTimerPlaying = false
            sleepTimerRemainingMs = null
            _ui.update { it.copy(sleepTimerMode = "off", sleepTimerEndsAt = null) }
            return
        }
        val ui = _ui.value
        // Validate before cancelling an existing timer so an unavailable call
        // cannot silently clear the timer the user already has.
        if (ui.auth != AuthState.Main || ui.state == null) return
        if (mode == "end" && displayedTrackKey.isBlank()) {
            showBanner("Play a track before setting an end-of-track timer.", isError = false)
            return
        }
        cancelSleepTimerJob()
        if (mode == "end") {
            val duration = durationOf(ui.state)
            sleepTimerTrackKey = displayedTrackKey
            sleepTimerPlaying = ui.state.playing == true
            if (duration <= 0L) {
                sleepTimerRemainingMs = null
                _ui.update { it.copy(sleepTimerMode = mode, sleepTimerEndsAt = null) }
                showBanner("Sleep timer set for the end of this track.", isError = false)
                return
            }
            val remaining = max(0L, duration - currentPositionMs())
            sleepTimerRemainingMs = remaining
            val endsAt = clock() + sleepTimerDurationMs(mode, remaining)
            _ui.update { it.copy(sleepTimerMode = mode, sleepTimerEndsAt = endsAt) }
            showBanner("Sleep timer set for the end of this track.", isError = false)
            if (sleepTimerPlaying) scheduleEndOfTrackTimer(endsAt)
            return
        }
        sleepTimerTrackKey = ""
        sleepTimerPlaying = false
        sleepTimerRemainingMs = null
        val duration = sleepTimerDurationMs(mode, 0L)
        val endsAt = clock() + duration
        _ui.update { it.copy(sleepTimerMode = mode, sleepTimerEndsAt = endsAt) }
        showBanner("Sleep timer set for $mode minutes.", isError = false)
        sleepTimerJob = scope.launch {
            delay(duration)
            sleepTimerJob = null
            onSleepTimerFired(mode)
        }
    }

    private fun onSleepTimerFired(mode: String) {
        if (_ui.value.sleepTimerMode != mode) return
        cancelSleepTimerJob()
        sleepTimerTrackKey = ""
        sleepTimerPlaying = false
        sleepTimerRemainingMs = null
        _ui.update { it.copy(sleepTimerMode = "off", sleepTimerEndsAt = null) }
        val ui = _ui.value
        val shouldPause = ui.auth == AuthState.Main &&
            (
                ui.state?.playing == true ||
                    audioWanted ||
                    audioLive ||
                    audioStarting ||
                    pendingStreamStart != null
                )
        if (!shouldPause) {
            showBanner("Sleep timer ended.", isError = false)
            return
        }
        val banner = if (mode == "end") {
            "End of track reached. Sleep timer paused playback."
        } else {
            "Sleep timer ended. Paused."
        }
        if (busy) {
            pendingSleepPause = true
            pendingSleepPauseHadServerPlayback =
                (ui.state?.playing == true && ui.lease != null) || audioLive || audioStarting
            pendingSleepPauseBanner = banner
            prepareLocalPause()
            return
        }
        if (pendingPauseVersion != null) {
            prepareLocalPause()
            showBanner(banner, isError = false)
            return
        }
        pauseEverything(explicit = true)
        showBanner(banner, isError = false)
    }

    // ---- playlist browser ---------------------------------------------------

    fun openPlaylist(item: DiscoveryPlaylist) {
        if (item.uri.isNullOrBlank()) return
        if (!PLAYLIST_URI_REGEX.matches(item.uri)) {
            playUri(item.uri)
            return
        }
        val initial = PlaylistState(
            item = item,
            total = item.tracks ?: 0,
            nextOffset = 0,
        )
        _ui.update { it.copy(playlist = initial) }
        loadPlaylistPage(reset = true)
    }

    fun closePlaylist() {
        playlistJob?.cancel()
        playlistJob = null
        _ui.update { it.copy(playlist = null) }
    }

    fun loadMorePlaylist() {
        val current = _ui.value.playlist ?: return
        if (current.loading || current.loadingMore || !current.hasMore) return
        loadPlaylistPage(reset = false)
    }

    private fun loadPlaylistPage(reset: Boolean) {
        val current = _ui.value.playlist ?: return
        if (current.loading || current.loadingMore) return
        val offset = if (reset) 0 else current.nextOffset
        val item = current.item
        _ui.update { state ->
            val p = state.playlist ?: return@update state
            state.copy(
                playlist = p.copy(
                    items = if (reset) emptyList() else p.items,
                    loading = reset,
                    loadingMore = !reset,
                    hasMore = if (reset) false else p.hasMore,
                    nextOffset = if (reset) 0 else p.nextOffset,
                    total = if (reset) (item.tracks ?: 0) else p.total,
                    error = null,
                    loaded = if (reset) false else p.loaded,
                ),
            )
        }
        playlistJob?.cancel()
        playlistJob = scope.launch {
            try {
                val client = apiOrThrow()
                val data = withContext(ioDispatcher) { client.getPlaylist(item.uri.orEmpty(), offset, PAGE_SIZE) }
                _ui.update { state ->
                    val p = state.playlist ?: return@update state
                    val newItems = p.items + data.items
                    val nextOffset = (data.offset ?: offset) + (data.limit ?: PAGE_SIZE)
                    state.copy(
                        playlist = p.copy(
                            items = newItems,
                            loading = false,
                            loadingMore = false,
                            hasMore = data.hasMore == true,
                            nextOffset = nextOffset,
                            total = data.total ?: p.total,
                            error = null,
                            loaded = true,
                        ),
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                _ui.update { state ->
                    val p = state.playlist ?: return@update state
                    state.copy(
                        playlist = p.copy(
                            loading = false,
                            loadingMore = false,
                            error = discoveryErrorText(e, "Playlist"),
                        ),
                    )
                }
            }
        }
    }

    // ---- artist and album exploration --------------------------------------

    fun openArtist(item: DiscoveryArtist) {
        val uri = item.uri?.trim().orEmpty()
        if (uri.isEmpty() || !ARTIST_URI_REGEX.matches(uri)) return
        val top = _ui.value.activeDetail
        if (top?.kind == "artist" && top.uri == uri) return
        val key = "artist-${++detailSeqCounter}"
        val page = ArtistDetailPage(
            key = key,
            uri = uri,
            name = item.name?.takeIf { it.isNotBlank() } ?: "Artist",
            image = item.image?.takeIf { it.isNotBlank() },
            loading = true,
        )
        _ui.update { it.copy(detailStack = it.detailStack + page) }
        loadArtistPage(key, uri)
    }

    fun openAlbum(item: DiscoveryAlbum) {
        val uri = item.uri?.trim().orEmpty()
        if (uri.isEmpty() || !ALBUM_URI_REGEX.matches(uri)) return
        val top = _ui.value.activeDetail
        if (top?.kind == "album" && top.uri == uri) return
        val key = "album-${++detailSeqCounter}"
        val page = AlbumDetailPage(
            key = key,
            uri = uri,
            name = item.name?.takeIf { it.isNotBlank() } ?: "Album",
            image = item.image?.takeIf { it.isNotBlank() },
            loading = true,
        )
        _ui.update { it.copy(detailStack = it.detailStack + page) }
        loadAlbumPage(key, reset = true)
    }

    fun closeDetail() {
        val top = _ui.value.activeDetail ?: return
        detailJobs.remove(top.key)?.cancel()
        _ui.update { it.copy(detailStack = it.detailStack.dropLast(1)) }
    }

    fun retryDetail() {
        val page = _ui.value.activeDetail ?: return
        if (page.reason != null && !detailUnavailableCanRetry(page.reason)) return
        when (page) {
            is ArtistDetailPage -> loadArtistPage(page.key, page.uri)
            is AlbumDetailPage -> {
                if (page.items.isNotEmpty() && page.hasMore) loadAlbumPage(page.key, reset = false)
                else loadAlbumPage(page.key, reset = true)
            }
        }
    }

    fun loadMoreAlbum() {
        val page = _ui.value.activeDetail as? AlbumDetailPage ?: return
        if (page.loading || page.loadingMore || !page.hasMore || page.unavailable) return
        if (page.reason != null && !detailUnavailableCanRetry(page.reason)) return
        loadAlbumPage(page.key, reset = false)
    }

    private fun loadArtistPage(key: String, uri: String) {
        if (_ui.value.detailStack.none { it.key == key && it is ArtistDetailPage }) return
        _ui.update { state ->
            state.copy(
                detailStack = state.detailStack.map { page ->
                    if (page.key == key && page is ArtistDetailPage) {
                        page.copy(loading = true, error = null, unavailable = false, reason = null)
                    } else {
                        page
                    }
                },
            )
        }
        detailJobs.remove(key)?.cancel()
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().getArtist(uri) }
                _ui.update { state ->
                    if (state.detailStack.none { it.key == key }) return@update state
                    state.copy(
                        detailStack = state.detailStack.map { page ->
                            if (page.key != key || page !is ArtistDetailPage) {
                                page
                            } else if (data.available == true) {
                                page.copy(
                                    loading = false,
                                    error = null,
                                    unavailable = false,
                                    reason = null,
                                    name = data.name?.takeIf { it.isNotBlank() } ?: page.name,
                                    image = data.image?.takeIf { it.isNotBlank() } ?: page.image,
                                    data = data,
                                )
                            } else {
                                page.copy(
                                    loading = false,
                                    unavailable = true,
                                    reason = data.reason,
                                    error = data.error?.takeIf { it.isNotBlank() }
                                        ?: detailUnavailableMessage("artist", data.reason),
                                )
                            }
                        },
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                _ui.update { state ->
                    if (state.detailStack.none { it.key == key }) return@update state
                    state.copy(
                        detailStack = state.detailStack.map { page ->
                            if (page.key == key && page is ArtistDetailPage) {
                                page.copy(loading = false, error = discoveryErrorText(e, "Artist"))
                            } else {
                                page
                            }
                        },
                    )
                }
            } finally {
                if (detailJobs[key] === coroutineContext[Job]) detailJobs.remove(key)
            }
        }
        detailJobs[key] = job
        job.start()
    }

    private fun loadAlbumPage(key: String, reset: Boolean) {
        val current = _ui.value.detailStack.firstOrNull { it.key == key } as? AlbumDetailPage ?: return
        if (!reset && (current.loading || current.loadingMore)) return
        val offset = if (reset) 0 else current.nextOffset
        val uri = current.uri
        _ui.update { state ->
            state.copy(
                detailStack = state.detailStack.map { page ->
                    if (page.key == key && page is AlbumDetailPage) {
                        page.copy(
                            loading = reset,
                            loadingMore = !reset,
                            error = null,
                            unavailable = if (reset) false else page.unavailable,
                            reason = if (reset) null else page.reason,
                            items = if (reset) emptyList() else page.items,
                            hasMore = if (reset) false else page.hasMore,
                            nextOffset = if (reset) 0 else page.nextOffset,
                            total = if (reset) 0 else page.total,
                            data = if (reset) null else page.data,
                        )
                    } else {
                        page
                    }
                },
            )
        }
        detailJobs.remove(key)?.cancel()
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val data = withContext(ioDispatcher) { apiOrThrow().getAlbum(uri, offset, PAGE_SIZE) }
                _ui.update { state ->
                    if (state.detailStack.none { it.key == key }) return@update state
                    state.copy(
                        detailStack = state.detailStack.map { page ->
                            if (page.key != key || page !is AlbumDetailPage) {
                                page
                            } else if (data.available == true) {
                                val nextOffset = (data.offset ?: offset) + (data.limit ?: PAGE_SIZE)
                                page.copy(
                                    loading = false,
                                    loadingMore = false,
                                    error = null,
                                    unavailable = false,
                                    reason = null,
                                    name = data.name?.takeIf { it.isNotBlank() } ?: page.name,
                                    image = data.image?.takeIf { it.isNotBlank() } ?: page.image,
                                    data = data.copy(tracks = emptyList()),
                                    items = if (reset) data.tracks else page.items + data.tracks,
                                    total = data.total ?: page.total,
                                    nextOffset = nextOffset,
                                    hasMore = data.hasMore == true,
                                )
                            } else {
                                page.copy(
                                    loading = false,
                                    loadingMore = false,
                                    unavailable = page.items.isEmpty(),
                                    reason = data.reason,
                                    error = data.error?.takeIf { it.isNotBlank() }
                                        ?: detailUnavailableMessage("album", data.reason),
                                )
                            }
                        },
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.status == 401) return@launch
                _ui.update { state ->
                    if (state.detailStack.none { it.key == key }) return@update state
                    state.copy(
                        detailStack = state.detailStack.map { page ->
                            if (page.key == key && page is AlbumDetailPage) {
                                page.copy(
                                    loading = false,
                                    loadingMore = false,
                                    error = discoveryErrorText(e, "Album"),
                                )
                            } else {
                                page
                            }
                        },
                    )
                }
            } finally {
                if (detailJobs[key] === coroutineContext[Job]) detailJobs.remove(key)
            }
        }
        detailJobs[key] = job
        job.start()
    }

    private val fallbackStreamClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, java.util.concurrent.TimeUnit.SECONDS)
        .readTimeout(0, java.util.concurrent.TimeUnit.MILLISECONDS)
        .build()

    companion object {
        private const val END_OF_TRACK_RESCHEDULE_TOLERANCE_MS = 1500L
        private const val END_OF_TRACK_JUMP_TOLERANCE_MS = 1000L
        private const val END_OF_TRACK_BOUNDARY_TOLERANCE_MS = 1500L
        private const val END_OF_TRACK_SEEK_MATCH_MS = 5500L
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_SESSION_ROLE = "session_role"
        private const val KEY_LISTENER_ID = "listener_id"
        private const val KEY_LISTENER_LEASE = "listener_lease"
        private const val KEY_INTENT_VERSION = "intent_version"
        private const val KEY_RECENT_SEARCHES = "recent_searches"
        private const val KEY_CACHE_HOME = "cache_home_v1"
        private const val KEY_CACHE_HISTORY = "cache_history_v1"
        private const val KEY_CACHE_LIBRARY = "cache_library_v1"
        private const val KEY_CACHE_QUEUE = "cache_queue_v1"
        private const val KEY_PLAYBACK_TRANSPORT = KEY_PLAYBACK_TRANSPORT_PREFERENCE
        private const val KEY_PREFER_WEBRTC = KEY_PREFER_WEBRTC_LEGACY
        private val LISTENER_ID_REGEX = Regex("^[A-Za-z0-9_-]{16,40}$")
        private val PLAYLIST_URI_REGEX = Regex("^spotify:playlist:[A-Za-z0-9]+$")
        private val ARTIST_URI_REGEX = Regex("^spotify:artist:[A-Za-z0-9]+$")
        private val ALBUM_URI_REGEX = Regex("^spotify:album:[A-Za-z0-9]+$")
        private val REPEAT_MODES = setOf("none", "context", "track")
        private const val SPOTIFY_STARTUP_TIMEOUT_MS = 20_000L
        private const val SPOTIFY_STARTUP_POLL_MS = 500L
        private val HOME_RETRY_DELAYS_MS = longArrayOf(1_000L, 2_000L, 4_000L, 8_000L, 12_000L)
        private val HOME_RETRYABLE_ERRORS = setOf(
            "server_error",
            "timeout",
            "request_failed",
            "graphql_error",
            "bridge_unavailable",
            "discovery is unavailable",
            "unavailable",
        )
    }
}

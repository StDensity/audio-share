package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import dev.remoteaudio.control.allowLoopbackHttpUrl
import kotlin.coroutines.ContinuationInterceptor
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

private class FakeEngine : PlaybackEngine {
    data class Start(
        val url: String,
        val title: String,
        val artist: String,
        val album: String,
        val artworkUrl: String,
    )

    data class WebRtcMetadata(
        val title: String,
        val artist: String,
        val album: String,
        val artworkUrl: String,
        val durationMs: Long,
    )

    val starts = mutableListOf<Start>()
    var pauses = 0
    var stops = 0
    var webRtcSupported = false
    var offerResult: Result<String> = Result.success(VALID_WEBRTC_OFFER)
    var answerResult: Result<Unit> = Result.success(Unit)
    var offerCalls = 0
    var answerCalls = 0
    var answerSdp: String? = null
    var stopWebRtcCalls = 0
    var resumeCalls = 0
    var canResumeWebRtc = false
    val metadataUpdates = mutableListOf<WebRtcMetadata>()

    override fun playStream(url: String, title: String, artist: String, album: String, artworkUrl: String) {
        starts.add(Start(url, title, artist, album, artworkUrl))
    }

    override fun pauseLocal() {
        pauses += 1
    }

    override fun stopLocal() {
        stops += 1
    }

    override fun supportsWebRtc(): Boolean = webRtcSupported

    override fun prepareWebRtcOffer(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
        callback: (Result<String>) -> Unit,
    ) {
        offerCalls += 1
        metadataUpdates.add(WebRtcMetadata(title, artist, album, artworkUrl, durationMs))
        callback(offerResult)
    }

    override fun setWebRtcAnswer(sdp: String, callback: (Result<Unit>) -> Unit) {
        answerCalls += 1
        answerSdp = sdp
        callback(answerResult)
    }

    override fun resumeWebRtc(): Boolean {
        resumeCalls += 1
        return canResumeWebRtc
    }

    override fun updateWebRtcMetadata(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
    ) {
        metadataUpdates.add(WebRtcMetadata(title, artist, album, artworkUrl, durationMs))
    }

    override fun stopWebRtc() {
        stopWebRtcCalls += 1
    }

    companion object {
        const val VALID_WEBRTC_OFFER =
            "v=0\r\no=- 1 1 IN IP4 10.0.0.2\r\n" +
                "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
                "a=rtpmap:111 opus/48000/2\r\n" +
                "a=rtcp-mux\r\n" +
                "a=recvonly\r\n" +
                "a=candidate:1 1 udp 1 100.64.0.2 50000 typ host\r\n"
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class ControlControllerTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var scope: CoroutineScope
    private var nowMs = 1_000_000L
    private var elapsedMs = 10_000L

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
    }

    @After
    fun tearDown() {
        runCatching { scope.cancel() }
        server.shutdown()
    }

    private fun childScope(parent: CoroutineScope): CoroutineScope {
        val parentScheduler = (parent.coroutineContext[ContinuationInterceptor] as? TestDispatcher)?.scheduler
            ?: TestCoroutineScheduler()
        return CoroutineScope(
            parent.coroutineContext +
                SupervisorJob(parent.coroutineContext[Job]) +
                UnconfinedTestDispatcher(parentScheduler),
        )
    }

    private fun newController(
        testScope: CoroutineScope,
        autoSync: Boolean = false,
        ioDispatcher: CoroutineDispatcher = Dispatchers.Unconfined,
    ): ControlController {
        val controllerScope = childScope(testScope)
        scope = controllerScope
        return ControlController(
            store = store,
            scope = controllerScope,
            ioDispatcher = ioDispatcher,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = autoSync,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
    }

    private fun waitUntil(timeoutMs: Long = 3000L, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(10)
        }
        assertTrue("condition was not met within ${timeoutMs}ms", condition())
    }

    private fun enqueueLogin() {
        server.enqueue(
            MockResponse()
                .setResponseCode(303)
                .addHeader("Location", "/")
                .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict"),
        )
    }

    private fun login(controller: ControlController) {
        enqueueLogin()
        controller.login(server.url("/").toString(), "secret-token")
        assertEquals(AuthState.Main, controller.ui.value.auth)
    }

    private fun track() = Track(
        title = "Song",
        artist = "Artist",
        album = "Album",
        artworkUrl = "https://images.example/cover.jpg",
        durationMs = 180_000L,
        trackId = "spotify:track:abc",
    )

    private fun state(
        playing: Boolean = false,
        playback: String = if (playing) "playing" else "idle",
        intent: IntentPayload? = null,
        listener: ListenerInfo = ListenerInfo(state = "none"),
        audio: AudioPayload? = null,
        lifecycle: LifecycleStatus = LifecycleStatus(state = "ready"),
        sessionRenewAfterSeconds: Long? = null,
    ) = StatePayload(
        available = true,
        connection = "connected",
        serverTime = "2026-12-18T12:00:00Z",
        playing = playing,
        stopped = false,
        playback = playback,
        track = track(),
        positionMs = 12_000L,
        volume = 0.5,
        repeat = "none",
        capabilities = Capabilities(
            play = true,
            pause = true,
            next = true,
            previous = true,
            seek = true,
            volume = true,
            repeat = true,
        ),
        lifecycle = lifecycle,
        listener = listener,
        intent = intent,
        intentVersion = intent?.version,
        audio = audio,
        sessionAuthenticated = true,
        sessionRenewAfterSeconds = sessionRenewAfterSeconds,
        trackKey = "spotify:track:abc",
    )

    private fun claimResponse(
        leaseId: String = "lease-111",
        generation: Long = 3,
        state: String = "active",
        resumable: Boolean = false,
        requiresExplicitPlay: Boolean = false,
        playing: Boolean = false,
    ): String {
        val streamPath = "/stream?lease=$leaseId&generation=$generation"
        return """
            {
              "leaseId": "$leaseId",
              "generation": $generation,
              "state": "$state",
              "streamPath": "$streamPath",
              "resumable": $resumable,
              "requiresExplicitPlay": $requiresExplicitPlay,
              "playing": $playing,
              "recovery": {"graceMs": 5000, "windowMs": 30000, "autoResume": $resumable}
            }
        """.trimIndent()
    }

    private fun enqueueJson(body: String) {
        server.enqueue(MockResponse().setResponseCode(200).setBody(body))
    }

    private fun setupPlayingController(controller: ControlController, engine: FakeEngine) {
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        enqueueJson(claimResponse())
        enqueueJson(
            """
            {
              "available": true, "connection": "connected", "serverTime": "2026-12-18T12:00:00Z",
              "playing": true, "stopped": false, "playback": "playing", "track": {
                "title": "Song", "artist": "Artist", "album": "Album",
                "artworkUrl": "https://images.example/cover.jpg", "durationMs": 180000, "trackId": "spotify:track:abc"
              },
              "positionMs": 12000, "volume": 0.5, "repeat": "none",
              "capabilities": {"play": true, "pause": true, "next": true, "previous": true, "seek": true, "volume": true, "repeat": true},
              "lifecycle": {"state": "ready"},
              "listener": {"state": "active", "listenerId": "self", "generation": 3},
              "intent": {"kind": "play", "version": 1, "source": "user"},
              "intentVersion": 1,
              "audio": {"leaseId": "lease-111", "generation": 3, "streamPath": "/stream?lease=lease-111&generation=3"},
              "sessionAuthenticated": true, "trackKey": "spotify:track:abc"
            }
            """.trimIndent(),
        )
        controller.togglePlay()
    }

    @Test
    fun loginPlayPauseResumeUsesLeaseIntentAndAuthenticatedStream() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)

        val loginRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/session", loginRequest.requestUrl?.encodedPath)
        val claimRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/listener/claim", claimRequest.requestUrl?.encodedPath)
        val claimBody = Json.parseToJsonElement(claimRequest.body.readUtf8()).jsonObject
        assertTrue(claimBody["listenerId"]!!.jsonPrimitive.content.matches(Regex("^[A-Za-z0-9_-]{16,40}$")))
        assertEquals("false", claimBody["takeover"]!!.jsonPrimitive.content)
        assertNull(claimBody["leaseId"])
        assertEquals("csrf-value", claimRequest.getHeader("X-Control-CSRF"))
        assertNotNull(claimRequest.getHeader("Origin"))

        val playRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/play", playRequest.requestUrl?.encodedPath)
        assertEquals("lease-111", playRequest.getHeader("X-Listener-Lease"))
        assertEquals("3", playRequest.getHeader("X-Listener-Generation"))
        assertEquals("csrf-value", playRequest.getHeader("X-Control-CSRF"))
        assertTrue(playRequest.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        val playBody = Json.parseToJsonElement(playRequest.body.readUtf8()).jsonObject
        assertEquals("1", playBody["intent"]!!.jsonObject["version"]!!.jsonPrimitive.content)
        assertEquals("user", playBody["intent"]!!.jsonObject["source"]!!.jsonPrimitive.content)

        assertEquals(1, engine.starts.size)
        assertEquals("lease-111", controller.ui.value.lease?.leaseId)
        assertEquals(3L, controller.ui.value.lease?.generation)
        assertEquals("active", controller.ui.value.listenerState)
        assertTrue(engine.starts[0].url.startsWith(server.url("/stream").toString()))
        assertTrue(engine.starts[0].url.contains("lease=lease-111&generation=3&ts=$nowMs"))
        assertEquals("Song", engine.starts[0].title)
        assertEquals("Artist", engine.starts[0].artist)
        assertEquals("Album", engine.starts[0].album)
        assertEquals("https://images.example/cover.jpg", engine.starts[0].artworkUrl)
        assertEquals("Connecting audio\u2026", controller.ui.value.audioState)
        assertFalse(controller.ui.value.busy)

        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(AudioTone.Live, controller.ui.value.audioTone)

        // Pause sends a newer user pause intent and pauses the local player.
        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.togglePlay()
        val pauseRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pause", pauseRequest.requestUrl?.encodedPath)
        val pauseBody = Json.parseToJsonElement(pauseRequest.body.readUtf8()).jsonObject
        assertEquals("2", pauseBody["intent"]!!.jsonObject["version"]!!.jsonPrimitive.content)
        assertEquals(1, engine.pauses)
        assertFalse(controller.ui.value.isPlaying)
        assertEquals("Paused", controller.ui.value.audioState)
        assertEquals("2", store.getString("intent_version"))
        assertEquals("lease-111", controller.ui.value.lease?.leaseId)

        // Resume reuses the active lease (no new claim) and increments intent version.
        enqueueJson(
            state(
                playing = true,
                playback = "playing",
                intent = IntentPayload(kind = "play", version = 3, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.togglePlay()
        val resumeRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/play", resumeRequest.requestUrl?.encodedPath)
        val resumeBody = Json.parseToJsonElement(resumeRequest.body.readUtf8()).jsonObject
        assertEquals("3", resumeBody["intent"]!!.jsonObject["version"]!!.jsonPrimitive.content)
        assertEquals(2, engine.starts.size)
        assertEquals(0, server.requestCount - 5)
    }

    @Test
    fun busyTakeoverRequiresExplicitConfirmThenPlays() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)

        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":"listener busy","listener":{"state":"active","listenerId":"another-device-listener-0001","generation":1}}""",
            ),
        )
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        assertEquals(0, engine.starts.size)
        assertEquals("Another device controls audio.", controller.ui.value.listenerNotice?.text)
        assertNull(controller.ui.value.takeover)
        assertNull(controller.ui.value.lease)

        controller.onListenerNoticeAction()
        assertEquals("Move audio from another device?", controller.ui.value.takeover?.title)

        // Queue the takeover claim and the following explicit play intent.
        // They are enqueued before confirm because the controller's synchronous
        // OkHttp calls consume MockWebServer responses in order.
        enqueueJson(claimResponse(leaseId = "lease-222", generation = 4))
        enqueueJson(
            state(
                playing = true,
                playback = "playing",
                intent = IntentPayload(kind = "play", version = 1, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-222", generation = 4, streamPath = "/stream?lease=lease-222&generation=4"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.confirmTakeover()

        val takeoverRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/listener/claim", takeoverRequest.requestUrl?.encodedPath)
        val takeoverBody = Json.parseToJsonElement(takeoverRequest.body.readUtf8()).jsonObject
        assertEquals("true", takeoverBody["takeover"]!!.jsonPrimitive.content)
        assertNull(takeoverBody["leaseId"])
        val playRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/play", playRequest.requestUrl?.encodedPath)
        assertEquals("lease-222", playRequest.getHeader("X-Listener-Lease"))
        assertEquals("4", playRequest.getHeader("X-Listener-Generation"))
        assertEquals(1, engine.starts.size)
        assertTrue(engine.starts[0].url.contains("lease=lease-222&generation=4"))
        assertNull(controller.ui.value.takeover)
        assertNull(controller.ui.value.listenerNotice)
        assertFalse(controller.ui.value.superseded)
        assertEquals("lease-222", controller.ui.value.lease?.leaseId)
    }

    @Test
    fun supersededListenerStopsLocalAudioAndClearsLease() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        repeat(3) { server.takeRequest(1, TimeUnit.SECONDS) } // login, claim, play
        controller.onEnginePlaying()
        assertEquals(0, engine.stops)

        nowMs += 3_000L
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", listenerId = "another-device-listener-0002", generation = 9),
            ),
        )
        assertTrue(controller.ui.value.superseded)
        assertNull(controller.ui.value.lease)
        assertNull(store.getString("listener_lease"))
        assertTrue(controller.ui.value.audioState.contains("Audio moved to another device"))
        assertEquals(1, engine.stops)
        assertEquals("error", controller.ui.value.listenerNotice?.tone)
        assertEquals("Take over", controller.ui.value.listenerNotice?.actionLabel)

        controller.onListenerNoticeAction()
        assertEquals("Move audio from another device?", controller.ui.value.takeover?.title)
        controller.dismissTakeover()
        assertNull(controller.ui.value.takeover)
    }

    @Test
    fun sessionLeaseAndListenerIdPersistAcrossControllerRestart() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        val loginRequest = server.takeRequest(1, TimeUnit.SECONDS) // login
        val originalClaim = server.takeRequest(1, TimeUnit.SECONDS)!!
        val listenerId = Json.parseToJsonElement(originalClaim.body.readUtf8()).jsonObject["listenerId"]!!.jsonPrimitive.content
        server.takeRequest(1, TimeUnit.SECONDS) // play
        val savedLease = controller.ui.value.lease
        assertNotNull(savedLease)
        assertTrue(store.snapshot().keys.containsAll(setOf("server_url", "listener_id", "listener_lease", "cookies", "intent_version")))
        assertFalse(store.snapshot().values.any { it.contains("secret-token") })

        val restoredScope = childScope(backgroundScope)
        val restored = ControlController(
            store = store,
            scope = restoredScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        assertEquals(AuthState.Main, restored.ui.value.auth)
        assertEquals(savedLease, restored.ui.value.lease)
        assertEquals("active", restored.ui.value.listenerState)
        restored.showTab(MainTab.Search)
        enqueueJson(AppJson.encodeToString(StatePayload.serializer(), state(playing = false, listener = ListenerInfo(state = "active"))))
        restored.refreshState()
        val stateRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/state", stateRequest.requestUrl?.encodedPath)
        assertTrue(stateRequest.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        assertEquals("lease-111", stateRequest.getHeader("X-Listener-Lease"))
        assertEquals("3", stateRequest.getHeader("X-Listener-Generation"))
        assertNotNull(restored.ui.value.state)
        restoredScope.cancel()

        // The restored controller still has the same persisted listener id.
        val secondScope = childScope(backgroundScope)
        val second = ControlController(
            store = store,
            scope = secondScope,
            ioDispatcher = Dispatchers.Unconfined,
            normalizeUrl = ::allowLoopbackHttpUrl,
            autoSync = false,
        )
        second.showTab(MainTab.Search)
        second.ingestState(state())
        // Force a new claim after clearing the lease to observe the listener id.
        store.remove("listener_lease")
        val thirdScope = childScope(backgroundScope)
        val third = ControlController(
            store = store,
            scope = thirdScope,
            ioDispatcher = Dispatchers.Unconfined,
            normalizeUrl = ::allowLoopbackHttpUrl,
            autoSync = false,
        )
        third.showTab(MainTab.Search)
        third.ingestState(state())
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"listener busy","listener":{"listenerId":"other-listener-123456","state":"active"}}"""))
        third.togglePlay()
        val claimAgain = server.takeRequest(1, TimeUnit.SECONDS)!!
        val secondListenerId = Json.parseToJsonElement(claimAgain.body.readUtf8()).jsonObject["listenerId"]!!.jsonPrimitive.content
        assertEquals(listenerId, secondListenerId)
        assertNotNull(loginRequest)
        secondScope.cancel()
        thirdScope.cancel()
    }

    @Test
    fun engineErrorClaimsWithinWindowAndRestartsFreshStream() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        repeat(3) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(1, engine.starts.size)

        // Stream error starts the recovery episode.
        controller.onEngineError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED")
        assertEquals(1, engine.stops)
        assertTrue(controller.ui.value.audioState.contains("reconnecting"))
        assertEquals(AudioTone.Error, controller.ui.value.audioTone)

        // Queue the recovery claim before the delayed retry fires; the retry
        // runs synchronously on the test dispatcher once the timer advances.
        enqueueJson(claimResponse(leaseId = "lease-333", generation = 2, resumable = true, playing = true))

        // Advance both the controller monotonic clock and the coroutine timer.
        elapsedMs += 1_600L
        testScheduler.advanceTimeBy(1_501L)
        testScheduler.runCurrent()

        val recoveryClaim = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/listener/claim", recoveryClaim.requestUrl?.encodedPath)
        val claimBody = Json.parseToJsonElement(recoveryClaim.body.readUtf8()).jsonObject
        assertEquals("lease-111", claimBody["leaseId"]!!.jsonPrimitive.content)
        assertEquals("3", claimBody["generation"]!!.jsonPrimitive.content)
        assertTrue(claimBody["gapMs"]!!.jsonPrimitive.content.toLong() >= 1500L)
        assertEquals("false", claimBody["takeover"]!!.jsonPrimitive.content)

        assertEquals(2, engine.starts.size)
        assertTrue(engine.starts[1].url.contains("lease=lease-333&generation=2"))
        assertEquals("lease-333", controller.ui.value.lease?.leaseId)
        assertEquals(2L, controller.ui.value.lease?.generation)
        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(1, engine.stops)
    }

    @Test
    fun recoveryWindowExpiryRequiresExplicitPlay() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        repeat(3) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        controller.onEngineError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED")

        elapsedMs += 31_000L
        testScheduler.advanceTimeBy(1_501L)
        testScheduler.runCurrent()

        assertTrue(controller.ui.value.audioState.contains("Connection lost"))
        assertEquals(AudioTone.Error, controller.ui.value.audioTone)
        // No claim request was made after the window expired.
        assertEquals(0, server.requestCount - 3)
    }

    @Test
    fun takeoverAfterRecoveryBusyDoesNotStartAudioUntilExplicitPlay() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        repeat(3) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        controller.onEngineError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED")

        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":"listener busy","listener":{"state":"active","listenerId":"other-device-listener-0003","generation":2}}""",
            ),
        )
        elapsedMs += 1_600L
        testScheduler.advanceTimeBy(1_501L)
        testScheduler.runCurrent()
        val recoveryClaim = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/listener/claim", recoveryClaim.requestUrl?.encodedPath)
        assertEquals(1, engine.starts.size)
        assertNotNull(controller.ui.value.listenerNotice)

        controller.onListenerNoticeAction()
        enqueueJson(claimResponse(leaseId = "lease-444", generation = 5))
        controller.confirmTakeover()
        val takeoverClaim = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/listener/claim", takeoverClaim.requestUrl?.encodedPath)
        val takeoverBody = Json.parseToJsonElement(takeoverClaim.body.readUtf8()).jsonObject
        assertEquals("true", takeoverBody["takeover"]!!.jsonPrimitive.content)
        assertEquals(1, engine.starts.size) // no automatic audio after a recovery-triggered takeover
        assertEquals("lease-444", controller.ui.value.lease?.leaseId)
        assertEquals(5L, controller.ui.value.lease?.generation)
        assertTrue(controller.ui.value.audioState.contains("Press play to resume"))
        assertFalse(controller.ui.value.busy)
    }

    @Test
    fun pausedStateKeepsTrackMetadataForNowPlaying() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(
            state(
                playing = false,
                playback = "idle",
                listener = ListenerInfo(state = "active", listenerId = "self"),
            ),
        )
        assertEquals("idle", controller.ui.value.playback)
        assertEquals("Song", controller.ui.value.displayedTrack?.title)
        assertEquals("Song", trackDisplay(controller.ui.value.playback, controller.ui.value.displayedTrack).first)

        controller.ingestState(
            state(
                playing = false,
                playback = "paused",
                listener = ListenerInfo(state = "active", listenerId = "self"),
            ),
        )
        assertEquals("paused", controller.ui.value.playback)
        assertEquals("Song", controller.ui.value.displayedTrack?.title)
        assertEquals("Song", trackDisplay(controller.ui.value.playback, controller.ui.value.displayedTrack).first)
    }

    @Test
    fun refreshCurrentRefreshesStateAndActiveTab() = runTest {
        val controller = newController(backgroundScope)
        val queueJson = """{"available":true,"current":null,"nextUp":[],"queue":[]}"""
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson(queueJson)
        controller.showTab(MainTab.Queue)
        assertEquals("/api/session", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("/api/queue", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)

        enqueueJson(AppJson.encodeToString(StatePayload.serializer(), state()))
        enqueueJson(queueJson)
        controller.refreshCurrent()
        val paths = mutableListOf<String>()
        repeat(2) {
            val request = server.takeRequest(1, TimeUnit.SECONDS) ?: return@repeat
            paths += request.requestUrl?.encodedPath.orEmpty()
        }
        assertTrue(paths.contains("/api/state"))
        assertTrue(paths.contains("/api/queue"))
    }

    @Test
    fun searchTabRetapRequestsFocusOnlyWhenAlreadySelected() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        assertEquals(0, controller.ui.value.searchFocusNonce)

        // First tap from another tab switches without requesting focus or IME.
        controller.showTab(MainTab.Search)
        assertEquals(MainTab.Search, controller.ui.value.activeTab)
        assertEquals(0, controller.ui.value.searchFocusNonce)

        // Re-tapping the already selected Search tab requests focus/IME explicitly.
        controller.showTab(MainTab.Search)
        assertEquals(1, controller.ui.value.searchFocusNonce)

        // Returning from an overlay must not request focus again.
        controller.openPlayer()
        controller.closePlayer()
        assertEquals(1, controller.ui.value.searchFocusNonce)

        // Switching away and back is a fresh first tap, not a re-tap.
        controller.showTab(MainTab.Home)
        controller.showTab(MainTab.Search)
        assertEquals(1, controller.ui.value.searchFocusNonce)

        // Selecting Search through an open player overlay only closes the overlay.
        controller.openPlayer()
        controller.showTab(MainTab.Search)
        assertEquals(1, controller.ui.value.searchFocusNonce)
    }

    @Test
    fun recommendationsLoadAsPlayableShelvesWithoutTouchingHome() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        assertEquals("/api/session", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)

        enqueueJson(
            """
            {
              "available": true,
              "sections": [
                {
                  "title": "Made for You",
                  "items": [
                    {
                      "kind": "playlist",
                      "uri": "spotify:playlist:fixturemix",
                      "name": "Fixture Daily Mix",
                      "owner": "Listener",
                      "tracks": 30
                    }
                  ]
                }
              ]
            }
            """.trimIndent(),
        )
        controller.loadRecommendations(true)
        assertEquals("/api/recommendations", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        val shelf = controller.ui.value.recommendations.single()
        assertEquals("Made for You", shelf.title)
        assertEquals("Fixture Daily Mix", shelf.items.single().name)
        assertEquals("playlist", shelf.items.single().kind)
        assertNull(controller.ui.value.homeStatus)
        assertNull(controller.ui.value.banner)
    }

    @Test
    fun unavailableOrFailedRecommendationsRetryOnLaterHomeVisitsWithoutHotLoop() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        assertEquals("/api/session", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)

        enqueueJson("""{"available":true,"playlists":[],"recent":[],"liked":[]}""")
        enqueueJson("""{"available":false,"error":"temporarily unavailable"}""")
        controller.showTab(MainTab.Home)
        assertEquals("/api/home", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals(
            "/api/recommendations",
            server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath,
        )
        assertTrue(controller.ui.value.recommendations.isEmpty())

        // State updates on Home must not hot-loop a failed shelf request.
        controller.ingestState(state())
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))

        // A later Home visit retries after an explicit unavailable response.
        server.enqueue(
            MockResponse().setResponseCode(503).setBody("""{"error":"recommendations unavailable"}"""),
        )
        controller.showTab(MainTab.Search)
        controller.showTab(MainTab.Home)
        assertEquals(
            "/api/recommendations",
            server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath,
        )
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
        assertTrue(controller.ui.value.recommendations.isEmpty())

        // Another visit retries after the error and latches only on success.
        enqueueJson(
            """
            {
              "available": true,
              "sections": [
                {
                  "title": "Made for You",
                  "items": [
                    {
                      "kind": "playlist",
                      "uri": "spotify:playlist:fixturemix",
                      "name": "Fixture Daily Mix"
                    }
                  ]
                }
              ]
            }
            """.trimIndent(),
        )
        controller.showTab(MainTab.Search)
        controller.showTab(MainTab.Home)
        assertEquals(
            "/api/recommendations",
            server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath,
        )
        assertEquals("Made for You", controller.ui.value.recommendations.single().title)

        controller.showTab(MainTab.Search)
        controller.showTab(MainTab.Home)
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
    }

    @Test
    fun libraryDefaultsToPlaylistsAndExplicitTabsStillSwitch() = runTest {
        val controller = newController(backgroundScope)
        assertEquals(LibraryTab.Playlists, controller.ui.value.libraryTab)

        controller.showTab(MainTab.Library)
        assertEquals(LibraryTab.Playlists, controller.ui.value.libraryTab)

        controller.setLibraryFilter("jazz")
        assertEquals("jazz", controller.ui.value.libraryFilter)
        controller.setLibraryTab(LibraryTab.History)
        assertEquals(LibraryTab.History, controller.ui.value.libraryTab)
        assertEquals("", controller.ui.value.libraryFilter)

        controller.setLibraryTab(LibraryTab.Liked)
        assertEquals(LibraryTab.Liked, controller.ui.value.libraryTab)
        assertEquals("", controller.ui.value.libraryFilter)
    }

    @Test
    fun artistAndAlbumDetailsLoadNavigatePageAndIgnoreInvalidUris() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        controller.openArtist(DiscoveryArtist(uri = "https://evil.example/artist", name = "Bad"))
        controller.openAlbum(DiscoveryAlbum(uri = "spotify:artist:notalbum", name = "Bad"))
        assertNull(controller.ui.value.activeDetail)
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))

        enqueueJson(
            """
            {
              "available": true,
              "uri": "spotify:artist:artist1",
              "name": "Fixture Artist",
              "image": "https://i.scdn.co/image/artist",
              "monthlyListeners": 1234567,
              "topTracks": [
                {"uri": "spotify:track:top1", "name": "Popular One", "artists": ["Fixture Artist"], "album": "Fixture Album", "durationMs": 210000}
              ],
              "albums": [
                {"uri": "spotify:album:album1", "name": "Fixture Album", "artists": ["Fixture Artist"], "year": 2024, "albumType": "ALBUM"}
              ],
              "relatedArtists": [
                {"uri": "spotify:artist:related1", "name": "Related Fixture"}
              ]
            }
            """.trimIndent(),
        )
        controller.openArtist(DiscoveryArtist(uri = "spotify:artist:artist1", name = "Fixture Artist"))
        val artistRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/artist", artistRequest.requestUrl?.encodedPath)
        assertEquals("spotify:artist:artist1", artistRequest.requestUrl?.queryParameter("uri"))
        val artistPage = controller.ui.value.activeDetail as ArtistDetailPage
        assertFalse(artistPage.loading)
        assertEquals("Fixture Artist", artistPage.name)
        assertEquals(1234567L, artistPage.data?.monthlyListeners)
        assertEquals("Popular One", artistPage.data?.topTracks?.single()?.name)
        assertEquals("Fixture Album", artistPage.data?.albums?.single()?.name)
        assertEquals("Related Fixture", artistPage.data?.relatedArtists?.single()?.name)

        enqueueJson(
            """
            {
              "available": true,
              "uri": "spotify:album:album1",
              "name": "Fixture Album",
              "image": "https://i.scdn.co/image/album",
              "artists": [{"uri": "spotify:artist:artist1", "name": "Fixture Artist"}],
              "releaseDate": "2024-05-10",
              "year": 2024,
              "albumType": "ALBUM",
              "copyrights": ["\u2117 2024 Fixture Records"],
              "tracks": [
                {"uri": "spotify:track:t1", "name": "Track One", "artists": ["Fixture Artist"], "album": "Fixture Album", "durationMs": 180000},
                {"uri": "spotify:track:t2", "name": "Track Two", "artists": ["Fixture Artist"], "album": "Fixture Album", "durationMs": 200000, "playable": false}
              ],
              "offset": 0,
              "limit": 50,
              "total": 3,
              "hasMore": true
            }
            """.trimIndent(),
        )
        controller.openAlbum(DiscoveryAlbum(uri = "spotify:album:album1", name = "Fixture Album"))
        val albumRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/album", albumRequest.requestUrl?.encodedPath)
        assertEquals("spotify:album:album1", albumRequest.requestUrl?.queryParameter("uri"))
        assertEquals("0", albumRequest.requestUrl?.queryParameter("offset"))
        assertEquals("50", albumRequest.requestUrl?.queryParameter("limit"))
        val albumPage = controller.ui.value.activeDetail as AlbumDetailPage
        assertEquals(listOf("artist", "album"), controller.ui.value.detailStack.map { it.kind })
        assertEquals("Fixture Album", albumPage.name)
        assertEquals("2024-05-10", albumPage.data?.releaseDate)
        assertEquals("Fixture Artist", albumPage.data?.artists?.single()?.name)
        assertEquals("spotify:artist:artist1", albumPage.data?.artists?.single()?.uri)
        assertEquals(listOf("Track One", "Track Two"), albumPage.items.map { it.name })
        assertEquals(false, albumPage.items[1].playable)
        assertEquals(3, albumPage.total)
        assertTrue(albumPage.hasMore)
        assertEquals(50, albumPage.nextOffset)

        enqueueJson(
            """
            {
              "available": true,
              "uri": "spotify:album:album1",
              "name": "Fixture Album",
              "artists": [{"uri": "spotify:artist:artist1", "name": "Fixture Artist"}],
              "tracks": [{"uri": "spotify:track:t3", "name": "Track Three", "artists": ["Fixture Artist"], "album": "Fixture Album", "durationMs": 210000}],
              "offset": 50,
              "limit": 50,
              "total": 3,
              "hasMore": false
            }
            """.trimIndent(),
        )
        controller.loadMoreAlbum()
        val moreRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/album", moreRequest.requestUrl?.encodedPath)
        assertEquals("50", moreRequest.requestUrl?.queryParameter("offset"))
        val paged = controller.ui.value.activeDetail as AlbumDetailPage
        assertEquals(listOf("Track One", "Track Two", "Track Three"), paged.items.map { it.name })
        assertFalse(paged.hasMore)

        controller.closeDetail()
        val backToArtist = controller.ui.value.activeDetail as ArtistDetailPage
        assertEquals("Fixture Artist", backToArtist.name)
        assertTrue(backToArtist.data?.topTracks?.isNotEmpty() == true)
        controller.closeDetail()
        assertNull(controller.ui.value.activeDetail)
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
    }

    @Test
    fun detailUnavailableAndFailedStatesAreReportedAndRetryable() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        enqueueJson(
            """{"available":false,"reason":"not_found","error":"This artist is not available on Spotify.","uri":"spotify:artist:missing","topTracks":[],"albums":[],"relatedArtists":[]}""",
        )
        controller.openArtist(DiscoveryArtist(uri = "spotify:artist:missing", name = "Missing Artist"))
        server.takeRequest(1, TimeUnit.SECONDS)!!
        val missing = controller.ui.value.activeDetail as ArtistDetailPage
        assertTrue(missing.unavailable)
        assertEquals("not_found", missing.reason)
        assertEquals("This artist is not available on Spotify.", missing.error)
        controller.closeDetail()

        server.enqueue(MockResponse().setResponseCode(503).setBody("""{"error":"discovery is unavailable"}"""))
        controller.openAlbum(DiscoveryAlbum(uri = "spotify:album:album1", name = "Fixture Album"))
        server.takeRequest(1, TimeUnit.SECONDS)!!
        val failed = controller.ui.value.activeDetail as AlbumDetailPage
        assertFalse(failed.loading)
        assertFalse(failed.unavailable)
        assertTrue(failed.error!!.contains("unavailable"))

        enqueueJson(
            """{"available":true,"uri":"spotify:album:album1","name":"Fixture Album","artists":[],"tracks":[],"offset":0,"limit":50,"total":0,"hasMore":false}""",
        )
        controller.retryDetail()
        val retryRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/album", retryRequest.requestUrl?.encodedPath)
        val retried = controller.ui.value.activeDetail as AlbumDetailPage
        assertNull(retried.error)
        assertEquals("Fixture Album", retried.name)
    }

    @Test
    fun nestedDetailNavigationDoesNotCancelAlbumPagingOrLeaveLoadingStuck() = runTest {
        val controller = newController(backgroundScope, ioDispatcher = Dispatchers.IO)
        enqueueLogin()
        controller.login(server.url("/").toString(), "secret-token")
        waitUntil { controller.ui.value.auth == AuthState.Main }
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        enqueueJson(
            """
            {
              "available": true,
              "uri": "spotify:album:album1",
              "name": "Fixture Album",
              "artists": [{"uri": "spotify:artist:artist1", "name": "Fixture Artist"}],
              "tracks": [{"uri": "spotify:track:t1", "name": "Track One", "artists": ["Fixture Artist"]}],
              "offset": 0,
              "limit": 50,
              "total": 2,
              "hasMore": true
            }
            """.trimIndent(),
        )
        controller.openAlbum(DiscoveryAlbum(uri = "spotify:album:album1", name = "Fixture Album"))
        waitUntil {
            val page = controller.ui.value.activeDetail as? AlbumDetailPage
            page != null && !page.loading && page.items.size == 1
        }
        server.takeRequest(1, TimeUnit.SECONDS)!!

        server.enqueue(
            MockResponse()
                .setBody(
                    """
                    {
                      "available": true,
                      "uri": "spotify:album:album1",
                      "name": "Fixture Album",
                      "artists": [{"uri": "spotify:artist:artist1", "name": "Fixture Artist"}],
                      "tracks": [{"uri": "spotify:track:t2", "name": "Track Two", "artists": ["Fixture Artist"]}],
                      "offset": 50,
                      "limit": 50,
                      "total": 2,
                      "hasMore": false
                    }
                    """.trimIndent(),
                )
                .setBodyDelay(400, TimeUnit.MILLISECONDS),
        )
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "available": true,
                  "uri": "spotify:artist:artist1",
                  "name": "Fixture Artist",
                  "topTracks": [],
                  "albums": [],
                  "relatedArtists": []
                }
                """.trimIndent(),
            ),
        )
        controller.loadMoreAlbum()
        waitUntil {
            val page = controller.ui.value.activeDetail as? AlbumDetailPage
            page?.loadingMore == true
        }
        val pagingRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("50", pagingRequest.requestUrl?.queryParameter("offset"))

        controller.openArtist(DiscoveryArtist(uri = "spotify:artist:artist1", name = "Fixture Artist"))
        waitUntil {
            val page = controller.ui.value.activeDetail as? ArtistDetailPage
            page != null && !page.loading && page.data != null
        }
        assertEquals(listOf("album", "artist"), controller.ui.value.detailStack.map { it.kind })
        assertTrue((controller.ui.value.detailStack.first() as AlbumDetailPage).loadingMore)

        waitUntil {
            val album = controller.ui.value.detailStack.first() as AlbumDetailPage
            (!album.loadingMore) && album.items.size == 2 && !album.hasMore
        }
        controller.closeDetail()
        val backToAlbum = controller.ui.value.activeDetail as AlbumDetailPage
        assertFalse(backToAlbum.loadingMore)
        assertEquals(listOf("Track One", "Track Two"), backToAlbum.items.map { it.name })
        assertFalse(backToAlbum.hasMore)
    }

    @Test
    fun nonRetryableAlbumLoadMoreFailureDoesNotRetryOrLeakLoadingState() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        enqueueJson(
            """
            {
              "available": true,
              "uri": "spotify:album:album1",
              "name": "Fixture Album",
              "artists": [],
              "tracks": [{"uri": "spotify:track:t1", "name": "Track One", "artists": ["Fixture Artist"]}],
              "offset": 0,
              "limit": 50,
              "total": 2,
              "hasMore": true
            }
            """.trimIndent(),
        )
        controller.openAlbum(DiscoveryAlbum(uri = "spotify:album:album1", name = "Fixture Album"))
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertTrue((controller.ui.value.activeDetail as AlbumDetailPage).hasMore)

        enqueueJson(
            """{"available":false,"reason":"not_found","error":"This album is not available on Spotify.","tracks":[],"offset":50,"limit":50,"total":0,"hasMore":false}""",
        )
        controller.loadMoreAlbum()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        val page = controller.ui.value.activeDetail as AlbumDetailPage
        assertFalse(page.loadingMore)
        assertEquals("not_found", page.reason)
        assertEquals("This album is not available on Spotify.", page.error)
        assertEquals(listOf("Track One"), page.items.map { it.name })

        val requestCount = server.requestCount
        controller.retryDetail()
        controller.loadMoreAlbum()
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
        assertEquals(requestCount, server.requestCount)
        assertEquals(1, (controller.ui.value.activeDetail as AlbumDetailPage).items.size)
    }

    @Test
    fun streamStartWatchdogRecoversAStalledAttach() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        repeat(3) { server.takeRequest(1, TimeUnit.SECONDS) }
        assertEquals(1, engine.starts.size)

        // No engine onEnginePlaying callback arrives; the 12 s start watchdog
        // treats the stalled stream attach as an interruption.
        testScheduler.advanceTimeBy(12_001L)
        testScheduler.runCurrent()
        assertEquals(1, engine.stops)
        assertTrue(controller.ui.value.audioState.contains("reconnecting"))
        assertEquals(AudioTone.Error, controller.ui.value.audioTone)
    }

    private fun playingState(
        title: String = "Song",
        trackKey: String = "spotify:track:abc",
        intentVersion: Long? = 1,
    ): String {
        val jsonTrack = track().copy(
            title = title,
            trackId = "spotify:track:${trackKey.substringAfterLast(':')}",
            uri = trackKey,
        )
        val payload = state(
            playing = true,
            playback = "playing",
            intent = intentVersion?.let { IntentPayload(kind = "play", version = it, source = "user") },
            listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
            audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
        ).copy(track = jsonTrack, trackKey = trackKey)
        return AppJson.encodeToString(StatePayload.serializer(), payload)
    }

    private fun prepareWebRtcPlayback(
        controller: ControlController,
        engine: FakeEngine,
        queueStatus: String = """{"enabled":true}""",
        queueAnswer: String = """{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""",
        preference: PlaybackTransportPreference = PlaybackTransportPreference.WebRtc,
    ) {
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        controller.setPlaybackTransportPreference(preference)
        enqueueJson(claimResponse())
        enqueueJson(playingState())
        enqueueJson(queueStatus)
        if (queueStatus.contains("\"enabled\":true")) enqueueJson(queueAnswer)
        controller.togglePlay()
    }

    private fun feedWebRtcStats(
        controller: ControlController,
        packetsReceived: Long,
        bytesReceived: Long,
        packetsLost: Long,
        concealedSamples: Long,
        totalSamplesReceived: Long,
        jitterMs: Double? = null,
        jitterBufferDelaySeconds: Double? = null,
        jitterBufferEmittedCount: Long? = null,
    ) {
        controller.onWebRtcStats(
            WebRtcRtpStats(
                packetsReceived = packetsReceived,
                bytesReceived = bytesReceived,
                packetsLost = packetsLost,
                jitterMs = jitterMs,
                concealedSamples = concealedSamples,
                totalSamplesReceived = totalSamplesReceived,
                jitterBufferDelaySeconds = jitterBufferDelaySeconds,
                jitterBufferEmittedCount = jitterBufferEmittedCount,
            ),
        )
    }

    @Test
    fun autoIsDefaultLegacyTrueMapsExplicitWebRtcAndPreferencePersists() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        setupPlayingController(controller, engine)
        repeat(3) { server.takeRequest(1, TimeUnit.SECONDS) }
        assertEquals(PlaybackTransportPreference.Auto, controller.ui.value.transportPreference)
        assertTrue(controller.ui.value.webrtcPreferred)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertEquals(1, engine.starts.size)
        assertEquals(0, engine.offerCalls)
        assertEquals(3, server.requestCount)

        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Http)
        assertEquals(PlaybackTransportPreference.Http, controller.ui.value.transportPreference)
        assertEquals("http", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertNull(store.getString(KEY_PREFER_WEBRTC_LEGACY))
        assertFalse(controller.ui.value.webrtcPreferred)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.WebRtc)
        assertEquals("webrtc", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertTrue(controller.ui.value.webrtcPreferred)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Auto)
        assertEquals("auto", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))

        val restoredScope = childScope(backgroundScope)
        val restored = ControlController(
            store = store,
            scope = restoredScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        assertEquals(PlaybackTransportPreference.Auto, restored.ui.value.transportPreference)
        restoredScope.cancel()

        store.remove(KEY_PLAYBACK_TRANSPORT_PREFERENCE)
        store.putString(KEY_PREFER_WEBRTC_LEGACY, "true")
        val legacyScope = childScope(backgroundScope)
        val legacy = ControlController(
            store = store,
            scope = legacyScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        assertEquals(PlaybackTransportPreference.WebRtc, legacy.ui.value.transportPreference)
        legacyScope.cancel()

        store.putString(KEY_PLAYBACK_TRANSPORT_PREFERENCE, "auto")
        val overrideScope = childScope(backgroundScope)
        val override = ControlController(
            store = store,
            scope = overrideScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        assertEquals(PlaybackTransportPreference.Auto, override.ui.value.transportPreference)
        overrideScope.cancel()
    }

    @Test
    fun autoStartsWebRtcFirstAndExplicitWebRtcUsesContractHeadersWithoutTrackRestart() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)

        assertEquals(PlaybackTransportPreference.Auto, controller.ui.value.transportPreference)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals("WebRTC", controller.ui.value.activeTransportLabel)
        assertEquals("Connecting WebRTC\u2026", controller.ui.value.audioState)
        assertEquals(0, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(1, engine.answerCalls)
        assertEquals(5, server.requestCount)

        val loginRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/session", loginRequest.requestUrl?.encodedPath)
        assertEquals("/api/listener/claim", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("/api/play", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        val statusRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", statusRequest.method)
        assertEquals("/api/webrtc/status", statusRequest.requestUrl?.encodedPath)
        assertEquals("lease-111", statusRequest.getHeader("X-Listener-Lease"))
        assertEquals("3", statusRequest.getHeader("X-Listener-Generation"))
        assertNotNull(statusRequest.getHeader("Origin"))
        assertTrue(statusRequest.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        val offerRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", offerRequest.method)
        assertEquals("/api/webrtc/offer", offerRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", offerRequest.getHeader("X-Control-CSRF"))
        assertEquals("lease-111", offerRequest.getHeader("X-Listener-Lease"))
        assertEquals("3", offerRequest.getHeader("X-Listener-Generation"))
        assertNotNull(offerRequest.getHeader("Origin"))
        val offerBody = Json.parseToJsonElement(offerRequest.body.readUtf8()).jsonObject
        assertEquals("offer", offerBody["type"]!!.jsonPrimitive.content)
        assertEquals(FakeEngine.VALID_WEBRTC_OFFER, offerBody["sdp"]!!.jsonPrimitive.content)

        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        assertFalse(controller.ui.value.autoRecoveryVerifying)
        val storedBefore = store.snapshot().toString()
        assertFalse(storedBefore.contains("v=0"))
        assertFalse(controller.ui.value.toString().contains("v=0"))

        val requestCountBeforeTrackChange = server.requestCount
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                intent = IntentPayload(kind = "play", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def"),
                trackKey = "spotify:track:def",
            ),
        )
        assertEquals(2, engine.metadataUpdates.size)
        assertEquals("Song", engine.metadataUpdates[0].title)
        assertEquals("Next Song", engine.metadataUpdates[1].title)
        assertEquals(0, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(1, engine.answerCalls)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(requestCountBeforeTrackChange, server.requestCount)

        // Explicitly selecting HTTP while live WebRTC is running switches to HTTP.
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Http)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals(1, engine.starts.size)
    }

    @Test
    fun webRtcDisabledOrFailedOfferFallsBackToHttpWithReasonAndStaysBounded() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(
            controller,
            engine,
            queueStatus = """{"enabled":false}""",
            preference = PlaybackTransportPreference.Auto,
        )

        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertTrue(controller.ui.value.transportFallbackReason.isNotBlank())
        assertTrue(controller.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        assertTrue(controller.ui.value.banner?.text?.contains("retry WebRTC") == true)
        assertEquals(1, engine.starts.size)
        assertEquals(0, engine.offerCalls)
        assertTrue(engine.stopWebRtcCalls >= 1)
        val paths = (1..4).map { server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath }
        assertEquals(
            listOf("/api/session", "/api/listener/claim", "/api/play", "/api/webrtc/status"),
            paths,
        )
        // No offer was posted after the disabled status response.
        assertEquals(4, server.requestCount)

        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        val beforeTrackChange = server.requestCount
        // Wall-clock jumps must not reset the monotonic fallback budget/cooldown.
        nowMs += 1_000_000L
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def"),
                trackKey = "spotify:track:def",
            ),
        )
        assertEquals(2, engine.starts.size)
        assertEquals(0, engine.offerCalls)
        assertEquals(beforeTrackChange, server.requestCount)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertTrue(controller.ui.value.transportFallback)

        // Selecting HTTP only clears the temporary fallback state and label.
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Http)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertTrue(controller.ui.value.transportFallbackReason.isBlank())
    }

    @Test
    fun webRtcOfferFailureInAutoFallsBackWithoutLeakingSdp() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Auto)
        enqueueJson(claimResponse())
        enqueueJson(playingState())
        enqueueJson("""{"enabled":true}""")
        server.enqueue(
            MockResponse().setResponseCode(500).setBody("""{"error":"secret-offer-sdp v=0"}"""),
        )
        controller.togglePlay()

        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertTrue(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.contains("couldn't start"))
        assertTrue(controller.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        assertEquals(1, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(0, engine.answerCalls)
        assertFalse(controller.ui.value.toString().contains("secret-offer-sdp"))
        assertFalse(controller.ui.value.banner?.text?.contains("secret-offer-sdp") == true)
        assertFalse(store.snapshot().toString().contains("secret-offer-sdp"))
        assertFalse(store.snapshot().toString().contains("v=0"))
    }

    @Test
    fun httpOnlyNeverCallsWebRtcStatusOfferOrStats() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Http)
        enqueueJson(claimResponse())
        enqueueJson(playingState())
        controller.togglePlay()

        assertEquals(PlaybackTransportPreference.Http, controller.ui.value.transportPreference)
        assertFalse(controller.ui.value.webrtcPreferred)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals(1, engine.starts.size)
        assertEquals(0, engine.offerCalls)
        assertEquals(0, engine.answerCalls)
        assertEquals(3, server.requestCount)
        controller.onEnginePlaying()
        feedWebRtcStats(
            controller,
            packetsReceived = 100L,
            bytesReceived = 10_000L,
            packetsLost = 50L,
            concealedSamples = 1000L,
            totalSamplesReceived = 1000L,
        )
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertEquals(1, engine.starts.size)
        assertEquals(3, server.requestCount)
    }

    @Test
    fun webRtcPauseResumeReusesConnectionAndTakeoverClearsStats() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        engine.canResumeWebRtc = true
        prepareWebRtcPlayback(controller, engine)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)

        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.togglePlay()
        assertEquals(1, engine.pauses)
        server.takeRequest(1, TimeUnit.SECONDS) // pause
        assertTrue(controller.ui.value.webRtcStatsPaused)
        assertEquals("Playback paused \u2014 WebRTC statistics are paused.", controller.connectionDetails().status)

        enqueueJson(playingState(intentVersion = 3))
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS) // play
        assertEquals(1, engine.resumeCalls)
        assertEquals(1, engine.offerCalls)
        assertEquals(7, server.requestCount) // login, claim, play, status, offer, pause, play
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals("Connecting WebRTC\u2026", controller.ui.value.audioState)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertNull(controller.ui.value.webRtcStats)
        // Resume only becomes live after fresh media progress is reported.
        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)

        feedWebRtcStats(
            controller,
            packetsReceived = 1000L,
            bytesReceived = 100_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 100_000L,
        )
        assertNotNull(controller.ui.value.webRtcStats)

        nowMs += 3_000L
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", listenerId = "another-device-listener-0009", generation = 4),
            ),
        )
        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertEquals("Not active", controller.ui.value.activeTransportLabel)
        assertEquals(1, engine.stops)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertEquals(PlaybackTransportPreference.WebRtc, controller.ui.value.transportPreference)
        assertEquals("No active playback transport.", controller.connectionDetails().status)
    }

    @Test
    fun explicitWebRtcResumeTimeoutAndErrorDoNotSilentlySwitchToHttp() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        engine.canResumeWebRtc = true
        prepareWebRtcPlayback(controller, engine)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()

        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        enqueueJson(playingState(intentVersion = 3))
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals("Connecting WebRTC\u2026", controller.ui.value.audioState)
        assertEquals(1, engine.resumeCalls)

        testScheduler.advanceTimeBy(8_001L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertEquals(0, engine.starts.size)
        assertTrue(controller.ui.value.webRtcTrouble)
        assertTrue(controller.ui.value.webRtcTroubleReason.contains("resume timed out"))
        assertTrue(controller.connectionDetails().showSwitchToHttp)
        assertEquals(PlaybackTransportPreference.WebRtc, controller.ui.value.transportPreference)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals(7, server.requestCount)

        // Playing again retries explicit WebRTC rather than falling back to HTTP.
        enqueueJson(playingState(intentVersion = 4))
        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        controller.togglePlay()
        assertEquals("/api/play", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("/api/webrtc/status", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("/api/webrtc/offer", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(0, engine.starts.size)
        assertEquals(2, engine.offerCalls)

        // A live error offers Switch to HTTP; recovery stays in explicit WebRTC.
        controller.onEnginePlaying()
        controller.onEngineError("webrtc")
        assertTrue(controller.ui.value.webRtcTrouble)
        assertTrue(controller.connectionDetails().showSwitchToHttp)
        assertEquals(0, engine.starts.size)
        enqueueJson(claimResponse(leaseId = "lease-222", generation = 5, resumable = true, playing = true))
        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        elapsedMs += 1_600L
        testScheduler.advanceTimeBy(1_501L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(0, engine.starts.size)
        assertEquals(3, engine.offerCalls)
    }

    @Test
    fun autoResumeTimeoutAndErrorFallBackToHttpWithMessage() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        engine.canResumeWebRtc = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()

        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        enqueueJson(playingState(intentVersion = 3))
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals("Connecting WebRTC\u2026", controller.ui.value.audioState)
        assertEquals(1, engine.resumeCalls)
        assertEquals(1, engine.offerCalls)

        testScheduler.advanceTimeBy(8_001L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertTrue(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.contains("resume timed out"))
        assertTrue(controller.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        assertEquals(1, engine.starts.size)
        assertTrue(engine.stopWebRtcCalls >= 1)
        assertEquals(7, server.requestCount)

        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)

        // A second Auto session failing while starting/resuming falls back immediately too.
        val controller2 = newController(backgroundScope)
        val engine2 = FakeEngine()
        engine2.webRtcSupported = true
        engine2.canResumeWebRtc = true
        prepareWebRtcPlayback(controller2, engine2, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller2.onEnginePlaying()
        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller2.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        enqueueJson(playingState(intentVersion = 3))
        controller2.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        controller2.onEngineError("webrtc")
        assertEquals(PlaybackTransport.Http, controller2.ui.value.activeTransport)
        assertTrue(controller2.ui.value.transportFallback)
        assertTrue(controller2.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        assertEquals(1, engine2.starts.size)
        assertEquals(1, engine2.offerCalls)
        assertEquals(1, engine2.answerCalls)
    }

    @Test
    fun autoLiveStallRecoveryFallsBackToHttpWithoutRepeatingRtc() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)

        controller.onEngineError("webrtc")
        assertTrue(controller.ui.value.audioState.contains("reconnecting"))
        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        enqueueJson(claimResponse(leaseId = "lease-333", generation = 4, resumable = true, playing = true))
        elapsedMs += 1_600L
        testScheduler.advanceTimeBy(1_501L)
        testScheduler.runCurrent()

        assertEquals(1, engine.starts.size)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertTrue(controller.ui.value.transportFallback)
        assertEquals(1, engine.offerCalls)
        assertEquals(1, engine.answerCalls)
        assertEquals(6, server.requestCount) // login, claim, play, status, offer, recovery claim
        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
    }

    @Test
    fun autoSustainedDegradationFallsBackThenRetriesAfterCooldownAndVerifiesHealthyWindow() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()

        // Lifetime counters are heavily degraded, but the 10s interval deltas are healthy.
        elapsedMs = 10_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_000_000L,
            bytesReceived = 50_000_000L,
            packetsLost = 100_000L,
            concealedSamples = 50_000L,
            totalSamplesReceived = 500_000L,
        )
        elapsedMs = 20_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_001_000L,
            bytesReceived = 50_100_000L,
            packetsLost = 100_000L,
            concealedSamples = 50_020L,
            totalSamplesReceived = 501_000L,
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertFalse(controller.ui.value.webRtcTrouble)

        // Sustained concealment >= 3% over the interval window falls back to HTTP.
        elapsedMs = 30_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_006_000L,
            bytesReceived = 50_600_000L,
            packetsLost = 100_000L,
            concealedSamples = 50_220L,
            totalSamplesReceived = 506_000L,
        )
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.contains("concealment"))
        assertTrue(controller.ui.value.transportFallbackReason.contains("4.0%"))
        assertTrue(controller.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        assertTrue(controller.ui.value.banner?.text?.contains("4.0%") == true)
        assertEquals(1, engine.starts.size)
        assertTrue(engine.stopWebRtcCalls >= 1)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        val httpDetails = controller.connectionDetails()
        assertEquals("HTTP stream", httpDetails.activeTransportLabel)
        assertTrue(httpDetails.status.contains("not measured on HTTP"))
        assertTrue(httpDetails.status.contains("Auto fallback"))
        assertFalse(httpDetails.status.contains("stale"))
        assertTrue(httpDetails.metrics.all { it.value == "Not measured on HTTP" })

        controller.onEnginePlaying()
        // A track change before the 60s cooldown stays on HTTP (no RTC flap).
        val requestCountBeforeTrack = server.requestCount
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def"),
                trackKey = "spotify:track:def",
            ),
        )
        assertEquals(2, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(requestCountBeforeTrack, server.requestCount)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        controller.onEnginePlaying()

        // After cooldown, a safe track boundary retries WebRTC (attempt 2).
        elapsedMs = 90_000L
        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Third Song", trackId = "spotify:track:ghi", uri = "spotify:track:ghi"),
                trackKey = "spotify:track:ghi",
            ),
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(2, engine.offerCalls)
        assertEquals(2, engine.answerCalls)
        assertEquals(2, engine.starts.size)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        assertFalse(controller.ui.value.transportFallback)
        assertFalse(controller.ui.value.banner?.text?.contains("recovered") == true)
        assertEquals("WebRTC", controller.connectionDetails().activeTransportLabel)
        assertTrue(controller.connectionDetails().status.contains("Testing WebRTC"))

        controller.onEnginePlaying()
        elapsedMs = 91_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 100L,
            bytesReceived = 10_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 10_000L,
        )
        // Before a full healthy 10s window the UI must not claim recovery.
        elapsedMs = 99_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 8_100L,
            bytesReceived = 810_000L,
            packetsLost = 0L,
            concealedSamples = 10L,
            totalSamplesReceived = 20_000L,
        )
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        assertFalse(controller.ui.value.banner?.text?.contains("recovered") == true)

        elapsedMs = 101_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 10_100L,
            bytesReceived = 1_010_000L,
            packetsLost = 0L,
            concealedSamples = 20L,
            totalSamplesReceived = 30_000L,
        )
        assertFalse(controller.ui.value.autoRecoveryVerifying)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.banner?.text?.contains("recovered") == true)
        assertEquals(PlaybackTransportPreference.Auto, controller.ui.value.transportPreference)
    }

    @Test
    fun autoSustainedRtpLossAlsoFallsBackWithReason() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()

        elapsedMs = 10_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_000L,
            bytesReceived = 100_000L,
            packetsLost = 10L,
            concealedSamples = 0L,
            totalSamplesReceived = 10_000L,
        )
        elapsedMs = 20_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_970L,
            bytesReceived = 197_000L,
            packetsLost = 40L,
            concealedSamples = 0L,
            totalSamplesReceived = 20_000L,
        )
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallbackReason.contains("RTP loss"))
        assertTrue(controller.ui.value.transportFallbackReason.contains("3.0%"))
        assertTrue(controller.ui.value.banner?.text?.contains("RTP loss 3.0%") == true)
        assertEquals(1, engine.starts.size)
    }

    @Test
    fun autoFailedRetryExtendsCooldownToAvoidFlapping() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(
            controller,
            engine,
            queueStatus = """{"enabled":false}""",
            preference = PlaybackTransportPreference.Auto,
        )
        repeat(4) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertEquals(0, engine.offerCalls)

        // Cooldown #1 is 60s; a safe boundary retries RTC once, and its failure
        // doubles the next cooldown to 120s.
        elapsedMs += 60_000L
        enqueueJson("""{"enabled":true}""")
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"failed"}"""))
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def"),
                trackKey = "spotify:track:def",
            ),
        )
        assertEquals(1, engine.offerCalls)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertEquals(2, engine.starts.size)
        controller.onEnginePlaying()

        // 60s later is still inside the doubled cooldown: stay HTTP, no new RTC.
        elapsedMs += 60_000L
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Third Song", trackId = "spotify:track:ghi", uri = "spotify:track:ghi"),
                trackKey = "spotify:track:ghi",
            ),
        )
        assertEquals(1, engine.offerCalls)
        assertEquals(3, engine.starts.size)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        controller.onEnginePlaying()

        // Three minutes later the bounded attempt window has also slid far
        // enough to permit one more retry at a safe boundary.
        elapsedMs += 180_000L
        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Fourth Song", trackId = "spotify:track:jkl", uri = "spotify:track:jkl"),
                trackKey = "spotify:track:jkl",
            ),
        )
        assertEquals(2, engine.offerCalls)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
    }

    @Test
    fun explicitWebRtcFailureOffersSwitchToHttpWithoutSilentFallback() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.WebRtc)
        enqueueJson(claimResponse())
        enqueueJson(playingState())
        enqueueJson("""{"enabled":true}""")
        server.enqueue(
            MockResponse().setResponseCode(500).setBody("""{"error":"secret-offer-sdp v=0"}"""),
        )
        controller.togglePlay()

        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertEquals("Not active", controller.ui.value.activeTransportLabel)
        assertEquals(PlaybackTransportPreference.WebRtc, controller.ui.value.transportPreference)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals(0, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(0, engine.answerCalls)
        assertTrue(controller.ui.value.webRtcTrouble)
        assertTrue(controller.ui.value.webRtcTroubleReason.contains("couldn't start"))
        assertTrue(controller.connectionDetails().showSwitchToHttp)
        assertTrue(controller.ui.value.banner?.text?.contains("Switch to HTTP") == true)
        assertFalse(controller.ui.value.toString().contains("secret-offer-sdp"))
        assertFalse(store.snapshot().toString().contains("secret-offer-sdp"))
        assertFalse(store.snapshot().toString().contains("v=0"))
        assertEquals(5, server.requestCount)

        controller.switchToHttp()
        assertEquals(PlaybackTransportPreference.Http, controller.ui.value.transportPreference)
        assertEquals("http", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("HTTP stream", controller.ui.value.activeTransportLabel)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertFalse(controller.ui.value.transportFallback)
        assertEquals(1, engine.starts.size)
        assertFalse(controller.connectionDetails().showSwitchToHttp)
        assertTrue(controller.connectionDetails().status.contains("not measured on HTTP"))
        assertEquals(5, server.requestCount)
    }

    @Test
    fun explicitWebRtcSustainedDegradationKeepsTransportAndOffersSwitchToHttp() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)

        elapsedMs = 10_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_000L,
            bytesReceived = 100_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 100_000L,
        )
        elapsedMs = 20_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 2_000L,
            bytesReceived = 200_000L,
            packetsLost = 0L,
            concealedSamples = 40L,
            totalSamplesReceived = 101_000L,
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(0, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertTrue(controller.ui.value.webRtcTrouble)
        assertTrue(controller.ui.value.webRtcTroubleReason.contains("concealment"))
        assertTrue(controller.ui.value.webRtcTroubleReason.contains("4.0%"))
        assertTrue(controller.ui.value.banner?.text?.contains("Switch to HTTP") == true)
        val details = controller.connectionDetails()
        assertTrue(details.showSwitchToHttp)
        assertEquals("WebRTC", details.activeTransportLabel)
        assertTrue(details.status.contains("Switch to HTTP"))

        controller.switchToHttp()
        assertEquals(PlaybackTransportPreference.Http, controller.ui.value.transportPreference)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals(1, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertFalse(controller.ui.value.transportFallback)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertFalse(controller.connectionDetails().showSwitchToHttp)
    }

    @Test
    fun webRtcLeaseGenerationRotationStopsOldSessionAndRetriesRtcWithNewLease() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)

        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 4),
                audio = AudioPayload(
                    leaseId = "lease-111",
                    generation = 4,
                    streamPath = "/stream?lease=lease-111&generation=4",
                ),
            ),
        )
        assertEquals(4L, controller.ui.value.lease?.generation)
        assertTrue(engine.stopWebRtcCalls >= 1)
        assertEquals(0, engine.starts.size)
        assertEquals(2, engine.offerCalls)
        assertEquals(2, engine.answerCalls)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(PlaybackTransportPreference.WebRtc, controller.ui.value.transportPreference)
        val statusRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/webrtc/status", statusRequest.requestUrl?.encodedPath)
        assertEquals("4", statusRequest.getHeader("X-Listener-Generation"))
        val offerRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/webrtc/offer", offerRequest.requestUrl?.encodedPath)
        assertEquals("4", offerRequest.getHeader("X-Listener-Generation"))
        assertEquals(7, server.requestCount)
    }

    @Test
    fun autoPauseResumeResetsQualityWindowAndIgnoresPausedStats() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        engine.canResumeWebRtc = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()

        elapsedMs = 10_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_000L,
            bytesReceived = 100_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 100_000L,
        )
        assertNotNull(controller.ui.value.webRtcStats)

        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).let { AppJson.encodeToString(StatePayload.serializer(), it) },
        )
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        assertTrue(controller.ui.value.webRtcStatsPaused)
        assertTrue(controller.connectionDetails().status.contains("paused"))
        assertTrue(controller.connectionDetails().metrics.all { it.value == "Paused" })

        // Paused samples must not count toward the degradation window.
        elapsedMs = 40_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 9_000L,
            bytesReceived = 900_000L,
            packetsLost = 100L,
            concealedSamples = 5_000L,
            totalSamplesReceived = 10_000L,
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertTrue(controller.ui.value.transportFallbackReason.isBlank())

        enqueueJson(playingState(intentVersion = 3))
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS)
        assertEquals(1, engine.resumeCalls)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertNull(controller.ui.value.webRtcStats)
        controller.onEnginePlaying()

        // A short post-resume bad interval is not yet sustained.
        elapsedMs = 50_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 100L,
            bytesReceived = 10_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 10_000L,
        )
        elapsedMs = 55_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_100L,
            bytesReceived = 110_000L,
            packetsLost = 0L,
            concealedSamples = 40L,
            totalSamplesReceived = 11_000L,
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertFalse(controller.ui.value.webRtcTrouble)

        // Only after a full fresh 10s window does the degradation fall back.
        elapsedMs = 60_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 2_100L,
            bytesReceived = 210_000L,
            packetsLost = 0L,
            concealedSamples = 80L,
            totalSamplesReceived = 12_000L,
        )
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.contains("concealment"))
    }

    @Test
    fun webRtcOfferConflictClearsLeaseAndDoesNotFallbackToHttp() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.WebRtc)
        enqueueJson(claimResponse())
        enqueueJson(playingState())
        enqueueJson("""{"enabled":true}""")
        server.enqueue(
            MockResponse().setResponseCode(409).setBody("""{"error":"listener superseded"}"""),
        )
        enqueueJson(AppJson.encodeToString(StatePayload.serializer(), state(playing = false, playback = "idle")))
        controller.togglePlay()

        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertEquals("Not active", controller.ui.value.activeTransportLabel)
        assertFalse(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.isBlank())
        assertEquals(PlaybackTransportPreference.WebRtc, controller.ui.value.transportPreference)
        assertNull(controller.ui.value.lease)
        assertNull(store.getString("listener_lease"))
        assertEquals(0, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(0, engine.answerCalls)
        assertTrue(controller.ui.value.listenerNotice?.actionLabel == "Take over")
        assertTrue(controller.ui.value.audioState.contains("lease changed"))
        assertTrue(engine.stopWebRtcCalls >= 1)
        assertEquals(6, server.requestCount) // login, claim, play, status, offer, state refresh
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertTrue(controller.ui.value.webRtcTroubleReason.isBlank())
        assertFalse(controller.ui.value.autoRecoveryVerifying)
        // A late callback after the 409 conflict must not revive playback.
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertFalse(controller.ui.value.audioState == "Audio live")
        assertEquals(0, engine.starts.size)
    }

    @Test
    fun webRtcOfferUnauthorizedAbortsWithoutFallbackAndClearsLease() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        controller.attachPlaybackEngine(engine)
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.WebRtc)
        enqueueJson(claimResponse())
        enqueueJson(playingState())
        enqueueJson("""{"enabled":true}""")
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"authentication required"}"""))
        controller.togglePlay()

        assertEquals(PlaybackTransport.None, controller.ui.value.activeTransport)
        assertEquals("Not active", controller.ui.value.activeTransportLabel)
        assertFalse(controller.ui.value.transportFallback)
        assertNull(controller.ui.value.lease)
        assertNull(store.getString("listener_lease"))
        assertEquals(0, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        assertEquals(0, engine.answerCalls)
        assertTrue(engine.stopWebRtcCalls >= 1 || engine.stops >= 1)
        assertEquals(5, server.requestCount)
        assertEquals(AuthState.Login, controller.ui.value.auth)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertTrue(controller.ui.value.webRtcTroubleReason.isBlank())
        assertFalse(controller.ui.value.autoRecoveryVerifying)
    }

    @Test
    fun verifiedNetworkHandoverNeverInterruptsHealthyHttpAndRetriesAtNextBoundaryAfterCooldown() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()

        elapsedMs = 10_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_000L,
            bytesReceived = 100_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 100_000L,
        )
        elapsedMs = 20_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 2_000L,
            bytesReceived = 200_000L,
            packetsLost = 0L,
            concealedSamples = 40L,
            totalSamplesReceived = 101_000L,
        )
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertEquals(1, engine.starts.size)
        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)

        val paths = java.util.concurrent.CopyOnWriteArrayList<String>()
        val stateJson = AppJson.encodeToString(
            StatePayload.serializer(),
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ),
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                paths += path
                return when (path) {
                    "/api/state" -> MockResponse().setResponseCode(200).setBody(stateJson)
                    "/api/events" -> MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody("")
                    "/api/webrtc/status" -> MockResponse().setResponseCode(200).setBody("""{"enabled":true}""")
                    "/api/webrtc/offer" -> MockResponse()
                        .setResponseCode(200)
                        .setBody("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val startsBefore = engine.starts.size
        val stopsBefore = engine.stops
        val stopRtcBefore = engine.stopWebRtcCalls
        val offersBefore = engine.offerCalls
        val answersBefore = engine.answerCalls
        controller.onNetworkAvailable()

        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(startsBefore, engine.starts.size)
        assertEquals(stopsBefore, engine.stops)
        assertEquals(stopRtcBefore, engine.stopWebRtcCalls)
        assertEquals(offersBefore, engine.offerCalls)
        assertEquals(answersBefore, engine.answerCalls)
        assertTrue(paths.contains("/api/state"))
        assertFalse(paths.contains("/api/webrtc/status"))
        assertFalse(paths.contains("/api/webrtc/offer"))
        val handoverBanner = controller.ui.value.banner?.text.orEmpty()
        assertTrue(handoverBanner.contains("HTTP playback continues"))
        assertTrue(handoverBanner.contains("next play or track change"))
        assertTrue(handoverBanner.contains("60s cooldown"))
        assertFalse(handoverBanner.contains("retrying WebRTC"))

        // A safe boundary still inside the 60s cooldown stays on HTTP.
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def"),
                trackKey = "spotify:track:def",
            ),
        )
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals(startsBefore + 1, engine.starts.size)
        assertEquals(offersBefore, engine.offerCalls)
        assertFalse(paths.contains("/api/webrtc/status"))
        controller.onEnginePlaying()

        // After cooldown, the next safe boundary is allowed to retry WebRTC.
        elapsedMs = 80_000L
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Third Song", trackId = "spotify:track:ghi", uri = "spotify:track:ghi"),
                trackKey = "spotify:track:ghi",
            ),
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(offersBefore + 1, engine.offerCalls)
        assertEquals(answersBefore + 1, engine.answerCalls)
        assertEquals(startsBefore + 1, engine.starts.size)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        assertTrue(paths.contains("/api/webrtc/status"))
        assertTrue(paths.contains("/api/webrtc/offer"))
    }

    @Test
    fun manualTransportChoicesPersistAndAvoidSwitchToHttpWhileAlreadyHttp() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(controller, engine, preference = PlaybackTransportPreference.Auto)
        repeat(5) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        elapsedMs = 10_000L
        feedWebRtcStats(
            controller,
            packetsReceived = 1_000L,
            bytesReceived = 100_000L,
            packetsLost = 0L,
            concealedSamples = 0L,
            totalSamplesReceived = 100_000L,
        )
        assertNotNull(controller.ui.value.webRtcStats)

        // Choosing HTTP only while Auto WebRTC is live switches immediately and
        // clears WebRTC statistics/trouble state.
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Http)
        assertEquals("http", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertEquals(PlaybackTransportPreference.Http, controller.ui.value.transportPreference)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals(1, engine.starts.size)
        assertFalse(controller.ui.value.transportFallback)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcTrouble)
        val httpDetails = controller.connectionDetails()
        assertEquals("HTTP only", httpDetails.preferenceLabel)
        assertEquals("HTTP stream", httpDetails.activeTransportLabel)
        assertFalse(httpDetails.showSwitchToHttp)
        assertTrue(httpDetails.metrics.all { it.value == "Not measured on HTTP" })
        controller.onEnginePlaying()

        // Manually choosing explicit WebRTC while HTTP is playing never
        // interrupts HTTP; it applies on the next playback start.
        val startsBefore = engine.starts.size
        val offersBefore = engine.offerCalls
        val requestsBefore = server.requestCount
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.WebRtc)
        assertEquals("webrtc", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertEquals(PlaybackTransportPreference.WebRtc, controller.ui.value.transportPreference)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(startsBefore, engine.starts.size)
        assertEquals(offersBefore, engine.offerCalls)
        assertEquals(requestsBefore, server.requestCount)
        assertNull(controller.ui.value.webRtcStats)
        val explicitWhileHttp = controller.connectionDetails()
        assertEquals("WebRTC", explicitWhileHttp.preferenceLabel)
        assertEquals("HTTP stream", explicitWhileHttp.activeTransportLabel)
        assertFalse(explicitWhileHttp.showSwitchToHttp)
        assertTrue(explicitWhileHttp.status.contains("applies on the next playback start"))

        // Calling Switch to HTTP when HTTP is already active only updates the
        // preference and never restarts playback or touches the network.
        controller.switchToHttp()
        assertEquals("http", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertEquals(PlaybackTransportPreference.Http, controller.ui.value.transportPreference)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(startsBefore, engine.starts.size)
        assertEquals(offersBefore, engine.offerCalls)
        assertEquals(requestsBefore, server.requestCount)
        assertNull(controller.ui.value.webRtcStats)

        // Choosing Auto persists without interrupting the current HTTP stream.
        controller.setPlaybackTransportPreference(PlaybackTransportPreference.Auto)
        assertEquals("auto", store.getString(KEY_PLAYBACK_TRANSPORT_PREFERENCE))
        assertEquals(PlaybackTransportPreference.Auto, controller.ui.value.transportPreference)
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertEquals("Audio live", controller.ui.value.audioState)
        assertEquals(startsBefore, engine.starts.size)
        assertEquals(requestsBefore, server.requestCount)
    }

    @Test
    fun autoRecoveryVerificationTimeoutWithoutHealthyStatsReturnsToHttp() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        prepareWebRtcPlayback(
            controller,
            engine,
            queueStatus = """{"enabled":false}""",
            preference = PlaybackTransportPreference.Auto,
        )
        repeat(4) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)

        elapsedMs = 70_000L
        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(
                track = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def"),
                trackKey = "spotify:track:def",
            ),
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        assertEquals(1, engine.offerCalls)
        assertEquals(1, engine.answerCalls)
        server.takeRequest(1, TimeUnit.SECONDS) // status
        server.takeRequest(1, TimeUnit.SECONDS) // offer
        controller.onEnginePlaying()
        assertTrue(controller.ui.value.autoRecoveryVerifying)

        // Incomplete stats cannot satisfy a healthy window.
        elapsedMs = 71_000L
        controller.onWebRtcStats(WebRtcRtpStats(jitterMs = 3.0))
        assertNotNull(controller.ui.value.webRtcStats)
        testScheduler.advanceTimeBy(14_000L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        assertFalse(controller.ui.value.banner?.text?.contains("recovered") == true)

        // After the bounded verification window with no healthy stats, Auto
        // returns to HTTP instead of claiming recovery or staying "testing".
        testScheduler.advanceTimeBy(1_001L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.contains("not confirmed"))
        assertTrue(controller.ui.value.banner?.text?.contains("Switched to HTTP") == true)
        assertTrue(controller.ui.value.banner?.text?.contains("recovery not confirmed") == true)
        assertFalse(controller.ui.value.autoRecoveryVerifying)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.webRtcStatsPaused)
        assertEquals(2, engine.starts.size)
        assertEquals(1, engine.offerCalls)
        val details = controller.connectionDetails()
        assertFalse(details.status.contains("stale"))
        assertFalse(details.showSwitchToHttp)
        assertTrue(details.metrics.all { it.value == "Not measured on HTTP" })
    }

    @Test
    fun autoPauseCancelsRecoveryVerificationTimeoutAndResumeRebindsIt() = runTest {
        val controller = newController(backgroundScope)
        val engine = FakeEngine()
        engine.webRtcSupported = true
        engine.canResumeWebRtc = true
        prepareWebRtcPlayback(
            controller,
            engine,
            queueStatus = """{"enabled":false}""",
            preference = PlaybackTransportPreference.Auto,
        )
        repeat(4) { server.takeRequest(1, TimeUnit.SECONDS) }
        controller.onEnginePlaying()
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)

        elapsedMs = 70_000L
        enqueueJson("""{"enabled":true}""")
        enqueueJson("""{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""")
        val nextTrack = track().copy(title = "Next Song", trackId = "spotify:track:def", uri = "spotify:track:def")
        controller.ingestState(
            state(
                playing = true,
                playback = "playing",
                listener = ListenerInfo(state = "active", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(track = nextTrack, trackKey = "spotify:track:def"),
        )
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        server.takeRequest(1, TimeUnit.SECONDS) // status
        server.takeRequest(1, TimeUnit.SECONDS) // offer
        controller.onEnginePlaying()
        assertEquals("Audio live", controller.ui.value.audioState)

        // Pause cancels the pending recovery-verification timeout and freezes stats.
        enqueueJson(
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self"),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(track = nextTrack, trackKey = "spotify:track:def").let {
                AppJson.encodeToString(StatePayload.serializer(), it)
            },
        )
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS) // pause
        assertTrue(controller.ui.value.webRtcStatsPaused)
        assertFalse(controller.ui.value.autoRecoveryVerifying)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        testScheduler.advanceTimeBy(20_000L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertEquals(1, engine.starts.size)
        assertFalse(controller.ui.value.webRtcTrouble)
        assertFalse(controller.ui.value.banner?.text?.contains("not confirmed") == true)

        // Resume rebinds the verification timeout; without healthy stats it
        // bounds out and returns to HTTP.
        enqueueJson(playingState(title = "Next Song", trackKey = "spotify:track:def", intentVersion = 3))
        controller.togglePlay()
        server.takeRequest(1, TimeUnit.SECONDS) // play
        assertEquals(1, engine.resumeCalls)
        assertEquals(PlaybackTransport.WebRtc, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.autoRecoveryVerifying)
        controller.onEnginePlaying()
        testScheduler.advanceTimeBy(15_001L)
        testScheduler.runCurrent()
        assertEquals(PlaybackTransport.Http, controller.ui.value.activeTransport)
        assertTrue(controller.ui.value.transportFallback)
        assertTrue(controller.ui.value.transportFallbackReason.contains("not confirmed"))
        assertEquals(2, engine.starts.size)
        assertNull(controller.ui.value.webRtcStats)
        assertFalse(controller.ui.value.autoRecoveryVerifying)
    }

    @Test
    fun serverLikesLoadToggleAndRejectUnconfirmedOrStaleExpectations() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uri = "spotify:track:abc"

        enqueueJson("""{"uri":"$uri","liked":false}""")
        controller.ingestState(state(playing = true, playback = "playing"))
        controller.ensureCurrentLikeKnown()
        val getRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", getRequest.method)
        assertEquals("/api/track/liked", getRequest.requestUrl?.encodedPath)
        assertEquals(uri, getRequest.requestUrl?.queryParameter("uri"))
        assertEquals(1, getRequest.requestUrl?.querySize)
        assertNotNull(getRequest.getHeader("Origin"))
        assertNull(getRequest.getHeader("X-Control-CSRF"))
        assertTrue(controller.ui.value.like.ready)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)
        assertFalse(controller.ui.value.like.liked)

        // Missing or stale expectations never reach the server.
        val beforeStaleGuards = server.requestCount
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = "other-track",
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uri,
                expectedUri = "spotify:track:other",
                expectedLiked = false,
            ),
        )
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = true,
            ),
        )
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = true,
            ),
        )
        assertEquals(beforeStaleGuards, server.requestCount)

        enqueueJson("""{"uri":"$uri","liked":true}""")
        assertTrue(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        val post = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", post.method)
        assertEquals("/api/track/liked", post.requestUrl?.encodedPath)
        assertEquals("csrf-value", post.getHeader("X-Control-CSRF"))
        assertNotNull(post.getHeader("Origin"))
        assertEquals("""{"uri":"$uri","liked":true}""", post.body.readUtf8())
        assertTrue(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)

        // A response naming another track is never applied.
        enqueueJson("""{"uri":"spotify:track:other","liked":false}""")
        assertTrue(
            controller.toggleLike(
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = true,
            ),
        )
        val mismatchPost = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/track/liked", mismatchPost.requestUrl?.encodedPath)
        assertTrue(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)
        assertTrue(controller.ui.value.like.failed)
        assertTrue(controller.ui.value.banner?.text?.contains("not confirmed") == true)

        // A failed/unconfirmed state can be retried by an in-app tap (GET refresh).
        enqueueJson("""{"uri":"$uri","liked":true}""")
        assertTrue(controller.toggleLike())
        val retry = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", retry.method)
        assertEquals("/api/track/liked", retry.requestUrl?.encodedPath)
        assertTrue(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.failed)
        assertTrue(controller.ui.value.like.liked)

        // Changing tracks resets the favorite state and reloads for the new URI.
        val newUri = "spotify:track:def"
        enqueueJson("""{"uri":"$newUri","liked":true}""")
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = newUri, title = "Other Song"),
                trackKey = newUri,
            ),
        )
        controller.ensureCurrentLikeKnown()
        val newGet = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(newUri, newGet.requestUrl?.queryParameter("uri"))
        assertEquals(newUri, controller.ui.value.like.uri)
        assertTrue(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)
        // Old-track expectations are stale now.
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = true,
            ),
        )
    }

    @Test
    fun artworkLikeIsLikeOnlyHonestAndRejectsStaleTrackExpectations() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uri = "spotify:track:abc"

        enqueueJson("""{"uri":"$uri","liked":false}""")
        controller.ingestState(state(playing = true, playback = "playing"))
        controller.ensureCurrentLikeKnown()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertTrue(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.liked)

        // Stale/mismatched expectations never mutate the current track.
        val beforeStale = server.requestCount
        assertFalse(controller.likeCurrentTrack(expectedTrackKey = "other", expectedUri = uri))
        assertFalse(controller.likeCurrentTrack(expectedTrackKey = uri, expectedUri = "spotify:track:other"))
        assertEquals(beforeStale, server.requestCount)

        enqueueJson("""{"uri":"$uri","liked":true}""")
        assertTrue(controller.likeCurrentTrack(expectedTrackKey = uri, expectedUri = uri))
        val post = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", post.method)
        assertEquals("/api/track/liked", post.requestUrl?.encodedPath)
        assertEquals("""{"uri":"$uri","liked":true}""", post.body.readUtf8())
        assertTrue(controller.ui.value.like.ready)
        assertTrue(controller.ui.value.like.liked)

        // Already liked: double tap is a no-op and can never unlike.
        val beforeNoop = server.requestCount
        assertFalse(controller.likeCurrentTrack(expectedTrackKey = uri, expectedUri = uri))
        assertEquals(beforeNoop, server.requestCount)
        assertTrue(controller.ui.value.like.liked)

        // Failed/unknown state is retried with GET only, never a local mutation.
        val newUri = "spotify:track:def"
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"not found"}"""))
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = newUri, title = "Other Song"),
                trackKey = newUri,
            ),
        )
        controller.ensureCurrentLikeKnown()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertTrue(controller.ui.value.like.failed)
        assertFalse(controller.ui.value.like.ready)

        enqueueJson("""{"uri":"$newUri","liked":false}""")
        assertTrue(controller.likeCurrentTrack(expectedTrackKey = newUri, expectedUri = newUri))
        val retryGet = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", retryGet.method)
        assertEquals("/api/track/liked", retryGet.requestUrl?.encodedPath)
        assertEquals(newUri, retryGet.requestUrl?.queryParameter("uri"))
        assertTrue(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.liked)

        enqueueJson("""{"uri":"$newUri","liked":true}""")
        assertTrue(controller.likeCurrentTrack(expectedTrackKey = newUri, expectedUri = newUri))
        val secondPost = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", secondPost.method)
        assertEquals("""{"uri":"$newUri","liked":true}""", secondPost.body.readUtf8())
        assertTrue(controller.ui.value.like.liked)
    }

    @Test
    fun artworkLikeResponseAfterTrackSwitchIsDiscarded() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        val controller = ControlController(
            store = store,
            scope = scope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        fun awaitUi(condition: (AppUiState) -> Boolean) {
            val deadline = System.currentTimeMillis() + 3_000L
            while (!condition(controller.ui.value)) {
                if (System.currentTimeMillis() > deadline) {
                    throw AssertionError("timed out waiting for UI state; got ${controller.ui.value.like}")
                }
                Thread.sleep(10)
            }
        }
        val uriA = "spotify:track:abc"
        val uriB = "spotify:track:def"
        val likeStarted = CountDownLatch(1)
        val releaseLike = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath
                return when {
                    path == "/api/session" -> MockResponse()
                        .setResponseCode(303)
                        .addHeader("Location", "/")
                        .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                        .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    path == "/api/track/liked" && request.method == "GET" -> {
                        val uri = request.requestUrl?.queryParameter("uri")
                        MockResponse().setBody("""{"uri":"$uri","liked":false}""")
                    }
                    path == "/api/track/liked" && request.method == "POST" -> {
                        likeStarted.countDown()
                        releaseLike.await(2, TimeUnit.SECONDS)
                        MockResponse().setBody("""{"uri":"$uriA","liked":true}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        try {
            controller.login(server.url("/").toString(), "secret-token")
            awaitUi { it.auth == AuthState.Main }
            controller.showTab(MainTab.Search)
            controller.ingestState(state(playing = true, playback = "playing"))
            controller.ensureCurrentLikeKnown()
            awaitUi { it.like.ready && it.like.uri == uriA }
            assertTrue(controller.likeCurrentTrack(expectedTrackKey = uriA, expectedUri = uriA))
            assertTrue(likeStarted.await(2, TimeUnit.SECONDS))

            // Track switches before the like POST returns; the stale result
            // must never mark the new track liked or mutate it.
            controller.ingestState(
                state(playing = true, playback = "playing").copy(
                    track = track().copy(trackId = uriB, title = "Second Track"),
                    trackKey = uriB,
                ),
            )
            assertFalse(controller.likeCurrentTrack(expectedTrackKey = uriA, expectedUri = uriA))

            releaseLike.countDown()
            awaitUi { !it.like.busy }
            assertEquals(uriA, controller.ui.value.like.uri)
            assertFalse(controller.ui.value.like.liked)
            assertEquals(uriB, controller.ui.value.trackKey)

            controller.ensureCurrentLikeKnown()
            awaitUi { it.like.uri == uriB && it.like.ready }
            assertFalse(controller.ui.value.like.liked)
            assertFalse(controller.ui.value.like.busy)
        } finally {
            releaseLike.countDown()
        }
    }

    @Test
    fun systemPauseDuringInFlightPlayPausesAfterBusySettles() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        val controller = ControlController(
            store = store,
            scope = scope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        fun awaitUi(condition: (AppUiState) -> Boolean) {
            val deadline = System.currentTimeMillis() + 3_000L
            while (!condition(controller.ui.value)) {
                if (System.currentTimeMillis() > deadline) {
                    throw AssertionError("timed out waiting for UI state; got ${controller.ui.value.busy}/${controller.ui.value.state?.playing}")
                }
                Thread.sleep(10)
            }
        }
        val playStarted = CountDownLatch(1)
        val releasePlay = CountDownLatch(1)
        val pauseSeen = CountDownLatch(1)
        val playState = AppJson.encodeToString(
            StatePayload.serializer(),
            state(
                playing = true,
                playback = "playing",
                intent = IntentPayload(kind = "play", version = 1, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ),
        )
        val pauseState = AppJson.encodeToString(
            StatePayload.serializer(),
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 2, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ),
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath) {
                    "/api/session" -> MockResponse()
                        .setResponseCode(303)
                        .addHeader("Location", "/")
                        .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                        .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    "/api/listener/claim" -> MockResponse().setBody(claimResponse())
                    "/api/play" -> {
                        playStarted.countDown()
                        releasePlay.await(2, TimeUnit.SECONDS)
                        MockResponse().setBody(playState)
                    }
                    "/api/pause" -> {
                        pauseSeen.countDown()
                        MockResponse().setBody(pauseState)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        try {
            controller.login(server.url("/").toString(), "secret-token")
            awaitUi { it.auth == AuthState.Main }
            controller.showTab(MainTab.Search)
            controller.ingestState(state())
            val engine = FakeEngine()
            controller.attachPlaybackEngine(engine)
            controller.togglePlay()
            assertTrue(playStarted.await(2, TimeUnit.SECONDS))
            assertTrue(controller.ui.value.busy)

            // Bluetooth disconnect / focus loss arrives while play is in flight.
            controller.onSystemPause()
            assertEquals(1, engine.pauses)
            assertFalse(controller.ui.value.state?.playing == true)
            releasePlay.countDown()

            assertTrue(pauseSeen.await(2, TimeUnit.SECONDS))
            awaitUi { !it.busy && it.state?.playing == false }
            assertFalse(controller.ui.value.isPlaying)
            assertFalse(controller.ui.value.audioState.contains("playing", ignoreCase = true))
        } finally {
            releasePlay.countDown()
        }
    }

    @Test
    fun systemPauseDuringInFlightFailureStillPausesOwnedPlayback() {
        val controllerScope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        scope = controllerScope
        val controller = ControlController(
            store = store,
            scope = controllerScope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        val playState = AppJson.encodeToString(
            StatePayload.serializer(),
            state(
                playing = true,
                playback = "playing",
                intent = IntentPayload(kind = "play", version = 1, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ),
        )
        val pauseState = AppJson.encodeToString(
            StatePayload.serializer(),
            state(
                playing = false,
                playback = "idle",
                intent = IntentPayload(kind = "pause", version = 3, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ),
        )
        val nextStarted = CountDownLatch(1)
        val releaseNext = CountDownLatch(1)
        val pauseSeen = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath) {
                    "/api/session" -> MockResponse()
                        .setResponseCode(303)
                        .addHeader("Location", "/")
                        .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                        .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    "/api/listener/claim" -> MockResponse().setBody(claimResponse())
                    "/api/play" -> MockResponse().setBody(playState)
                    "/api/next" -> {
                        nextStarted.countDown()
                        releaseNext.await(2, TimeUnit.SECONDS)
                        MockResponse().setResponseCode(503).setBody("""{"error":"unavailable"}""")
                    }
                    "/api/pause" -> {
                        pauseSeen.countDown()
                        MockResponse().setBody(pauseState)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        try {
            controller.login(server.url("/").toString(), "secret-token")
            waitUntil { controller.ui.value.auth == AuthState.Main }
            controller.showTab(MainTab.Search)
            controller.ingestState(state())
            val engine = FakeEngine()
            controller.attachPlaybackEngine(engine)
            controller.togglePlay()
            waitUntil { controller.ui.value.state?.playing == true && !controller.ui.value.busy }
            assertNotNull(controller.ui.value.lease)

            controller.nextTrack()
            assertTrue(nextStarted.await(2, TimeUnit.SECONDS))
            assertTrue(controller.ui.value.busy)
            controller.onSystemPause()
            assertEquals(1, engine.pauses)
            assertFalse(controller.ui.value.state?.playing == true)

            // The in-flight command fails, but the owned playback must still be
            // paused on the server after busy settles.
            releaseNext.countDown()
            assertTrue(pauseSeen.await(2, TimeUnit.SECONDS))
            waitUntil { !controller.ui.value.busy && controller.ui.value.state?.playing == false }
            assertEquals(1, engine.starts.size)
            assertTrue(controller.ui.value.banner?.text?.contains("unavailable", ignoreCase = true) == true)
        } finally {
            releaseNext.countDown()
        }
    }

    @Test
    fun systemPauseDuringFailedIdlePlayDoesNotPauseUnrelatedPlayback() {
        val controllerScope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        scope = controllerScope
        val controller = ControlController(
            store = store,
            scope = controllerScope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        val playStarted = CountDownLatch(1)
        val releasePlay = CountDownLatch(1)
        val releaseSeen = CountDownLatch(1)
        val pauseRequests = java.util.concurrent.atomic.AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath) {
                    "/api/session" -> MockResponse()
                        .setResponseCode(303)
                        .addHeader("Location", "/")
                        .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                        .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    "/api/listener/claim" -> MockResponse().setBody(claimResponse())
                    "/api/play" -> {
                        playStarted.countDown()
                        releasePlay.await(2, TimeUnit.SECONDS)
                        MockResponse().setResponseCode(503).setBody("""{"error":"unavailable"}""")
                    }
                    "/api/listener/release" -> {
                        releaseSeen.countDown()
                        MockResponse().setResponseCode(204)
                    }
                    "/api/pause" -> {
                        pauseRequests.incrementAndGet()
                        MockResponse().setResponseCode(500)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        try {
            controller.login(server.url("/").toString(), "secret-token")
            waitUntil { controller.ui.value.auth == AuthState.Main }
            controller.showTab(MainTab.Search)
            controller.ingestState(state())
            val engine = FakeEngine()
            controller.attachPlaybackEngine(engine)
            controller.togglePlay()
            assertTrue(playStarted.await(2, TimeUnit.SECONDS))
            assertTrue(controller.ui.value.busy)
            controller.onSystemPause()
            assertEquals(1, engine.pauses)
            releasePlay.countDown()
            assertTrue(releaseSeen.await(2, TimeUnit.SECONDS))
            waitUntil { !controller.ui.value.busy }
            assertTrue(controller.ui.value.banner?.text?.contains("unavailable", ignoreCase = true) == true)
            assertEquals(0, pauseRequests.get())
            assertEquals(0, engine.starts.size)
        } finally {
            releasePlay.countDown()
        }
    }

    @Test
    fun sleepTimerEndDuringInFlightCommandStopsLocalImmediatelyAndQueuesPause() {
        val controllerScope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        scope = controllerScope
        val controller = ControlController(
            store = store,
            scope = controllerScope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        val trackB = track().copy(trackId = "spotify:track:def", title = "Second Track")
        val trackC = track().copy(trackId = "spotify:track:ghi", title = "Third Track")
        fun payload(
            playing: Boolean,
            track: Track,
            trackKey: String,
            intentKind: String,
            intentVersion: Long,
        ) = AppJson.encodeToString(
            StatePayload.serializer(),
            state(
                playing = playing,
                playback = if (playing) "playing" else "idle",
                intent = IntentPayload(kind = intentKind, version = intentVersion, source = "user"),
                listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
            ).copy(track = track, trackKey = trackKey),
        )
        val initialPlayState = payload(true, track(), "spotify:track:abc", "play", 1)
        val nextStarted = CountDownLatch(1)
        val releaseNext = CountDownLatch(1)
        val pauseSeen = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath) {
                    "/api/session" -> MockResponse()
                        .setResponseCode(303)
                        .addHeader("Location", "/")
                        .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                        .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    "/api/listener/claim" -> MockResponse().setBody(claimResponse())
                    "/api/play" -> MockResponse().setBody(initialPlayState)
                    "/api/next" -> {
                        nextStarted.countDown()
                        releaseNext.await(2, TimeUnit.SECONDS)
                        MockResponse().setBody(payload(true, trackC, "spotify:track:ghi", "next", 2))
                    }
                    "/api/pause" -> {
                        pauseSeen.countDown()
                        MockResponse().setBody(payload(false, trackC, "spotify:track:ghi", "pause", 3))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        try {
            controller.login(server.url("/").toString(), "secret-token")
            waitUntil { controller.ui.value.auth == AuthState.Main }
            controller.showTab(MainTab.Search)
            controller.ingestState(state())
            val engine = FakeEngine()
            controller.attachPlaybackEngine(engine)
            controller.togglePlay()
            waitUntil { controller.ui.value.state?.playing == true && !controller.ui.value.busy }
            controller.setSleepTimer("end")
            assertEquals("end", controller.ui.value.sleepTimerMode)

            controller.nextTrack()
            assertTrue(nextStarted.await(2, TimeUnit.SECONDS))
            assertTrue(controller.ui.value.busy)

            // Track changes while the next command is in flight: sleep timer
            // must stop local output immediately and not restart the new track.
            controller.ingestState(
                state(playing = true).copy(
                    track = trackB,
                    trackKey = "spotify:track:def",
                    positionMs = 0L,
                    listener = ListenerInfo(state = "active", listenerId = "self", generation = 3),
                    audio = AudioPayload(leaseId = "lease-111", generation = 3, streamPath = "/stream?lease=lease-111&generation=3"),
                ),
            )
            assertEquals("off", controller.ui.value.sleepTimerMode)
            assertEquals(1, engine.pauses)
            assertEquals(1, engine.starts.size)

            releaseNext.countDown()
            assertTrue(pauseSeen.await(2, TimeUnit.SECONDS))
            waitUntil { !controller.ui.value.busy && controller.ui.value.state?.playing == false }
            assertEquals(1, engine.starts.size)
            assertTrue(controller.ui.value.banner?.text?.contains("End of track") == true)
        } finally {
            releaseNext.countDown()
        }
    }

    @Test
    fun missingLikeEndpointStaysUnavailableAndRetriesWithGetOnly() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uri = "spotify:track:abc"

        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"not found"}"""))
        controller.ingestState(state())
        controller.ensureCurrentLikeKnown()
        val getRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", getRequest.method)
        assertEquals("/api/track/liked", getRequest.requestUrl?.encodedPath)
        assertEquals(LikeSource.None, controller.ui.value.like.source)
        assertTrue(controller.ui.value.like.failed)
        assertFalse(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.liked)
        assertFalse(widgetCanToggleLike(controller.ui.value))
        assertFalse(store.snapshot().containsKey(LEGACY_LOCAL_FAVORITES_KEY))

        // Unavailable state refuses widget/stale heart mutations without any request.
        val beforeGuards = server.requestCount
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        assertEquals(beforeGuards, server.requestCount)

        // An in-app retry safely re-reads GET, never POST, and stays unavailable.
        server.enqueue(MockResponse().setResponseCode(501).setBody("""{"error":"not implemented"}"""))
        assertTrue(controller.toggleLike())
        val retry501 = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", retry501.method)
        assertEquals("/api/track/liked", retry501.requestUrl?.encodedPath)
        assertTrue(controller.ui.value.like.failed)
        assertFalse(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.liked)
        assertFalse(store.snapshot().containsKey(LEGACY_LOCAL_FAVORITES_KEY))

        // A later successful GET is the sole source of confirmed state.
        enqueueJson("""{"uri":"$uri","liked":true}""")
        assertTrue(controller.toggleLike())
        val retryGet = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", retryGet.method)
        assertTrue(controller.ui.value.like.ready)
        assertTrue(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)

        enqueueJson("""{"uri":"$uri","liked":false}""")
        assertTrue(
            controller.toggleLike(
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = true,
            ),
        )
        val post = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", post.method)
        assertEquals("""{"uri":"$uri","liked":false}""", post.body.readUtf8())
        assertFalse(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)
    }

    @Test
    fun rejectedLikeMutationNeverFakesSuccessOrWritesLocalState() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uri = "spotify:track:abc"

        enqueueJson("""{"uri":"$uri","liked":false}""")
        controller.ingestState(state())
        controller.ensureCurrentLikeKnown()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertTrue(controller.ui.value.like.ready)

        server.enqueue(MockResponse().setResponseCode(405).setBody("""{"error":"method not allowed"}"""))
        assertTrue(
            controller.toggleLike(
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        val post = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", post.method)
        assertTrue(controller.ui.value.like.failed)
        assertFalse(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.liked)
        assertTrue(controller.ui.value.banner?.isError == true)
        assertFalse(widgetCanToggleLike(controller.ui.value))
        assertFalse(store.snapshot().containsKey(LEGACY_LOCAL_FAVORITES_KEY))

        val beforeGuards = server.requestCount
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uri,
                expectedUri = uri,
                expectedLiked = false,
            ),
        )
        assertEquals(beforeGuards, server.requestCount)

        // Retrying re-checks Spotify with GET instead of faking a saved toggle.
        enqueueJson("""{"uri":"$uri","liked":false}""")
        assertTrue(controller.toggleLike())
        val retry = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", retry.method)
        assertTrue(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.failed)
        assertFalse(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)
    }

    @Test
    fun upgradeDeletesObsoleteLocalFavoritesWithoutTouchingOtherStorage() = runTest {
        store.putString(LEGACY_LOCAL_FAVORITES_KEY, """["spotify:track:abc"]""")
        store.putString("unrelated_setting", "keep-me")
        val controller = newController(backgroundScope)
        assertNull(store.getString(LEGACY_LOCAL_FAVORITES_KEY))
        assertEquals("keep-me", store.getString("unrelated_setting"))

        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uri = "spotify:track:abc"
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"bridge down"}"""))
        controller.ingestState(state())
        controller.ensureCurrentLikeKnown()
        val getRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(uri, getRequest.requestUrl?.queryParameter("uri"))
        assertTrue(controller.ui.value.like.failed)
        assertFalse(controller.ui.value.like.ready)
        assertFalse(controller.ui.value.like.liked)
        assertEquals(LikeSource.None, controller.ui.value.like.source)
        assertFalse(store.snapshot().containsKey(LEGACY_LOCAL_FAVORITES_KEY))
        assertEquals("keep-me", store.getString("unrelated_setting"))
    }

    @Test
    fun favoriteRecoversWhenSpotifyBridgeStartsLate() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        repeat(3) { server.enqueue(MockResponse().setResponseCode(503)) }
        enqueueJson("""{"uri":"spotify:track:abc","liked":true}""")
        controller.ingestState(state())
        controller.ensureCurrentLikeKnown()
        assertTrue(controller.ui.value.like.loading)
        testScheduler.advanceTimeBy(7801L)
        assertTrue(controller.ui.value.like.ready)
        assertTrue(controller.ui.value.like.liked)
        repeat(4) { assertEquals("GET", server.takeRequest(1, TimeUnit.SECONDS)!!.method) }
    }

    @Test
    fun favoriteLoadRestartsWhenSameUriGetsANewTrackKeyDuringBackoff() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        server.enqueue(MockResponse().setResponseCode(503))
        enqueueJson("""{"uri":"spotify:track:abc","liked":true}""")

        controller.ingestState(state().copy(trackKey = "first-key"))
        controller.ensureCurrentLikeKnown()
        assertEquals("GET", server.takeRequest(1, TimeUnit.SECONDS)!!.method)
        assertTrue(controller.ui.value.like.loading)

        controller.ingestState(state().copy(trackKey = "second-key"))
        controller.ensureCurrentLikeKnown()
        assertEquals("GET", server.takeRequest(1, TimeUnit.SECONDS)!!.method)
        assertTrue(controller.ui.value.like.ready)
        assertTrue(controller.ui.value.like.liked)
    }

    @Test
    fun staleFavoriteRetryRestartsWhenSameUriTrackKeyChangesWithoutObserverRetry() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        server.enqueue(MockResponse().setResponseCode(503))
        enqueueJson("""{"uri":"spotify:track:abc","liked":true}""")

        controller.ingestState(state().copy(trackKey = "first-key"))
        controller.ensureCurrentLikeKnown()
        assertEquals("GET", server.takeRequest(1, TimeUnit.SECONDS)!!.method)
        controller.ingestState(state().copy(trackKey = "second-key"))

        testScheduler.advanceTimeBy(801L)
        assertEquals("GET", server.takeRequest(1, TimeUnit.SECONDS)!!.method)
        assertTrue(controller.ui.value.like.ready)
        assertTrue(controller.ui.value.like.liked)
    }

    @Test
    fun staleFavoriteMutationReloadsWhenSameUriTrackKeyChanges() {
        server.shutdown()
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        val controller = ControlController(
            store = store,
            scope = scope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        fun awaitUi(condition: (AppUiState) -> Boolean) {
            val deadline = System.currentTimeMillis() + 10_000L
            while (!condition(controller.ui.value)) {
                if (System.currentTimeMillis() > deadline) {
                    throw AssertionError("timed out waiting for UI state; got ${controller.ui.value.like}")
                }
                Thread.sleep(10)
            }
        }
        val uri = "spotify:track:abc"
        val mutationStarted = CountDownLatch(1)
        val releaseMutation = CountDownLatch(1)
        val likeGetCount = AtomicInteger()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath
                return when {
                    path == "/api/session" -> MockResponse()
                        .setResponseCode(303)
                        .addHeader("Location", "/")
                        .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                        .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    path == "/api/track/liked" && request.method == "GET" -> {
                        val liked = likeGetCount.incrementAndGet() > 1
                        MockResponse().setBody("""{"uri":"$uri","liked":$liked}""")
                    }
                    path == "/api/track/liked" && request.method == "POST" -> {
                        mutationStarted.countDown()
                        releaseMutation.await()
                        MockResponse().setBody("""{"uri":"$uri","liked":true}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        try {
            controller.login(server.url("/").toString(), "secret-token")
            awaitUi { it.auth == AuthState.Main }
            controller.showTab(MainTab.Search)
            controller.ingestState(state().copy(trackKey = "first-key"))
            controller.ensureCurrentLikeKnown()
            awaitUi { it.like.ready && it.like.uri == uri }
            assertFalse(controller.ui.value.like.liked)

            assertTrue(
                controller.toggleLike(
                    expectedTrackKey = "first-key",
                    expectedUri = uri,
                    expectedLiked = false,
                ),
            )
            assertTrue(mutationStarted.await(5, TimeUnit.SECONDS))
            controller.ingestState(state().copy(trackKey = "second-key"))
            controller.ensureCurrentLikeKnown()
            assertTrue(controller.ui.value.like.busy)

            releaseMutation.countDown()
            awaitUi {
                it.like.ready && it.like.liked && !it.like.busy && likeGetCount.get() == 2
            }
            assertEquals(2, likeGetCount.get())
        } finally {
            releaseMutation.countDown()
        }
    }

    @Test
    fun transientLikeFailureIsUnavailableUntilSafeRetry() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uri = "spotify:track:abc"

        repeat(4) { server.enqueue(MockResponse().setResponseCode(503).setBody("""{"error":"bridge down"}""")) }
        controller.ingestState(state())
        controller.ensureCurrentLikeKnown()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertTrue(controller.ui.value.like.loading)
        assertFalse(controller.toggleLike())
        testScheduler.advanceTimeBy(7801L)
        repeat(3) { assertEquals("GET", server.takeRequest(1, TimeUnit.SECONDS)!!.method) }
        assertTrue(controller.ui.value.like.failed)
        assertEquals(LikeSource.None, controller.ui.value.like.source)
        assertFalse(controller.ui.value.like.ready)
        assertFalse(widgetCanToggleLike(controller.ui.value))
        assertFalse(store.snapshot().containsKey(LEGACY_LOCAL_FAVORITES_KEY))

        enqueueJson("""{"uri":"$uri","liked":true}""")
        assertTrue(controller.toggleLike())
        val retry = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", retry.method)
        assertTrue(controller.ui.value.like.ready)
        assertTrue(controller.ui.value.like.liked)
        assertEquals(LikeSource.Server, controller.ui.value.like.source)
    }

    @Test
    fun repeatCycleHonorsUnavailableCapabilityAndExpectedMode() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        enqueueJson(
            AppJson.encodeToString(
                StatePayload.serializer(),
                state().copy(repeat = "context"),
            ),
        )
        assertTrue(controller.cycleRepeat(expectedMode = "none"))
        val repeatRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("PUT", repeatRequest.method)
        assertEquals("/api/repeat", repeatRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", repeatRequest.getHeader("X-Control-CSRF"))
        assertEquals("""{"mode":"context"}""", repeatRequest.body.readUtf8())
        assertEquals("context", controller.ui.value.repeatMode)

        val beforeStale = server.requestCount
        assertFalse(controller.cycleRepeat(expectedMode = "none"))
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.REPEAT,
                expectedRepeatMode = "none",
            ),
        )
        assertEquals(beforeStale, server.requestCount)

        controller.ingestState(
            state().copy(
                repeat = "context",
                capabilities = state().capabilities!!.copy(repeat = false),
            ),
        )
        val beforeUnavailable = server.requestCount
        assertFalse(controller.cycleRepeat())
        assertEquals(beforeUnavailable, server.requestCount)
        assertTrue(controller.ui.value.banner?.text?.contains("Repeat is not available") == true)

        controller.ingestState(
            state().copy(
                available = false,
                connection = "disconnected",
                playing = false,
                playback = "unavailable",
            ),
        )
        assertFalse(controller.cycleRepeat(expectedMode = "none"))
        assertFalse(controller.cycleRepeat())
        assertEquals(beforeUnavailable, server.requestCount)
    }

    @Test
    fun widgetPlayActionRejectsStalePlayStateWithoutNetwork() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = false, playback = "idle"))
        val requestCount = server.requestCount
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.PLAY_PAUSE,
                expectedTrackKey = "spotify:track:abc",
                expectedPlaying = true,
            ),
        )
        assertEquals(requestCount, server.requestCount)
    }

    @Test
    fun lyricsLoadCachesAndResetsAcrossTracksWithoutFakingAvailability() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val beforeLyrics = server.requestCount
        val uriA = "spotify:track:abc"
        controller.ingestState(state(playing = true, playback = "playing"))
        assertEquals(LyricsStatus.Idle, controller.ui.value.lyrics.status)
        assertEquals(beforeLyrics, server.requestCount)

        enqueueJson(
            """{"uri":"$uriA","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"Synthetic line one"},{"startTimeMs":4000,"text":"Synthetic line two"},{"startTimeMs":8000,"text":"Synthetic line three"}]}""",
        )
        controller.openLyrics()
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", request.method)
        assertEquals("/api/lyrics", request.requestUrl?.encodedPath)
        assertEquals(uriA, request.requestUrl?.queryParameter("uri"))
        assertEquals(1, request.requestUrl?.querySize)
        assertNotNull(request.getHeader("Origin"))
        assertNull(request.getHeader("X-Control-CSRF"))
        assertTrue(request.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        assertTrue(!request.getHeader("Cookie")!!.contains("secret-token"))
        val ready = controller.ui.value
        assertTrue(ready.lyricsOpen)
        assertEquals(LyricsStatus.Ready, ready.lyrics.status)
        assertTrue(ready.lyrics.synced)
        assertEquals(3, ready.lyrics.lines.size)
        assertEquals("Synthetic line two", ready.lyrics.lines[1].text)
        assertEquals(2, activeLyricIndex(ready.lyrics.lines, 12_000L))

        val afterLoad = server.requestCount
        controller.openPlayer()
        controller.closeLyrics()
        assertFalse(controller.ui.value.lyricsOpen)
        assertTrue(controller.ui.value.playerOpen)
        controller.openLyrics()
        assertTrue(controller.ui.value.lyricsOpen)
        assertEquals(LyricsStatus.Ready, controller.ui.value.lyrics.status)
        assertEquals(afterLoad, server.requestCount)
        controller.closeLyrics()
        assertTrue(controller.ui.value.playerOpen)
        controller.closePlayer()

        val uriB = "spotify:track:def"
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = uriB, title = "Other Song"),
                trackKey = uriB,
            ),
        )
        assertEquals(LyricsStatus.Idle, controller.ui.value.lyrics.status)
        assertEquals(uriB, controller.ui.value.lyrics.uri)
        assertEquals(afterLoad, server.requestCount)

        enqueueJson("""{"uri":"$uriB","available":false,"synced":false,"lines":[],"reason":"no_lyrics"}""")
        controller.openLyrics()
        val plainRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(uriB, plainRequest.requestUrl?.queryParameter("uri"))
        assertEquals(LyricsStatus.Unavailable, controller.ui.value.lyrics.status)
        assertEquals("no_lyrics", controller.ui.value.lyrics.reason)
        assertTrue(controller.ui.value.lyrics.lines.isEmpty())
        assertTrue(lyricsStateMessage(controller.ui.value.lyrics).contains("No lyrics"))

        controller.showTab(MainTab.Home)
        assertFalse(controller.ui.value.lyricsOpen)
    }

    @Test
    fun lyricsFailuresAreHonestRetryableAndMissingTrackIdsNeverRequest() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uriA = "spotify:track:abc"
        controller.ingestState(state(playing = true, playback = "playing"))

        server.enqueue(
            MockResponse().setResponseCode(429).addHeader("Retry-After", "3")
                .setBody("""{"error":"discovery is rate limited"}"""),
        )
        controller.openLyrics()
        val limited = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(uriA, limited.requestUrl?.queryParameter("uri"))
        assertEquals(LyricsStatus.Failed, controller.ui.value.lyrics.status)
        assertEquals("rate_limited", controller.ui.value.lyrics.reason)
        assertTrue(lyricsStateMessage(controller.ui.value.lyrics).contains("temporarily unavailable"))
        assertTrue(controller.ui.value.lyrics.lines.isEmpty())

        enqueueJson(
            """{"uri":"$uriA","available":true,"synced":false,"lines":[{"startTimeMs":0,"text":"Synthetic plain line one"},{"startTimeMs":0,"text":"Synthetic plain line two"}]}""",
        )
        controller.retryLyrics()
        val retry = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(uriA, retry.requestUrl?.queryParameter("uri"))
        assertEquals(LyricsStatus.Ready, controller.ui.value.lyrics.status)
        assertFalse(controller.ui.value.lyrics.synced)
        assertEquals(2, controller.ui.value.lyrics.lines.size)

        val uriB = "spotify:track:missing"
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"not found"}"""))
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = uriB, title = "No Lyrics"),
                trackKey = uriB,
            ),
        )
        val missing = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(uriB, missing.requestUrl?.queryParameter("uri"))
        assertTrue(controller.ui.value.lyricsOpen)
        assertEquals(LyricsStatus.Unavailable, controller.ui.value.lyrics.status)
        assertEquals("unsupported", controller.ui.value.lyrics.reason)
        assertTrue(controller.ui.value.lyrics.lines.isEmpty())

        val uriC = "spotify:track:broken"
        server.enqueue(MockResponse().setBody("""{"uri":"$uriC","available":true,"synced":true,"lines":[]}"""))
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = uriC, title = "Broken Response"),
                trackKey = uriC,
            ),
        )
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(LyricsStatus.Failed, controller.ui.value.lyrics.status)
        assertEquals("failed", controller.ui.value.lyrics.reason)
        assertTrue(lyricsStateMessage(controller.ui.value.lyrics).contains("couldn't be loaded"))

        val beforeMissingUri = server.requestCount
        val noUriTrack = Track(
            title = "Ad or local item",
            artist = "Unknown",
            durationMs = 30_000L,
            trackId = "/com/spotify/track/not-a-valid-id",
        )
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = noUriTrack,
                trackKey = "ad-local",
            ),
        )
        assertEquals(LyricsStatus.Unavailable, controller.ui.value.lyrics.status)
        assertEquals("no_uri", controller.ui.value.lyrics.reason)
        assertEquals(beforeMissingUri, server.requestCount)

        controller.ingestState(
            state(
                playing = false,
                playback = "stopped",
                lifecycle = LifecycleStatus(state = "stopped"),
            ),
        )
        assertNull(controller.ui.value.displayedTrack)
        assertTrue(controller.ui.value.lyricsOpen)
        assertEquals(LyricsStatus.Unavailable, controller.ui.value.lyrics.status)
        assertEquals("no_track", controller.ui.value.lyrics.reason)
        assertEquals(beforeMissingUri, server.requestCount)

        controller.closePlayer()
        assertFalse(controller.ui.value.lyricsOpen)
    }

    @Test
    fun lyricsUnauthorizedClosesOverlayAndResetsSessionState() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true, playback = "playing"))

        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"authentication required"}"""))
        controller.openLyrics()
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/lyrics", request.requestUrl?.encodedPath)

        assertEquals(AuthState.Login, controller.ui.value.auth)
        assertFalse(controller.ui.value.lyricsOpen)
        assertEquals(LyricsStatus.Idle, controller.ui.value.lyrics.status)
        assertTrue(controller.ui.value.lyrics.lines.isEmpty())
    }

    @Test
    fun lyricsTrackSwitchPublishesConsistentTrackAndLyricsState() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uriA = "spotify:track:abc"
        val uriB = "spotify:track:def"
        controller.ingestState(state(playing = true, playback = "playing"))
        enqueueJson(
            """{"uri":"$uriA","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"First track line"}]}""",
        )
        controller.openLyrics()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(LyricsStatus.Ready, controller.ui.value.lyrics.status)

        val seen = mutableListOf<Pair<String, LyricsState>>()
        val collector = backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
            controller.ui.collect { seen.add(it.trackKey to it.lyrics) }
        }
        try {
            enqueueJson(
                """{"uri":"$uriB","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"Second track line"}]}""",
            )
            controller.ingestState(
                state(playing = true, playback = "playing").copy(
                    track = track().copy(trackId = uriB, title = "Second Track"),
                    trackKey = uriB,
                ),
            )
            server.takeRequest(1, TimeUnit.SECONDS)!!
        } finally {
            collector.cancel()
        }

        val trackBStates = seen.filter { it.first == uriB }
        assertTrue(trackBStates.isNotEmpty())
        // A state with the new track key must never carry the previous
        // track's lyrics while the new request is starting.
        assertTrue(trackBStates.all { it.second.uri == uriB })
        assertEquals(LyricsStatus.Ready, controller.ui.value.lyrics.status)
        assertEquals("Second track line", controller.ui.value.lyrics.lines.single().text)
    }

    @Test
    fun lyricsTrackSwitchDiscardsStaleNetworkResponse() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        val controller = ControlController(
            store = store,
            scope = scope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
        fun awaitUi(condition: (AppUiState) -> Boolean) {
            val deadline = System.currentTimeMillis() + 3_000L
            while (!condition(controller.ui.value)) {
                if (System.currentTimeMillis() > deadline) {
                    throw AssertionError("timed out waiting for UI state; got ${controller.ui.value.lyrics}")
                }
                Thread.sleep(10)
            }
        }

        enqueueLogin()
        controller.login(server.url("/").toString(), "secret-token")
        awaitUi { it.auth == AuthState.Main }
        server.takeRequest(1, TimeUnit.SECONDS)!!
        controller.showTab(MainTab.Search)
        val uriA = "spotify:track:abc"
        val uriB = "spotify:track:def"
        controller.ingestState(state(playing = true, playback = "playing"))

        val requestAStarted = CountDownLatch(1)
        val releaseA = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val uri = request.requestUrl?.queryParameter("uri")
                return when (uri) {
                    uriA -> {
                        requestAStarted.countDown()
                        releaseA.await(2, TimeUnit.SECONDS)
                        MockResponse().setBody(
                            """{"uri":"$uriA","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"Stale first track line"}]}""",
                        )
                    }
                    uriB -> MockResponse().setBody(
                        """{"uri":"$uriB","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"Fresh second track line"}]}""",
                    )
                    else -> MockResponse().setResponseCode(400)
                }
            }
        }
        try {
            controller.openLyrics()
            assertTrue(requestAStarted.await(2, TimeUnit.SECONDS))
            assertEquals(LyricsStatus.Loading, controller.ui.value.lyrics.status)

            controller.ingestState(
                state(playing = true, playback = "playing").copy(
                    track = track().copy(trackId = uriB, title = "Second Track"),
                    trackKey = uriB,
                ),
            )
            awaitUi { it.lyrics.uri == uriB && it.lyrics.status == LyricsStatus.Ready }
            assertEquals("Fresh second track line", controller.ui.value.lyrics.lines.single().text)

            releaseA.countDown()
            Thread.sleep(150)
            assertEquals(uriB, controller.ui.value.lyrics.uri)
            assertEquals("Fresh second track line", controller.ui.value.lyrics.lines.single().text)
            assertFalse(controller.ui.value.lyrics.lines.any { it.text.contains("Stale") })
        } finally {
            releaseA.countDown()
        }
    }

    @Test
    fun likeNotificationSlotStaysPendingAcrossSkipsAndStaleOrMissingExpectationsCannotMutate() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        val uriA = "spotify:track:abc"
        val uriB = "spotify:track:def"

        enqueueJson("""{"uri":"$uriA","liked":true}""")
        controller.ingestState(state(playing = true, playback = "playing"))
        controller.ensureCurrentLikeKnown()
        server.takeRequest(1, TimeUnit.SECONDS)!!
        val confirmedA = sessionLikeButtonOf(controller.ui.value)!!
        assertTrue(confirmedA.actionable)
        assertTrue(confirmedA.filled)
        assertEquals(uriA, confirmedA.uri)
        assertEquals(PlaybackCustomActions.ACTION_LIKE, confirmedA.commandAction)

        // Track just changed: the old confirmed fill is no longer valid. The
        // slot stays visible as outline+pending with an inert command.
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = uriB, title = "Other Song"),
                trackKey = uriB,
            ),
        )
        val pendingB = sessionLikeButtonOf(controller.ui.value)!!
        assertFalse(pendingB.filled)
        assertFalse(pendingB.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, pendingB.commandAction)
        assertEquals("Checking favorite\u2026", pendingB.label)

        val beforeStale = server.requestCount
        // Stale confirmed A click and pending B clicks must not mutate anything.
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uriA,
                expectedUri = uriA,
                expectedLiked = true,
            ),
        )
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uriB,
                expectedUri = uriB,
                expectedLiked = false,
            ),
        )
        assertFalse(
            controller.handleWidgetAction(
                WidgetAction.LIKE,
                expectedTrackKey = uriB,
                expectedUri = uriB,
                expectedLiked = false,
            ),
        )
        assertEquals(beforeStale, server.requestCount)

        // Brief missing metadata between skips keeps the pending slot and
        // clears stale liked state without issuing any request.
        controller.ingestState(
            state(playing = true, playback = "playing").copy(track = null, trackKey = ""),
        )
        val missing = sessionLikeButtonOf(controller.ui.value)!!
        assertFalse(missing.filled)
        assertFalse(missing.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, missing.commandAction)
        controller.ensureCurrentLikeKnown()
        assertEquals(TrackLikeState(), controller.ui.value.like)
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uriB,
                expectedUri = uriB,
                expectedLiked = true,
            ),
        )
        assertEquals(beforeStale, server.requestCount)

        // Confirmed state for the new track fills/actions only that same track.
        enqueueJson("""{"uri":"$uriB","liked":false}""")
        controller.ingestState(
            state(playing = true, playback = "playing").copy(
                track = track().copy(trackId = uriB, title = "Other Song"),
                trackKey = uriB,
            ),
        )
        controller.ensureCurrentLikeKnown()
        val getB = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals(uriB, getB.requestUrl?.queryParameter("uri"))
        val confirmedB = sessionLikeButtonOf(controller.ui.value)!!
        assertTrue(confirmedB.actionable)
        assertFalse(confirmedB.filled)
        assertEquals("Like", confirmedB.label)
        assertEquals(PlaybackCustomActions.ACTION_LIKE, confirmedB.commandAction)
        assertEquals(false, confirmedB.liked)
        // The pending button captured before the response stays inert forever.
        assertFalse(pendingB.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, pendingB.commandAction)

        val beforeBStale = server.requestCount
        // Stale expectations and a command missing expectedLiked must remain
        // rejected even after the new track's confirmed response arrived.
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uriA,
                expectedUri = uriA,
                expectedLiked = true,
            ),
        )
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uriB,
                expectedUri = uriB,
                expectedLiked = true,
            ),
        )
        assertFalse(
            controller.toggleLike(
                expectedTrackKey = uriB,
                expectedUri = uriB,
                expectedLiked = null,
            ),
        )
        assertEquals(beforeBStale, server.requestCount)

        enqueueJson("""{"uri":"$uriB","liked":true}""")
        assertTrue(
            controller.toggleLike(
                expectedTrackKey = uriB,
                expectedUri = uriB,
                expectedLiked = false,
            ),
        )
        val post = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", post.method)
        assertEquals("""{"uri":"$uriB","liked":true}""", post.body.readUtf8())
        val confirmedBAfter = sessionLikeButtonOf(controller.ui.value)!!
        assertTrue(confirmedBAfter.filled)
        assertTrue(confirmedBAfter.actionable)
        assertEquals("Unlike", confirmedBAfter.label)
    }

    @Test
    fun userActivitySlidesSessionOnlyOncePerDayAndUsesServerSchedule() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS) // login
        controller.showTab(MainTab.Search)
        controller.ingestState(state(sessionRenewAfterSeconds = 86_400L))

        // Passive state ingestion and user input before the daily window do not
        // contact the renewal endpoint.
        nowMs += 86_400_000L - 1_000L
        controller.ingestState(state(sessionRenewAfterSeconds = 1L))
        controller.noteUserActivity()
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))

        // Exactly at the daily boundary, user activity renews via the existing
        // authenticated session with the CSRF header.
        nowMs += 1_000L
        enqueueJson("""{"renewed":true,"expiresAt":"2027-01-01T00:00:00Z","renewAfterSeconds":86400}""")
        controller.noteUserActivity()
        val refresh = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", refresh.method)
        assertEquals("/api/session/refresh", refresh.requestUrl?.encodedPath)
        assertEquals("csrf-value", refresh.getHeader("X-Control-CSRF"))
        assertNotNull(refresh.getHeader("Origin"))
        assertTrue(refresh.getHeader("Cookie")!!.contains("ra_control_session=session-value"))

        // A second interaction on the same day does not renew again.
        controller.noteUserActivity()
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))

        // A shorter server-provided renewal window is honored on the next window.
        nowMs += 86_400_000L
        enqueueJson("""{"renewed":false,"renewAfterSeconds":30}""")
        controller.noteUserActivity()
        assertEquals("/api/session/refresh", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        nowMs += 29_000L
        controller.noteUserActivity()
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))
        nowMs += 1_000L
        enqueueJson("""{"renewed":true,"renewAfterSeconds":86400}""")
        controller.noteUserActivity()
        assertEquals("/api/session/refresh", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
    }

    @Test
    fun passiveSyncAndSseNeverRenewSession() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS) // login
        controller.showTab(MainTab.Search)
        controller.ingestState(state(sessionRenewAfterSeconds = 30L))

        // Even when the schedule is due, only explicit user activity renews.
        nowMs += 30_000L
        controller.ingestState(state(sessionRenewAfterSeconds = 0L))
        enqueueJson(AppJson.encodeToString(StatePayload.serializer(), state(sessionRenewAfterSeconds = 0L)))
        controller.refreshState()
        val stateRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/state", stateRequest.requestUrl?.encodedPath)
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))

        // The next explicit user action triggers one renewal request.
        enqueueJson("""{"renewed":true,"renewAfterSeconds":86400}""")
        controller.noteUserActivity()
        assertEquals("/api/session/refresh", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
    }
}

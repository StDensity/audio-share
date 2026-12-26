package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import dev.remoteaudio.control.allowLoopbackHttpUrl
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

@OptIn(ExperimentalCoroutinesApi::class)
class SpotifyStartupTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var scope: CoroutineScope
    private val paths = mutableListOf<String>()
    private var nowMs = 1_700_000_000_000L

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        paths.clear()
    }

    @After
    fun tearDown() {
        runCatching { scope.cancel() }
        runCatching { server.shutdown() }
    }

    private fun newController(testScope: CoroutineScope): ControlController {
        val parentScheduler = (testScope.coroutineContext[kotlin.coroutines.ContinuationInterceptor] as? TestDispatcher)?.scheduler
            ?: TestCoroutineScheduler()
        val controllerScope = CoroutineScope(
            testScope.coroutineContext +
                SupervisorJob(testScope.coroutineContext[kotlinx.coroutines.Job]) +
                UnconfinedTestDispatcher(parentScheduler),
        )
        scope = controllerScope
        return ControlController(
            store = store,
            plainStore = store,
            scope = controllerScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { nowMs },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
    }

    private fun login(controller: ControlController) {
        server.enqueue(
            MockResponse()
                .setResponseCode(303)
                .addHeader("Location", "/")
                .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict"),
        )
        controller.login(server.url("/").toString(), "secret-token")
        assertEquals(AuthState.Main, controller.ui.value.auth)
        server.takeRequest(1, TimeUnit.SECONDS)
    }

    private fun stateJson(
        lifecycle: String,
        available: Boolean = lifecycle == "ready" || lifecycle == "idle",
        connection: String = if (available) "connected" else "disconnected",
        playback: String = if (lifecycle == "stopped") "stopped" else if (available) "idle" else "unavailable",
    ): String = """
        {
          "available": $available,
          "connection": "$connection",
          "playback": "$playback",
          "lifecycle": {"state": "$lifecycle"},
          "capabilities": {"play": true, "pause": true},
          "listener": {"state": "active", "listenerId": "self-listener-0001", "generation": 3},
          "intent": {"kind": "play", "version": 1, "source": "user"},
          "intentVersion": 1,
          "serverTime": "2026-12-18T12:00:00Z",
          "track": {"title": "Song", "artist": "Artist", "trackId": "spotify:track:abc", "uri": "spotify:track:abc"}
        }
    """.trimIndent()

    @Test
    fun foregroundStartsStoppedSpotifyOnceWithoutPlaybackSideEffects() = runTest {
        store.putString("listener_id", "android-listener-0001")
        store.putString(
            "listener_lease",
            """{"leaseId":"lease-111","generation":3,"streamPath":"/stream?lease=lease-111&generation=3","state":"active"}""",
        )
        var stateCalls = 0
        var startCalls = 0
        val controller = newController(backgroundScope)
        login(controller)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                paths.add(path)
                return when (path) {
                    "/api/state" -> {
                        stateCalls += 1
                        if (stateCalls == 1) {
                            MockResponse().setBody(stateJson("stopped", available = false, connection = "disconnected", playback = "stopped"))
                        } else {
                            MockResponse().setBody(stateJson("ready"))
                        }
                    }
                    "/api/lifecycle/start" -> {
                        startCalls += 1
                        MockResponse().setBody("""{"state":"starting"}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        controller.onAppForeground()
        assertEquals(SpotifyStartupPhase.Starting, controller.ui.value.spotifyStartup.phase)
        testScheduler.advanceTimeBy(600)
        testScheduler.runCurrent()

        assertEquals(1, startCalls)
        assertEquals(SpotifyStartupPhase.Idle, controller.ui.value.spotifyStartup.phase)
        assertFalse(paths.any { it == "/api/play" || it == "/api/pause" || it == "/api/play-uri" })
        assertTrue(paths.contains("/api/lifecycle/start"))
    }

    @Test
    fun foregroundDoesNotStartLifecycleWhenSpotifyIsAlreadyRunning() = runTest {
        var startCalls = 0
        val controller = newController(backgroundScope)
        login(controller)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                paths.add(path)
                if (path == "/api/state") {
                    return MockResponse().setBody(stateJson("ready"))
                }
                if (path == "/api/lifecycle/start") startCalls += 1
                return MockResponse().setResponseCode(404)
            }
        }
        controller.onAppForeground()
        testScheduler.runCurrent()

        assertEquals(0, startCalls)
        assertEquals(SpotifyStartupPhase.Idle, controller.ui.value.spotifyStartup.phase)
        assertFalse(paths.contains("/api/play"))
        assertFalse(paths.contains("/api/pause"))
    }

    @Test
    fun failedStartupExposesRetryThatStartsSpotifyOnReload() = runTest {
        var stateCalls = 0
        var startCalls = 0
        var failedOnce = false
        val controller = newController(backgroundScope)
        login(controller)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                paths.add(path)
                return when (path) {
                    "/api/state" -> {
                        stateCalls += 1
                        if (stateCalls <= 2) {
                            MockResponse().setBody(stateJson("stopped", available = false, connection = "disconnected", playback = "stopped"))
                        } else {
                            MockResponse().setBody(stateJson("ready"))
                        }
                    }
                    "/api/lifecycle/start" -> {
                        startCalls += 1
                        if (!failedOnce) {
                            failedOnce = true
                            MockResponse().setResponseCode(503)
                                .setBody("""{"error":"lifecycle agent unavailable","lifecycle":{"state":"unavailable","error":"agent down"}}""")
                        } else {
                            MockResponse().setBody("""{"state":"starting"}""")
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        controller.onAppForeground()
        testScheduler.runCurrent()
        assertEquals(SpotifyStartupPhase.Failed, controller.ui.value.spotifyStartup.phase)
        assertTrue(controller.ui.value.spotifyStartup.canRetry)
        assertTrue(controller.ui.value.spotifyStartup.message.isNotBlank())
        assertEquals(1, startCalls)

        controller.retrySpotifyStartup()
        testScheduler.advanceTimeBy(600)
        testScheduler.runCurrent()
        assertEquals(2, startCalls)
        assertEquals(SpotifyStartupPhase.Idle, controller.ui.value.spotifyStartup.phase)
        assertFalse(paths.any { it == "/api/play" || it == "/api/pause" })
    }

    @Test
    fun artistNameLookupOpensProfileOnlyForExactSearchMatch() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                paths.add(path)
                return when (path) {
                    "/api/search" -> MockResponse().setBody(
                        """{"query":"Fixture Artist","tracks":[],"artists":[{"uri":"spotify:artist:artist1","name":"Fixture Artist"}],"albums":[],"playlists":[]}""",
                    )
                    "/api/artist" -> MockResponse().setBody(
                        """{"available":true,"uri":"spotify:artist:artist1","name":"Fixture Artist","topTracks":[],"albums":[],"relatedArtists":[],"sections":[{"title":"Radio","artists":[{"uri":"spotify:artist:artist2","name":"Other"}]}]}""",
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        controller.openArtistByName("Fixture Artist")
        testScheduler.runCurrent()

        assertTrue(paths.contains("/api/search"))
        assertTrue(paths.contains("/api/artist"))
        val page = controller.ui.value.activeDetail as? ArtistDetailPage
        assertEquals("spotify:artist:artist1", page?.uri)
        assertEquals("Radio", page?.data?.sections?.single()?.title)
        assertFalse(paths.any { it == "/api/play-uri" })
    }
}

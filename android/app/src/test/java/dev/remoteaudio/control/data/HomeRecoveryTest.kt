package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import dev.remoteaudio.control.allowLoopbackHttpUrl
import kotlinx.coroutines.CoroutineDispatcher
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@OptIn(ExperimentalCoroutinesApi::class)
class HomeRecoveryTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var scope: CoroutineScope

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
    }

    @After
    fun tearDown() {
        runCatching { scope.cancel() }
        runCatching { server.shutdown() }
    }

    private fun newController(
        testScope: CoroutineScope,
        ioDispatcher: CoroutineDispatcher = Dispatchers.Unconfined,
    ): ControlController {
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
            ioDispatcher = ioDispatcher,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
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
        server.takeRequest(1, TimeUnit.SECONDS)!!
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
          "sessionAuthenticated": true,
          "serverTime": "2026-12-18T12:00:00Z",
          "track": {"title": "Song", "artist": "Artist", "trackId": "spotify:track:abc", "uri": "spotify:track:abc"}
        }
    """.trimIndent()

    private fun readyState(): StatePayload =
        AppJson.decodeFromString(StatePayload.serializer(), stateJson("ready"))

    private val homeSuccess = """{"available":true,"playlists":[],"recent":[],"liked":[]}"""

    @Test
    fun startupHomeServerErrorRecoversHandsFreeAfterBoundedRetry() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        var stateCalls = 0
        var homeCalls = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/api/state" -> {
                        stateCalls += 1
                        if (stateCalls == 1) {
                            MockResponse().setBody(
                                stateJson("stopped", available = false, connection = "disconnected", playback = "stopped"),
                            )
                        } else {
                            MockResponse().setBody(stateJson("ready"))
                        }
                    }
                    "/api/lifecycle/start" -> MockResponse().setBody("""{"state":"starting"}""")
                    "/api/home" -> {
                        homeCalls += 1
                        if (homeCalls == 1) {
                            MockResponse().setBody("""{"available":false,"error":"server_error"}""")
                        } else {
                            MockResponse().setBody(homeSuccess)
                        }
                    }
                    "/api/recommendations" -> MockResponse().setBody("""{"available":true,"sections":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        controller.onAppForeground()
        testScheduler.advanceTimeBy(600)
        testScheduler.runCurrent()

        assertEquals(SpotifyStartupPhase.Idle, controller.ui.value.spotifyStartup.phase)
        assertEquals(1, homeCalls)
        assertTrue(controller.ui.value.homeBusy)
        assertTrue(controller.ui.value.home?.available != true)

        // No pull-to-refresh or Retry tap: the pending startup Home load retries itself.
        testScheduler.advanceTimeBy(1_100)
        testScheduler.runCurrent()

        assertEquals(2, homeCalls)
        assertEquals(true, controller.ui.value.home?.available)
        assertNull(controller.ui.value.homeStatus)
        assertFalse(controller.ui.value.homeBusy)

        testScheduler.advanceTimeBy(60_000)
        testScheduler.runCurrent()
        assertEquals(2, homeCalls)
    }

    @Test
    fun loginHomeServerErrorRecoversAutomatically() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        var homeCalls = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath.orEmpty()) {
                    "/api/home" -> {
                        homeCalls += 1
                        if (homeCalls == 1) {
                            MockResponse().setBody("""{"available":false,"error":"server_error"}""")
                        } else {
                            MockResponse().setBody(homeSuccess)
                        }
                    }
                    "/api/recommendations" -> MockResponse().setBody("""{"available":true,"sections":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        controller.ingestState(readyState())
        testScheduler.runCurrent()
        assertEquals(1, homeCalls)
        assertTrue(controller.ui.value.homeBusy)

        testScheduler.advanceTimeBy(1_100)
        testScheduler.runCurrent()

        assertEquals(2, homeCalls)
        assertEquals(true, controller.ui.value.home?.available)
        assertNull(controller.ui.value.homeStatus)
        assertFalse(controller.ui.value.homeBusy)
    }

    @Test
    fun persistentHomeServerErrorStopsAfterBoundedRetriesAndKeepsManualRetry() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        var homeCalls = 0
        var recover = false
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath.orEmpty()) {
                    "/api/home" -> {
                        homeCalls += 1
                        if (recover) {
                            MockResponse().setBody(homeSuccess)
                        } else {
                            MockResponse().setBody("""{"available":false,"error":"server_error"}""")
                        }
                    }
                    "/api/recommendations" -> MockResponse().setBody("""{"available":true,"sections":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        controller.ingestState(readyState())
        testScheduler.runCurrent()
        assertEquals(1, homeCalls)

        testScheduler.advanceTimeBy(120_000)
        testScheduler.runCurrent()

        assertEquals(6, homeCalls)
        assertEquals(false, controller.ui.value.home?.available)
        assertFalse(controller.ui.value.homeBusy)
        assertTrue(controller.ui.value.homeStatus?.isError == true)
        assertTrue(controller.ui.value.homeStatus?.text?.contains("server_error") == true)

        testScheduler.advanceTimeBy(120_000)
        testScheduler.runCurrent()
        assertEquals(6, homeCalls)

        recover = true
        controller.loadHome(true)
        testScheduler.runCurrent()
        assertEquals(7, homeCalls)
        assertEquals(true, controller.ui.value.home?.available)
        assertNull(controller.ui.value.homeStatus)
    }

    @Test
    fun logoutCancelsPendingHomeRetryWithoutIssuingMoreRequests() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        var homeCalls = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when {
                    request.requestUrl?.encodedPath == "/api/session" && request.method == "DELETE" ->
                        MockResponse().setResponseCode(204)
                    request.requestUrl?.encodedPath == "/api/home" -> {
                        homeCalls += 1
                        MockResponse().setBody("""{"available":false,"error":"server_error"}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        controller.ingestState(readyState())
        testScheduler.runCurrent()
        assertEquals(1, homeCalls)
        assertTrue(controller.ui.value.homeBusy)

        controller.signOut()
        testScheduler.runCurrent()
        assertEquals(AuthState.Login, controller.ui.value.auth)
        assertNull(controller.ui.value.home)
        assertFalse(controller.ui.value.homeBusy)
        assertFalse(store.snapshot().keys.contains("cache_home_v1"))

        testScheduler.advanceTimeBy(120_000)
        testScheduler.runCurrent()
        assertEquals(1, homeCalls)
        assertEquals(AuthState.Login, controller.ui.value.auth)
    }

    @Test
    fun staleHomeResponseFromLoggedOutSessionCannotOverwriteNewSessionOrClearItsBusyState() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        val controller = ControlController(
            store = store,
            plainStore = store,
            scope = scope,
            ioDispatcher = Dispatchers.IO,
            clock = { System.currentTimeMillis() },
            elapsed = { System.nanoTime() / 1_000_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )

        fun awaitUi(timeoutMs: Long = 4_000L, condition: (AppUiState) -> Boolean) {
            val deadline = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < deadline) {
                if (condition(controller.ui.value)) return
                Thread.sleep(10)
            }
            assertTrue("condition not met; ui=${controller.ui.value.home} busy=${controller.ui.value.homeBusy}", condition(controller.ui.value))
        }

        val oldHomeStarted = CountDownLatch(1)
        val releaseOldHome = CountDownLatch(1)
        val oldHomeDispatchDone = CountDownLatch(1)
        val newHomeStarted = CountDownLatch(1)
        val releaseNewHome = CountDownLatch(1)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when {
                    path == "/api/session" && request.method == "POST" -> {
                        val token = request.body.readUtf8()
                        val session = if (token.contains("old-token")) "session-old" else "session-new"
                        MockResponse()
                            .setResponseCode(303)
                            .addHeader("Location", "/")
                            .addHeader("Set-Cookie", "ra_control_session=$session; Path=/; HttpOnly; SameSite=Strict")
                            .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
                    }
                    path == "/api/session" && request.method == "DELETE" ->
                        MockResponse().setResponseCode(204)
                    path == "/api/home" -> {
                        val cookie = request.getHeader("Cookie").orEmpty()
                        if (cookie.contains("session-old")) {
                            oldHomeStarted.countDown()
                            releaseOldHome.await(3, TimeUnit.SECONDS)
                            oldHomeDispatchDone.countDown()
                            MockResponse().setBody(
                                """{"available":true,"playlists":[{"uri":"spotify:playlist:stale","name":"Stale"}],"recent":[],"liked":[]}""",
                            )
                        } else {
                            newHomeStarted.countDown()
                            releaseNewHome.await(3, TimeUnit.SECONDS)
                            MockResponse().setBody(
                                """{"available":true,"playlists":[{"uri":"spotify:playlist:fresh","name":"Fresh"}],"recent":[],"liked":[]}""",
                            )
                        }
                    }
                    path == "/api/recommendations" -> MockResponse().setBody("""{"available":true,"sections":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        try {
            controller.login(server.url("/").toString(), "old-token")
            awaitUi { it.auth == AuthState.Main }
            controller.ingestState(readyState())
            assertTrue(oldHomeStarted.await(2, TimeUnit.SECONDS))
            assertTrue(controller.ui.value.homeBusy)

            controller.signOut()
            awaitUi { it.auth == AuthState.Login }

            controller.login(server.url("/").toString(), "new-token")
            awaitUi { it.auth == AuthState.Main }
            controller.ingestState(readyState())
            assertTrue(newHomeStarted.await(2, TimeUnit.SECONDS))
            assertTrue(controller.ui.value.homeBusy)

            // The logged-out session's late response must be ignored and must
            // not clear the new session's in-flight Home load.
            releaseOldHome.countDown()
            assertTrue(oldHomeDispatchDone.await(2, TimeUnit.SECONDS))
            Thread.sleep(250)
            assertTrue(controller.ui.value.homeBusy)
            assertTrue(controller.ui.value.home?.available != true)
            assertFalse(store.getString("cache_home_v1").orEmpty().contains("Stale"))

            releaseNewHome.countDown()
            awaitUi { it.home?.available == true && !it.homeBusy }
            assertEquals("Fresh", controller.ui.value.home?.playlists?.singleOrNull()?.name)
            assertNull(controller.ui.value.homeStatus)
            assertFalse(store.getString("cache_home_v1").orEmpty().contains("Stale"))
        } finally {
            releaseOldHome.countDown()
            releaseNewHome.countDown()
        }
    }
}

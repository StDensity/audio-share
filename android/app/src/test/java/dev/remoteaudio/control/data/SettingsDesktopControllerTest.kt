package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import dev.remoteaudio.control.allowLoopbackHttpUrl
import kotlin.coroutines.ContinuationInterceptor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

@OptIn(ExperimentalCoroutinesApi::class)
class SettingsDesktopControllerTest {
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
        val scheduler = (parent.coroutineContext[ContinuationInterceptor] as? TestDispatcher)?.scheduler
        return CoroutineScope(
            parent.coroutineContext + SupervisorJob(parent.coroutineContext[Job]) +
                UnconfinedTestDispatcher(scheduler),
        )
    }

    private fun newController(
        testScope: CoroutineScope,
        backingStore: InMemoryKeyValueStore = store,
        normalize: (String) -> Result<dev.remoteaudio.control.util.NormalizedBaseUrl> = ::allowLoopbackHttpUrl,
    ): ControlController {
        val controllerScope = childScope(testScope)
        scope = controllerScope
        return ControlController(
            store = backingStore,
            scope = controllerScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = false,
            normalizeUrl = normalize,
        )
    }

    private fun enqueueLogin(includeDesktopCookie: Boolean = false) {
        val response = MockResponse()
            .setResponseCode(303)
            .addHeader("Location", "/")
            .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
            .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict")
        if (includeDesktopCookie) {
            response.addHeader("Set-Cookie", "ra_desktop=desktop-token; Path=/; HttpOnly; SameSite=Strict")
        }
        server.enqueue(response)
    }

    private fun login(controller: ControlController, includeDesktopCookie: Boolean = false) {
        enqueueLogin(includeDesktopCookie)
        controller.login(server.url("/").toString(), "secret-token")
        assertEquals(AuthState.Main, controller.ui.value.auth)
    }

    private fun state(
        playback: String = "idle",
        lifecycle: LifecycleStatus = LifecycleStatus(state = "ready"),
        repeat: String = "none",
        repeatCapability: Boolean = true,
    ) = StatePayload(
        available = true,
        connection = "connected",
        serverTime = "2026-12-18T12:00:00Z",
        playing = playback == "playing",
        stopped = false,
        playback = playback,
        track = Track(title = "Song", artist = "Artist", durationMs = 180_000, trackId = "spotify:track:abc"),
        positionMs = 1000,
        volume = 0.5,
        repeat = repeat,
        capabilities = Capabilities(
            play = true,
            pause = true,
            next = true,
            previous = true,
            seek = true,
            volume = true,
            repeat = repeatCapability,
        ),
        lifecycle = lifecycle,
        listener = ListenerInfo(state = "none"),
        sessionAuthenticated = true,
        trackKey = "spotify:track:abc",
    )

    private fun secureSeedController(testScope: CoroutineScope): ControlController {
        val secureStore = InMemoryKeyValueStore()
        val jar = PersistentCookieJar(secureStore) { nowMs }
        val url = "https://audio.example.test/".toHttpUrl()
        jar.saveFromResponse(
            url,
            listOf(
                Cookie.Builder()
                    .name("ra_control_session")
                    .value("session-secret")
                    .domain("audio.example.test")
                    .path("/")
                    .secure()
                    .httpOnly()
                    .build(),
                Cookie.Builder()
                    .name("ra_control_csrf")
                    .value("csrf-secret")
                    .domain("audio.example.test")
                    .path("/")
                    .secure()
                    .build(),
            ),
        )
        secureStore.putString("server_url", "https://audio.example.test/")
        val controllerScope = childScope(testScope)
        scope = controllerScope
        return ControlController(
            store = secureStore,
            scope = controllerScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { elapsedMs },
            autoSync = false,
        )
    }

    @Test
    fun openSettingsRefreshesHealthAndCloseSettings() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(
            MockResponse().setBody(
                """{"status":"ok","version":"1.2.3","uptimeSeconds":125,"ffmpeg":"ok"}""",
            ),
        )
        controller.openSettings()
        assertTrue(controller.ui.value.settingsOpen)
        assertFalse(controller.ui.value.healthBusy)
        assertEquals("ok", controller.ui.value.health?.status)
        assertEquals("1.2.3", controller.ui.value.health?.version)
        assertNull(controller.ui.value.healthError)
        val healthRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", healthRequest.method)
        assertEquals("/healthz", healthRequest.requestUrl?.encodedPath)

        controller.closeSettings()
        assertFalse(controller.ui.value.settingsOpen)

        server.enqueue(
            MockResponse().setResponseCode(503).setBody(
                """{"status":"degraded","version":"1.2.3","uptimeSeconds":90,"ffmpeg":"unavailable"}""",
            ),
        )
        controller.refreshServerHealth()
        assertEquals("degraded", controller.ui.value.health?.status)
        assertNull(controller.ui.value.healthError)
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))
        controller.refreshServerHealth()
        assertFalse(controller.ui.value.healthBusy)
        assertNotNull(controller.ui.value.healthError)
        server.takeRequest(1, TimeUnit.SECONDS)
    }

    @Test
    fun desktopRespectsLifecycleProtectionAndSeedsWebViewBridge() = runTest {
        val controller = secureSeedController(backgroundScope)
        assertEquals(AuthState.Main, controller.ui.value.auth)

        for (blocked in listOf("stopped", "starting", "stopping", "failed")) {
            controller.ingestState(state(lifecycle = LifecycleStatus(state = blocked)))
            assertTrue("expected $blocked to block desktop", controller.ui.value.desktopBlocked)
            assertFalse(controller.openDesktop())
            assertFalse(controller.ui.value.desktopOpen)
        }

        controller.ingestState(state(lifecycle = LifecycleStatus(state = "ready")))
        assertFalse(controller.ui.value.desktopBlocked)
        val seed = controller.desktopBridgeSeed()
        assertNotNull(seed)
        assertEquals("https://audio.example.test", seed!!.base.origin)
        assertEquals("https://audio.example.test/desktop#viewer", seed.desktopUrl)
        assertEquals("session-secret", seed.sessionCookie)
        assertEquals("csrf-secret", seed.csrfCookie)
        assertFalse(seed.toString().contains("secret"))

        assertTrue(controller.openDesktop())
        assertTrue(controller.ui.value.desktopOpen)
        assertFalse(controller.openDesktop())
        controller.closeDesktop()
        assertFalse(controller.ui.value.desktopOpen)
    }

    @Test
    fun closeDesktopImportsCookieStopsAgentAndClearsIt() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(
            MockResponse()
                .setResponseCode(204)
                .addHeader("Set-Cookie", "ra_desktop=; Path=/; Max-Age=0"),
        )
        controller.closeDesktop("desktop-token")
        assertFalse(controller.ui.value.desktopOpen)

        val stopRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", stopRequest.method)
        assertEquals("/api/desktop/stop", stopRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", stopRequest.getHeader("X-Control-CSRF"))
        assertNotNull(stopRequest.getHeader("Origin"))
        val cookie = stopRequest.getHeader("Cookie").orEmpty()
        assertTrue(cookie.contains("ra_control_session=session-value"))
        assertTrue(cookie.contains("ra_desktop=desktop-token"))
        assertFalse(store.snapshot().values.joinToString("\n").contains("desktop-token"))
    }

    @Test
    fun signOutStopsDesktopBeforeLogoutAndResetsSettings() = runTest {
        val controller = newController(backgroundScope)
        login(controller, includeDesktopCookie = true)
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setBody("""{"status":"ok","version":"1.2.3","ffmpeg":"ok"}"""))
        controller.openSettings()
        assertTrue(controller.ui.value.settingsOpen)
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setResponseCode(204))
        server.enqueue(MockResponse().setResponseCode(204))
        controller.signOut()

        val stopRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/desktop/stop", stopRequest.requestUrl?.encodedPath)
        assertTrue(stopRequest.getHeader("Cookie").orEmpty().contains("ra_desktop=desktop-token"))
        assertEquals("csrf-value", stopRequest.getHeader("X-Control-CSRF"))

        val logoutRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("DELETE", logoutRequest.method)
        assertEquals("/api/session", logoutRequest.requestUrl?.encodedPath)

        val ui = controller.ui.value
        assertEquals(AuthState.Login, ui.auth)
        assertFalse(ui.settingsOpen)
        assertFalse(ui.desktopOpen)
        assertNull(ui.health)
        assertFalse(store.snapshot().containsKey("server_url"))
        assertFalse(store.snapshot().values.joinToString("\n").contains("desktop-token"))
    }

    @Test
    fun setRepeatModeSendsOnlySupportedPreferences() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        server.takeRequest(1, TimeUnit.SECONDS)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        server.enqueue(MockResponse().setBody(AppJson.encodeToString(StatePayload.serializer(), state(repeat = "track"))))
        assertTrue(controller.setRepeatMode("track"))
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("PUT", request.method)
        assertEquals("/api/repeat", request.requestUrl?.encodedPath)
        assertEquals("""{"mode":"track"}""", request.body.readUtf8())
        assertEquals("track", controller.ui.value.repeatMode)

        val after = server.requestCount
        assertTrue(controller.setRepeatMode("track"))
        assertFalse(controller.setRepeatMode("invalid"))
        assertEquals(after, server.requestCount)

        controller.ingestState(
            state(repeat = "track").copy(
                capabilities = state().capabilities!!.copy(repeat = false),
            ),
        )
        assertFalse(controller.setRepeatMode("none"))
        assertEquals(after, server.requestCount)
        assertTrue(controller.ui.value.banner?.text?.contains("Repeat is not available") == true)
    }
}

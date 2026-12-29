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
import okhttp3.OkHttpClient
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
class UpdateControllerTest {
    private lateinit var githubServer: MockWebServer
    private lateinit var controlServer: MockWebServer
    private lateinit var plainStore: InMemoryKeyValueStore
    private lateinit var secureStore: InMemoryKeyValueStore
    private lateinit var scope: CoroutineScope
    private var nowMs = 1_700_000_000_000L
    private val githubClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    @Before
    fun setUp() {
        githubServer = MockWebServer()
        githubServer.start()
        controlServer = MockWebServer()
        controlServer.start()
        plainStore = InMemoryKeyValueStore()
        secureStore = InMemoryKeyValueStore()
    }

    @After
    fun tearDown() {
        runCatching { scope.cancel() }
        githubServer.shutdown()
        controlServer.shutdown()
    }

    private fun childScope(parent: CoroutineScope): CoroutineScope {
        val scheduler = (parent.coroutineContext[ContinuationInterceptor] as? TestDispatcher)?.scheduler
        return CoroutineScope(
            parent.coroutineContext + SupervisorJob(parent.coroutineContext[Job]) +
                UnconfinedTestDispatcher(scheduler),
        )
    }

    private fun newController(
        parent: CoroutineScope,
        version: String = "1.2.3",
        autoSync: Boolean = false,
    ): ControlController {
        val controllerScope = childScope(parent)
        scope = controllerScope
        val updateChecker = UpdateChecker(
            store = plainStore,
            currentVersion = version,
            apiUrl = githubServer.url("/repos/StDensity/audio-share/releases/latest").toString(),
            now = { nowMs },
            client = githubClient,
        )
        return ControlController(
            store = secureStore,
            plainStore = plainStore,
            scope = controllerScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { nowMs / 1_000_000L },
            autoSync = autoSync,
            normalizeUrl = ::allowLoopbackHttpUrl,
            updateChecker = updateChecker,
        )
    }

    private fun enqueueRelease(tag: String = "v1.2.4") {
        githubServer.enqueue(
            MockResponse().setBody(
                """
                {
                  "tag_name":"$tag",
                  "draft":false,
                  "prerelease":false,
                  "assets":[
                    {"name":"Audio-Share-$tag.apk","browser_download_url":"https://github.com/StDensity/audio-share/releases/download/$tag/Audio-Share-$tag.apk"}
                  ]
                }
                """.trimIndent(),
            ),
        )
    }

    private fun login(controller: ControlController) {
        controlServer.enqueue(
            MockResponse()
                .setResponseCode(303)
                .addHeader("Location", "/")
                .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict"),
        )
        controller.login(controlServer.url("/").toString(), "secret-token")
        assertEquals(AuthState.Main, controller.ui.value.auth)
        assertNotNull(controlServer.takeRequest(1, TimeUnit.SECONDS))
    }

    @Test
    fun checksGitHubIndependentlyOfServerSessionAndOfflineServer() = runTest {
        val controller = newController(backgroundScope)
        assertEquals(AuthState.Login, controller.ui.value.auth)
        assertEquals(0, controlServer.requestCount)

        enqueueRelease("v1.2.4")
        controller.checkForUpdates()
        val update = controller.ui.value.update
        assertEquals("update_available", update.state)
        assertEquals("v1.2.4", update.latestVersion)
        assertEquals(
            "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk",
            update.apkUrl,
        )
        assertTrue(controller.ui.value.updateAvailable)
        assertFalse(update.busy)
        assertEquals(0, controlServer.requestCount)
        val request = githubServer.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/repos/StDensity/audio-share/releases/latest", request.requestUrl?.encodedPath)
        assertNull(request.getHeader("Authorization"))
        assertNull(request.getHeader("Cookie"))
    }

    @Test
    fun startupAutomaticCheckRunsAndRespectsPersistedOptOut() = runTest {
        enqueueRelease("v1.2.4")
        val automatic = newController(backgroundScope, version = "1.2.3", autoSync = true)
        assertEquals("update_available", automatic.ui.value.update.state)
        assertEquals(1, githubServer.requestCount)

        plainStore = InMemoryKeyValueStore()
        plainStore.putString("update_checks_opt_out", "1")
        val optedOut = newController(backgroundScope, version = "1.2.3", autoSync = true)
        assertEquals("disabled", optedOut.ui.value.update.state)
        assertFalse(optedOut.ui.value.updateAvailable)
        assertEquals(1, githubServer.requestCount)
    }

    @Test
    fun manualRefreshThrottleAndOptOutRespectsExplicitChecks() = runTest {
        val controller = newController(backgroundScope)
        enqueueRelease("v1.2.4")
        controller.checkForUpdates()
        assertEquals("update_available", controller.ui.value.update.state)
        assertEquals(1, githubServer.requestCount)

        nowMs += 10_000
        controller.checkForUpdates()
        val throttled = controller.ui.value.update
        assertEquals("update_available", throttled.state)
        assertTrue(throttled.notice?.contains("Try again in 50 seconds") == true)
        assertEquals(1, githubServer.requestCount)

        controller.setUpdateChecksEnabled(false)
        val disabled = controller.ui.value.update
        assertFalse(disabled.enabled)
        assertEquals("disabled", disabled.state)
        assertFalse(controller.ui.value.updateAvailable)
        controller.maybeAutoCheckUpdates()
        assertEquals(1, githubServer.requestCount)

        nowMs += 61_000
        enqueueRelease("v1.2.5")
        controller.checkForUpdates()
        assertEquals("update_available", controller.ui.value.update.state)
        assertEquals("v1.2.5", controller.ui.value.update.latestVersion)
        assertFalse(controller.ui.value.update.enabled)
        assertTrue(controller.ui.value.updateAvailable)
        assertEquals(2, githubServer.requestCount)

        controller.setUpdateChecksEnabled(true)
        assertTrue(controller.ui.value.update.enabled)
    }

    @Test
    fun automaticCheckUsesPersisted24HourCache() = runTest {
        val controller = newController(backgroundScope)
        enqueueRelease("v1.2.4")
        controller.maybeAutoCheckUpdates()
        assertEquals("update_available", controller.ui.value.update.state)
        assertEquals(1, githubServer.requestCount)

        controller.maybeAutoCheckUpdates()
        assertEquals(1, githubServer.requestCount)

        nowMs += UPDATE_CACHE_TTL_MS + 1
        enqueueRelease("v1.2.5")
        controller.maybeAutoCheckUpdates()
        assertEquals(2, githubServer.requestCount)
        assertEquals("v1.2.5", controller.ui.value.update.latestVersion)
    }

    @Test
    fun appUpgradeInvalidatesStaleControllerCache() = runTest {
        val first = newController(backgroundScope, version = "1.2.3")
        enqueueRelease("v1.2.4")
        first.maybeAutoCheckUpdates()
        assertEquals("update_available", first.ui.value.update.state)
        assertEquals(1, githubServer.requestCount)

        val upgraded = newController(backgroundScope, version = "1.2.4")
        assertFalse(upgraded.ui.value.updateAvailable)
        assertEquals("idle", upgraded.ui.value.update.state)
        assertNull(upgraded.ui.value.update.latestVersion)

        enqueueRelease("v1.2.4")
        upgraded.maybeAutoCheckUpdates()
        assertEquals(2, githubServer.requestCount)
        assertEquals("up_to_date", upgraded.ui.value.update.state)
        assertFalse(upgraded.ui.value.updateAvailable)
    }

    @Test
    fun comparesServerAgainstSameTrustedReleaseAndOfflineServerIndependently() = runTest {
        val controller = newController(backgroundScope, version = "1.2.4")
        login(controller)
        controlServer.enqueue(
            MockResponse().setBody("""{"status":"ok","version":"1.2.3","uptimeSeconds":10,"ffmpeg":"ok"}"""),
        )
        controller.openSettings()
        assertNotNull(controlServer.takeRequest(1, TimeUnit.SECONDS))
        assertEquals("1.2.3", controller.ui.value.update.serverVersion)

        enqueueRelease("v1.2.4")
        controller.checkForUpdates()
        val update = controller.ui.value.update
        assertEquals(1, githubServer.requestCount)
        assertEquals("up_to_date", update.state)
        assertEquals("update_available", update.serverState)
        assertEquals("v1.2.4", update.latestVersion)
        assertEquals(UPDATE_INSTALL_RELEASE_COMPOSE, update.serverInstallMethod)
        assertEquals(RELEASE_COMPOSE_COMMAND, update.serverUpdateCommand)
        assertEquals(RELEASE_COMPOSE_HINT, update.serverUpdateHint)
        assertTrue(controller.ui.value.updateAvailable)

        controlServer.enqueue(
            MockResponse().setBody("""{"status":"ok","version":"prod","uptimeSeconds":10,"ffmpeg":"ok"}"""),
        )
        controller.refreshServerHealth()
        assertNotNull(controlServer.takeRequest(1, TimeUnit.SECONDS))
        val source = controller.ui.value.update
        assertEquals("unknown", source.serverState)
        assertEquals(UPDATE_INSTALL_SOURCE_CHECKOUT, source.serverInstallMethod)
        assertEquals(SOURCE_CHECKOUT_COMMAND, source.serverUpdateCommand)
        assertEquals(SOURCE_CHECKOUT_HINT, source.serverUpdateHint)

        controlServer.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))
        controller.refreshServerHealth()
        assertNotNull(controlServer.takeRequest(1, TimeUnit.SECONDS))
        val offline = controller.ui.value.update
        assertEquals("offline", offline.serverState)
        assertEquals("up_to_date", offline.state)
        assertFalse(controller.ui.value.updateAvailable)
    }

    @Test
    fun offlineServerDoesNotBlockAppUpdateAndSetsIndicator() = runTest {
        val controller = newController(backgroundScope, version = "1.2.3")
        login(controller)
        controlServer.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"offline"}"""))
        controller.openSettings()
        assertNotNull(controlServer.takeRequest(1, TimeUnit.SECONDS))
        assertEquals("offline", controller.ui.value.update.serverState)

        enqueueRelease("v1.2.4")
        controller.checkForUpdates()
        val update = controller.ui.value.update
        assertEquals("update_available", update.state)
        assertEquals("offline", update.serverState)
        assertTrue(controller.ui.value.updateAvailable)
        assertEquals(1, githubServer.requestCount)
    }
}

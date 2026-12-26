package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import dev.remoteaudio.control.allowLoopbackHttpUrl
import dev.remoteaudio.control.util.normalizeBaseUrl
import kotlin.coroutines.ContinuationInterceptor
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
import java.util.Base64
import java.util.concurrent.TimeUnit

@OptIn(ExperimentalCoroutinesApi::class)
class PairingControllerTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var scope: CoroutineScope

    private val grant = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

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

    private fun newController(
        parent: CoroutineScope,
        backingStore: InMemoryKeyValueStore = store,
        normalize: (String) -> Result<dev.remoteaudio.control.util.NormalizedBaseUrl> = ::allowLoopbackHttpUrl,
        autoSync: Boolean = false,
    ): ControlController {
        val scheduler = (parent.coroutineContext[ContinuationInterceptor] as? TestDispatcher)?.scheduler
            ?: TestCoroutineScheduler()
        val controllerScope = CoroutineScope(
            parent.coroutineContext + SupervisorJob(parent.coroutineContext[Job]) +
                UnconfinedTestDispatcher(scheduler),
        )
        scope = controllerScope
        return ControlController(
            store = backingStore,
            scope = controllerScope,
            ioDispatcher = Dispatchers.Unconfined,
            autoSync = autoSync,
            normalizeUrl = normalize,
        )
    }

    private fun baseUrl(): String = server.url("/").toString().trimEnd('/')

    private fun qrPayload(origin: String = baseUrl(), grant: String = this.grant): String {
        val json = """{"origin":"$origin","grant":"$grant"}"""
        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray(Charsets.UTF_8))
        return PAIRING_QR_PREFIX + encoded
    }

    private fun enqueuePairSuccess() {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Set-Cookie", "ra_control_session=paired-session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=paired-csrf-value; Path=/; SameSite=Strict")
                .setBody(
                    """{"id":"paired-1","role":"paired","label":"Android device","expiresAt":"2099-01-01T00:00:00Z","capabilities":{"playback":true}}""",
                ),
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

    @Test
    fun pairingConfirmsHttpsHostBeforeNetworkAndStoresCredentialEncrypted() = runTest {
        val controller = newController(backgroundScope)
        controller.openPairing()
        assertTrue(controller.ui.value.pairingOpen)
        controller.onPairingQrScanned(qrPayload())
        val candidate = controller.ui.value.pairingCandidate
        assertNotNull(candidate)
        assertEquals(baseUrl(), candidate!!.server.origin)
        assertEquals(grant, candidate.grant)
        // Scanning never contacts the server; the user must confirm the host.
        assertEquals(0, server.requestCount)

        enqueuePairSuccess()
        controller.confirmPairing()
        waitUntil { controller.ui.value.auth == AuthState.Main }

        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pair/exchange", request.requestUrl?.encodedPath)
        assertNull(request.requestUrl?.query)
        assertFalse(request.requestUrl.toString().contains(grant))
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(grant, body["grant"]!!.jsonPrimitive.content)
        assertEquals("Android device", body["label"]!!.jsonPrimitive.content)

        val ui = controller.ui.value
        assertEquals(AuthState.Main, ui.auth)
        assertEquals(SessionRole.Paired, ui.sessionRole)
        assertEquals(baseUrl() + "/", ui.serverUrl)
        assertFalse(ui.pairingOpen)
        assertFalse(ui.pairingBusy)
        assertNull(ui.pairingCandidate)
        assertNull(ui.pairingError)
        assertTrue(ui.desktopBlocked)
        assertFalse(ui.canStopLifecycle)

        val snapshot = store.snapshot()
        assertEquals("paired", snapshot["session_role"])
        assertTrue(snapshot["server_url"]!!.startsWith(baseUrl()))
        assertTrue(snapshot["cookies"]!!.contains("paired-session-value"))
        assertFalse(snapshot.values.joinToString("\n").contains(grant))

        // Paired credentials cannot open the desktop bridge or stop lifecycle,
        // but can still start Spotify for playback.
        assertNull(controller.desktopBridgeSeed())
        assertFalse(controller.openDesktop())
        controller.ingestState(
            StatePayload(
                available = false,
                connection = "disconnected",
                playback = "stopped",
                lifecycle = LifecycleStatus(state = "stopped"),
            ),
        )
        assertTrue(controller.ui.value.canStartLifecycle)
        assertFalse(controller.ui.value.canStopLifecycle)
    }

    @Test
    fun manualFallbackUsesTheSameConfirmationGate() = runTest {
        val controller = newController(backgroundScope)
        controller.openPairing()
        controller.onManualPairing("https://control.example", "abcd-efgh-ijkl-mnop-qrst-uvwx-yz23-4567")
        assertTrue(controller.ui.value.pairingCandidate != null)
        assertEquals("https://control.example", controller.ui.value.pairingCandidate!!.server.origin)
        assertEquals(0, server.requestCount)

        // Manual fallback can also use the test loopback server through the
        // injected normalizer; production wiring keeps strict HTTPS.
        controller.onManualPairing(baseUrl(), "abcd-efgh-ijkl-mnop-qrst-uvwx-yz23-4567")
        assertTrue(controller.ui.value.pairingCandidate != null)
        assertEquals(0, server.requestCount)
        enqueuePairSuccess()
        controller.confirmPairing()
        waitUntil { controller.ui.value.auth == AuthState.Main }
        assertEquals(SessionRole.Paired, controller.ui.value.sessionRole)
    }

    @Test
    fun invalidQrAndCleartextManualInputNeverContactServer() = runTest {
        val defaultController = newController(backgroundScope, normalize = ::normalizeBaseUrl)
        defaultController.openPairing()
        defaultController.onPairingQrScanned(qrPayload(origin = "http://control.example"))
        assertNull(defaultController.ui.value.pairingCandidate)
        assertTrue(defaultController.ui.value.pairingError!!.contains("HTTPS", ignoreCase = true))
        defaultController.onManualPairing("http://control.example", grant)
        assertNull(defaultController.ui.value.pairingCandidate)
        defaultController.onPairingQrScanned("https://control.example/pair?grant=$grant")
        assertNull(defaultController.ui.value.pairingCandidate)
        assertEquals(0, server.requestCount)

        val controller = newController(backgroundScope)
        controller.openPairing()
        controller.onManualPairing("https://control.example", "short")
        assertNull(controller.ui.value.pairingCandidate)
        assertNotNull(controller.ui.value.pairingError)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun exchangeFailureClearsCredentialAndKeepsLoginForRetry() = runTest {
        val controller = newController(backgroundScope)
        controller.openPairing()
        controller.onManualPairing(baseUrl(), grant)
        server.enqueue(
            MockResponse()
                .setResponseCode(410)
                .addHeader("Set-Cookie", "ra_control_session=should-not-stick; Path=/; HttpOnly")
                .setBody("""{"error":"pairing code expired"}"""),
        )
        controller.confirmPairing()
        waitUntil { !controller.ui.value.pairingBusy && controller.ui.value.pairingError != null }
        val ui = controller.ui.value
        assertEquals(AuthState.Login, ui.auth)
        assertEquals(SessionRole.Primary, ui.sessionRole)
        assertTrue(ui.pairingOpen)
        assertNull(ui.pairingCandidate)
        assertTrue(ui.pairingError!!.contains("invalid, expired, or already used"))
        val snapshot = store.snapshot()
        assertFalse(snapshot.values.joinToString("\n").contains("should-not-stick"))
        assertNull(snapshot["server_url"])
        assertFalse(snapshot.containsKey("session_role"))
    }

    @Test
    fun persistedPairedRoleSurvivesRestartButTokenLoginRestoresPrimary() = runTest {
        val first = newController(backgroundScope)
        first.openPairing()
        first.onManualPairing(baseUrl(), grant)
        enqueuePairSuccess()
        first.confirmPairing()
        waitUntil { first.ui.value.auth == AuthState.Main }
        assertEquals(SessionRole.Paired, first.ui.value.sessionRole)
        val pairRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pair/exchange", pairRequest.requestUrl?.encodedPath)

        val restarted = newController(backgroundScope)
        assertEquals(AuthState.Main, restarted.ui.value.auth)
        assertEquals(SessionRole.Paired, restarted.ui.value.sessionRole)
        assertTrue(restarted.ui.value.desktopBlocked)
        assertNull(restarted.desktopBridgeSeed())
        assertFalse(restarted.openDesktop())

        // Existing token login still works and yields the primary role.
        server.enqueue(
            MockResponse()
                .setResponseCode(303)
                .addHeader("Location", "/")
                .addHeader("Set-Cookie", "ra_control_session=primary-session; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=primary-csrf; Path=/; SameSite=Strict"),
        )
        restarted.login(baseUrl(), "secret-token")
        waitUntil { restarted.ui.value.auth == AuthState.Main && restarted.ui.value.sessionRole == SessionRole.Primary }
        assertEquals("primary", store.getString("session_role"))
        val loginRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/session", loginRequest.requestUrl?.encodedPath)
        assertEquals("Android", loginRequest.getHeader("X-Control-Device"))
        assertFalse(restarted.ui.value.desktopBlocked)
    }
}

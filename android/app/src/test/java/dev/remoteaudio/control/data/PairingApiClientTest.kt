package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

class PairingApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var jar: PersistentCookieJar
    private lateinit var client: ApiClient

    private val grant = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        jar = PersistentCookieJar(store)
        client = ApiClient(
            baseUrl = server.url("/").toString(),
            cookieJar = jar,
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun enqueuePairSuccess() {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Set-Cookie", "ra_control_session=paired-session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=paired-csrf-value; Path=/; SameSite=Strict")
                .setBody("""{"id":"paired-1","role":"paired","label":"Android device","expiresAt":"2027-01-01T00:00:00Z"}"""),
        )
    }

    @Test
    fun exchangePostsGrantInJsonBodyNeverInUrlAndStoresCookies() {
        enqueuePairSuccess()
        val response = client.exchangePairing(grant, "Pixel test")
        assertEquals("paired-1", response.id)
        assertEquals("paired", response.role)
        assertEquals("Android device", response.label)

        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", request.method)
        assertEquals("/api/pair/exchange", request.requestUrl?.encodedPath)
        assertNull(request.requestUrl?.query)
        assertFalse(request.path!!.contains(grant))
        assertFalse(request.requestUrl.toString().contains(grant))
        assertTrue(request.getHeader("Origin")!!.startsWith("http://localhost:"))
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(grant, body["grant"]!!.jsonPrimitive.content)
        assertEquals("Pixel test", body["label"]!!.jsonPrimitive.content)
        assertNull(request.getHeader("X-Control-CSRF"))
        assertTrue(jar.hasSessionCookie())
        assertEquals("paired-csrf-value", jar.csrfToken())
        val persisted = store.snapshot().values.joinToString("\n")
        assertTrue(persisted.contains("paired-session-value"))
        assertFalse(persisted.contains(grant))
    }

    @Test
    fun exchangeFailureClearsCookiesAndMapsExpiredOrUsedCodes() {
        server.enqueue(
            MockResponse()
                .setResponseCode(410)
                .addHeader("Set-Cookie", "ra_control_session=stale; Path=/; HttpOnly")
                .setBody("""{"error":"pairing code expired"}"""),
        )
        try {
            client.exchangePairing(grant)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(410, e.status)
            assertTrue(e.message!!.contains("invalid, expired, or already used"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)
        assertFalse(jar.hasSessionCookie())
        assertFalse(jar.hasCookie(PersistentCookieJar.DESKTOP_COOKIE))
        val persisted = store.snapshot().values.joinToString("\n")
        assertFalse(persisted.contains("stale"))
        assertFalse(persisted.contains(grant))

        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .addHeader("Retry-After", "2")
                .setBody("""{"error":"pairing attempt rate limit exceeded"}"""),
        )
        try {
            client.exchangePairing(grant)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(429, e.status)
            assertEquals(2L, e.retryAfterSeconds)
            assertTrue(e.message!!.contains("Too many pairing attempts"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)
        assertFalse(jar.hasSessionCookie())
    }

    @Test
    fun exchangeRejectsSuccessWithoutCookiesOrPairedRole() {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"id":"x","role":"paired"}"""))
        try {
            client.exchangePairing(grant)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(502, e.status)
            assertTrue(e.message!!.contains("did not issue a session"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)
        assertFalse(jar.hasSessionCookie())

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Set-Cookie", "ra_control_session=primary-session; Path=/; HttpOnly")
                .addHeader("Set-Cookie", "ra_control_csrf=csrf; Path=/; SameSite=Strict")
                .setBody("""{"id":"x","role":"primary"}"""),
        )
        try {
            client.exchangePairing(grant)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(502, e.status)
            assertTrue(e.message!!.contains("paired credential"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)
        assertFalse(jar.hasSessionCookie())
    }
}

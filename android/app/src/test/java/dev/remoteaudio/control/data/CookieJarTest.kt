package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CookieJarTest {
    private fun cookie(
        url: String = "https://example.test/",
        name: String,
        value: String,
        expiresAt: Long = Long.MAX_VALUE,
        secure: Boolean = true,
        httpOnly: Boolean = false,
    ): Cookie {
        val builder = Cookie.Builder()
            .name(name)
            .value(value)
            .domain("example.test")
            .path("/")
        if (expiresAt != Long.MAX_VALUE) builder.expiresAt(expiresAt)
        if (secure) builder.secure()
        if (httpOnly) builder.httpOnly()
        return builder.build()
    }

    @Test
    fun persistsCookiesAcrossJarInstancesAndExposesCsrf() {
        val store = InMemoryKeyValueStore()
        val jar = PersistentCookieJar(store) { 1_000L }
        val url = "https://example.test/".toHttpUrl()
        jar.saveFromResponse(
            url,
            listOf(
                cookie(name = "ra_control_session", value = "session-value", httpOnly = true),
                cookie(name = "ra_control_csrf", value = "csrf-value"),
            ),
        )
        assertTrue(jar.hasSessionCookie())
        assertEquals("csrf-value", jar.csrfToken())
        assertEquals(
            "ra_control_session=session-value; ra_control_csrf=csrf-value",
            jar.cookieHeader(url),
        )
        assertTrue(store.snapshot().containsKey("cookies"))

        val restored = PersistentCookieJar(store) { 1_000L }
        assertTrue(restored.hasSessionCookie())
        assertEquals("csrf-value", restored.csrfToken())
        assertEquals(2, restored.loadForRequest(url).size)
    }

    @Test
    fun expiredCookiesAreDroppedAndDeletionRemovesThem() {
        val store = InMemoryKeyValueStore()
        var now = 1_000L
        val jar = PersistentCookieJar(store) { now }
        val url = "https://example.test/".toHttpUrl()
        jar.saveFromResponse(url, listOf(cookie(name = "ra_control_session", value = "s", expiresAt = 2_000L)))
        assertTrue(jar.hasSessionCookie())
        now = 2_500L
        assertFalse(jar.hasSessionCookie())
        assertNull(jar.cookieHeader(url))
        assertTrue(jar.loadForRequest(url).isEmpty())

        val fresh = PersistentCookieJar(store) { 3_000L }
        fresh.saveFromResponse(url, listOf(cookie(name = "ra_control_session", value = "s2", expiresAt = Long.MAX_VALUE)))
        assertTrue(fresh.hasSessionCookie())
        fresh.saveFromResponse(url, listOf(cookie(name = "ra_control_session", value = "", expiresAt = 1L)))
        assertFalse(fresh.hasSessionCookie())
    }

    @Test
    fun clearRemovesPersistedAndInMemoryCookies() {
        val store = InMemoryKeyValueStore()
        val jar = PersistentCookieJar(store) { 1_000L }
        val url = "https://example.test/".toHttpUrl()
        jar.saveFromResponse(url, listOf(cookie(name = "ra_control_session", value = "s")))
        jar.clear()
        assertFalse(jar.hasSessionCookie())
        assertNull(store.getString("cookies"))
        assertTrue(PersistentCookieJar(store) { 1_000L }.loadForRequest(url).isEmpty())
    }

    @Test
    fun importsAndRemovesTemporaryDesktopAuthorizationCookie() {
        val store = InMemoryKeyValueStore()
        val jar = PersistentCookieJar(store) { 1_000L }
        val url = "https://example.test/".toHttpUrl()
        jar.saveFromResponse(
            url,
            listOf(
                cookie(name = "ra_control_session", value = "session-value", httpOnly = true),
                cookie(name = "ra_control_csrf", value = "csrf-value"),
            ),
        )
        jar.importHostCookie(url, "ra_desktop", "desktop-token", httpOnly = true)
        assertTrue(jar.hasCookie("ra_desktop"))
        assertEquals("desktop-token", jar.cookieValue("ra_desktop"))
        assertTrue(jar.cookieHeader(url)!!.contains("ra_desktop=desktop-token"))

        val restored = PersistentCookieJar(store) { 1_000L }
        assertTrue(restored.hasCookie("ra_desktop"))
        assertEquals("desktop-token", restored.cookieValue("ra_desktop"))
        assertTrue(store.snapshot().values.joinToString("\n").contains("desktop-token"))

        // The server's deletion cookie wins during normal response processing.
        restored.saveFromResponse(url, listOf(cookie(name = "ra_desktop", value = "", expiresAt = 1L)))
        assertFalse(restored.hasCookie("ra_desktop"))
        assertNull(restored.cookieValue("ra_desktop"))

        restored.importHostCookie(url, "ra_desktop", "second-token", httpOnly = true)
        assertTrue(restored.hasCookie("ra_desktop"))
        restored.removeCookie("ra_desktop")
        assertFalse(restored.hasCookie("ra_desktop"))
        assertTrue(restored.hasSessionCookie())
        assertEquals("csrf-value", restored.csrfToken())
    }
}

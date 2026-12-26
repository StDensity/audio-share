package dev.remoteaudio.control.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UrlPolicyTest {
    @Test
    fun acceptsHttpsOriginsOnly() {
        val ok = normalizeBaseUrl("https://control.example.ts.net:8444").getOrThrow()
        assertEquals("https://control.example.ts.net:8444/", ok.baseUrl)
        assertEquals("https://control.example.ts.net:8444", ok.origin)
        assertTrue(ok.https)

        val defaultPort = normalizeBaseUrl("https://example.test/").getOrThrow()
        assertEquals("https://example.test/", defaultPort.baseUrl)
        assertEquals("https://example.test", defaultPort.origin)
    }

    @Test
    fun rejectsCleartextCredentialsPathsAndQueries() {
        assertTrue(normalizeBaseUrl("http://example.test").isFailure)
        assertTrue(normalizeBaseUrl("http://127.0.0.1:8090").isFailure)
        assertTrue(normalizeBaseUrl("https://user:pass@example.test").isFailure)
        assertTrue(normalizeBaseUrl("https://example.test/control").isFailure)
        assertTrue(normalizeBaseUrl("https://example.test/?a=1").isFailure)
        assertTrue(normalizeBaseUrl("https://example.test/#x").isFailure)
        assertTrue(normalizeBaseUrl("not a url").isFailure)
        assertTrue(normalizeBaseUrl("").isFailure)
    }

    @Test
    fun resolvesPathsAgainstOrigin() {
        assertEquals("https://example.test/api/state", resolveUrl("https://example.test/", "/api/state"))
        assertEquals(
            "https://example.test:8444/stream?lease=abc&generation=2",
            resolveUrl("https://example.test:8444/", "/stream?lease=abc&generation=2"),
        )
        assertEquals("https://example.test:8444", originOf("https://example.test:8444/"))
        assertEquals("https://example.test", originOf("https://example.test/"))
    }

    @Test
    fun streamUrlUsesLeasePathAndCacheBuster() {
        val fromPath = streamUrl(
            baseUrl = "https://example.test/",
            leaseId = "lease-1",
            generation = 7,
            streamPath = "/stream?lease=lease-1&generation=7",
            nowMs = 1234,
        )
        assertEquals("https://example.test/stream?lease=lease-1&generation=7&ts=1234", fromPath)

        val fallback = streamUrl(
            baseUrl = "https://example.test/",
            leaseId = "a+b/c",
            generation = 2,
            streamPath = "",
            nowMs = 9,
        )
        assertEquals("https://example.test/stream?lease=a%2Bb%2Fc&generation=2&ts=9", fallback)
        assertFalse(fromPath.contains("token"))
    }
}

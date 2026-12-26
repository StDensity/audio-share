package dev.remoteaudio.control.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DesktopWebPolicyTest {
    private val service = normalizeBaseUrl("https://audio.example.ts.net:8444").getOrThrow()
    private val defaultPort = normalizeBaseUrl("https://audio.example.test/").getOrThrow()

    @Test
    fun allowsOnlyTheExactConfiguredHttpsOrigin() {
        assertTrue(
            DesktopWebPolicy.isAllowedSameHttpsOrigin(
                "https://audio.example.ts.net:8444/desktop#viewer",
                service,
            ),
        )
        assertTrue(
            DesktopWebPolicy.isAllowedSameHttpsOrigin(
                "https://audio.example.ts.net:8444/desktop/vnc/core/rfb.js",
                service,
            ),
        )
        assertTrue(
            DesktopWebPolicy.isAllowedSameHttpsOrigin(
                "https://audio.example.test:443/desktop",
                defaultPort,
            ),
        )

        val rejected = listOf(
            "http://audio.example.ts.net:8444/desktop",
            "https://audio.example.ts.net/desktop",
            "https://audio.example.ts.net:9443/desktop",
            "https://audio.example.ts.net:8444.evil.test/desktop",
            "https://sub.audio.example.ts.net:8444/desktop",
            "https://audio.example.ts.net.evil.test:8444/desktop",
            "https://user:pass@audio.example.ts.net:8444/desktop",
            "https://audio.example.ts.net./:8444/desktop",
            "file:///data/data/dev.remoteaudio.control/desktop",
            "content://dev.remoteaudio.control/file/desktop",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:blank",
            "/desktop",
            "",
        )
        for (url in rejected) {
            assertFalse("expected rejection for $url", DesktopWebPolicy.isAllowedSameHttpsOrigin(url, service))
        }
    }

    @Test
    fun navigationStaysInsideDesktopOrCloses() {
        assertEquals(
            DesktopNavigationAction.ALLOW,
            DesktopWebPolicy.classifyNavigation("https://audio.example.ts.net:8444/desktop", service),
        )
        assertEquals(
            DesktopNavigationAction.ALLOW,
            DesktopWebPolicy.classifyNavigation("https://audio.example.ts.net:8444/desktop#viewer", service),
        )
        assertEquals(
            DesktopNavigationAction.CLOSE,
            DesktopWebPolicy.classifyNavigation("https://audio.example.ts.net:8444/", service),
        )
        assertEquals(
            DesktopNavigationAction.CLOSE,
            DesktopWebPolicy.classifyNavigation("https://audio.example.ts.net:8444/login?error=token", service),
        )
        assertEquals(
            DesktopNavigationAction.BLOCK,
            DesktopWebPolicy.classifyNavigation("https://audio.example.ts.net:8444/desktop/", service),
        )
        assertEquals(
            DesktopNavigationAction.BLOCK,
            DesktopWebPolicy.classifyNavigation("https://audio.example.ts.net:8444/api/state", service),
        )
        assertEquals(
            DesktopNavigationAction.BLOCK,
            DesktopWebPolicy.classifyNavigation("https://example.com/desktop", service),
        )
        assertEquals(
            DesktopNavigationAction.BLOCK,
            DesktopWebPolicy.classifyNavigation("http://audio.example.ts.net:8444/desktop", service),
        )
        assertEquals(
            DesktopNavigationAction.BLOCK,
            DesktopWebPolicy.classifyNavigation("javascript:window.close()", service),
        )
    }

    @Test
    fun subresourcesUseTheSameExactOriginAllowlist() {
        assertTrue(
            DesktopWebPolicy.allowSubresource(
                "https://audio.example.ts.net:8444/static/desktop.js",
                service,
            ),
        )
        assertTrue(
            DesktopWebPolicy.allowSubresource(
                "https://audio.example.ts.net:8444/api/desktop/start",
                service,
            ),
        )
        assertTrue(
            DesktopWebPolicy.allowSubresource(
                "https://audio.example.ts.net:8444/desktop/vnc/websockify",
                service,
            ),
        )
        assertFalse(
            DesktopWebPolicy.allowSubresource(
                "https://cdn.example.com/desktop.js",
                service,
            ),
        )
        assertFalse(
            DesktopWebPolicy.allowSubresource(
                "http://audio.example.ts.net:8444/static/desktop.js",
                service,
            ),
        )
    }

    @Test
    fun buildsViewerAndCookieUrlsWithoutTokens() {
        assertEquals("https://audio.example.ts.net:8444/desktop#viewer", DesktopWebPolicy.desktopUrl(service))
        assertEquals("https://audio.example.ts.net:8444/", DesktopWebPolicy.originCookieUrl(service))
        assertFalse(DesktopWebPolicy.desktopUrl(service).contains("token"))
        assertFalse(DesktopWebPolicy.desktopUrl(service).contains("password"))
    }

    @Test
    fun cookieBuildingRejectsInjectionAndParsesExactNames() {
        val set = DesktopWebPolicy.cookieSetValue(
            ControlCookieNames.SESSION,
            "c2.123.c2Vzc2lvbg.signature",
            httpOnly = true,
        )
        assertEquals(
            "ra_control_session=c2.123.c2Vzc2lvbg.signature; Path=/; Secure; SameSite=Strict; HttpOnly",
            set,
        )
        val csrf = DesktopWebPolicy.cookieSetValue(
            ControlCookieNames.CSRF,
            "csrf-value_123",
            httpOnly = false,
        )
        assertEquals(
            "ra_control_csrf=csrf-value_123; Path=/; Secure; SameSite=Strict",
            csrf,
        )
        val expired = DesktopWebPolicy.expiredCookieValue(ControlCookieNames.DESKTOP, httpOnly = true)
        assertTrue(expired.startsWith("ra_desktop=;"))
        assertTrue(expired.contains("Max-Age=0"))
        assertTrue(expired.contains("HttpOnly"))

        assertTrue(DesktopWebPolicy.isSafeCookieValue("abc.DEF_123-xyz"))
        assertFalse(DesktopWebPolicy.isSafeCookieValue(""))
        assertFalse(DesktopWebPolicy.isSafeCookieValue("bad value"))
        assertFalse(DesktopWebPolicy.isSafeCookieValue("bad;value"))
        assertFalse(DesktopWebPolicy.isSafeCookieValue("bad\r\nvalue"))
        assertFalse(DesktopWebPolicy.isSafeCookieValue("bad\"value"))

        assertEquals(
            "desk-token",
            DesktopWebPolicy.parseCookieHeader(
                "ra_control_session=session-value; ra_control_csrf=csrf-value; ra_desktop=desk-token",
                ControlCookieNames.DESKTOP,
            ),
        )
        assertNull(
            DesktopWebPolicy.parseCookieHeader(
                "x_ra_desktop=wrong; ra_desktop_extra=wrong",
                ControlCookieNames.DESKTOP,
            ),
        )
        assertNull(DesktopWebPolicy.parseCookieHeader(null, ControlCookieNames.DESKTOP))
        assertNull(DesktopWebPolicy.parseCookieHeader("ra_desktop=bad value", ControlCookieNames.DESKTOP))
    }

    @Test
    fun bridgeSeedToStringRedactsSecrets() {
        val seed = DesktopBridgeSeed(
            base = service,
            desktopUrl = DesktopWebPolicy.desktopUrl(service),
            sessionCookie = "super-secret-session",
            csrfCookie = "super-secret-csrf",
        )
        val text = seed.toString()
        assertFalse(text.contains("super-secret"))
        assertTrue(text.contains("audio.example.ts.net"))
    }
}

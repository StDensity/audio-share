package dev.remoteaudio.control.util

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Cookie names used by the control service. */
object ControlCookieNames {
    const val SESSION = "ra_control_session"
    const val CSRF = "ra_control_csrf"
    const val DESKTOP = "ra_desktop"
}

/**
 * Sensitive, in-memory input for the embedded desktop WebView. It is never
 * serialized, logged or placed in a URL; [toString] intentionally redacts the
 * cookie values.
 */
class DesktopBridgeSeed(
    val base: NormalizedBaseUrl,
    val desktopUrl: String,
    val sessionCookie: String,
    val csrfCookie: String,
) {
    override fun toString(): String = "DesktopBridgeSeed(origin=${base.origin}, desktopUrl=$desktopUrl)"
}

enum class DesktopNavigationAction { ALLOW, CLOSE, BLOCK }

/**
 * Pure allowlist policy for the embedded Spotify Desktop/noVNC viewer.
 *
 * The WebView may only load the exact configured HTTPS origin. A top-level
 * navigation to `/desktop` stays in the WebView; the page's own `/` (back to
 * player) and `/login` destinations close the temporary viewer; every other
 * destination - including HTTP, other hosts/ports, custom schemes, file/content
 * URLs and URLs with user-info - is blocked.
 */
object DesktopWebPolicy {
    private val COOKIE_NAME = Regex("^[A-Za-z0-9_]+$")
    private const val MAX_COOKIE_VALUE_LENGTH = 4096

    private fun parseAllowed(rawUrl: String, base: NormalizedBaseUrl): HttpUrl? {
        if (!base.https) return null
        val parsed = rawUrl.toHttpUrlOrNull() ?: return null
        if (parsed.scheme != "https") return null
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
        if (!parsed.host.equals(base.host, ignoreCase = true)) return null
        if (parsed.port != base.port) return null
        return parsed
    }

    fun isAllowedSameHttpsOrigin(rawUrl: String, base: NormalizedBaseUrl): Boolean =
        parseAllowed(rawUrl, base) != null

    /** Policy for web-page initiated top-level navigations. */
    fun classifyNavigation(rawUrl: String, base: NormalizedBaseUrl): DesktopNavigationAction {
        val parsed = parseAllowed(rawUrl, base) ?: return DesktopNavigationAction.BLOCK
        return when (parsed.encodedPath) {
            "/desktop" -> DesktopNavigationAction.ALLOW
            "/", "/login" -> DesktopNavigationAction.CLOSE
            else -> DesktopNavigationAction.BLOCK
        }
    }

    /**
     * Subresources (scripts, styles, module imports, XHR/fetch) must be on the
     * exact configured HTTPS origin. WebSocket connections are not routed
     * through shouldInterceptRequest; the server still enforces the session,
     * desktop cookie and same-origin Origin header for websockify.
     */
    fun allowSubresource(rawUrl: String, base: NormalizedBaseUrl): Boolean =
        parseAllowed(rawUrl, base) != null

    fun desktopUrl(base: NormalizedBaseUrl): String = "${base.origin}/desktop#viewer"

    fun originCookieUrl(base: NormalizedBaseUrl): String = "${base.origin}/"

    fun isSafeCookieValue(value: String): Boolean {
        if (value.isEmpty() || value.length > MAX_COOKIE_VALUE_LENGTH) return false
        return value.all { char ->
            val code = char.code
            code in 0x21..0x7e && char != ';' && char != ',' && char != '"' && char != '\\'
        }
    }

    /** Builds a Set-Cookie value for WebView's CookieManager (never for JS). */
    fun cookieSetValue(name: String, value: String, httpOnly: Boolean): String {
        require(COOKIE_NAME.matches(name)) { "invalid cookie name" }
        require(isSafeCookieValue(value)) { "invalid cookie value" }
        return buildString {
            append(name).append('=').append(value)
            append("; Path=/; Secure; SameSite=Strict")
            if (httpOnly) append("; HttpOnly")
        }
    }

    /** Builds an already-expired cookie so WebView deletes it. */
    fun expiredCookieValue(name: String, httpOnly: Boolean): String {
        require(COOKIE_NAME.matches(name)) { "invalid cookie name" }
        return buildString {
            append(name).append("=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Strict")
            if (httpOnly) append("; HttpOnly")
        }
    }

    /** Reads a named value from a Cookie header string, or null if absent/unsafe. */
    fun parseCookieHeader(header: String?, name: String): String? {
        if (header.isNullOrBlank() || name.isBlank()) return null
        for (part in header.split(';')) {
            val trimmed = part.trim()
            val separator = trimmed.indexOf('=')
            if (separator <= 0) continue
            if (trimmed.substring(0, separator) != name) continue
            val value = trimmed.substring(separator + 1)
            return value.takeIf(::isSafeCookieValue)
        }
        return null
    }
}

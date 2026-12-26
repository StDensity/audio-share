package dev.remoteaudio.control.data

import kotlinx.serialization.Serializable
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Serializable
data class PersistedCookie(
    val name: String,
    val value: String,
    val domain: String,
    val path: String,
    val expiresAt: Long,
    val secure: Boolean,
    val httpOnly: Boolean,
)

/**
 * Cookie jar persisted through the encrypted KeyValueStore. The server's
 * session cookie is HttpOnly and the CSRF token is exposed through a second
 * cookie; both are stored only in the encrypted store and never logged.
 */
class PersistentCookieJar(
    private val store: KeyValueStore,
    private val clock: () -> Long = System::currentTimeMillis,
) : CookieJar {
    private val lock = Any()
    private val cookies = mutableListOf<PersistedCookie>()

    init {
        load()
    }

    private fun load() {
        val raw = store.getString(KEY_COOKIES) ?: return
        try {
            val parsed = AppJson.decodeFromString<List<PersistedCookie>>(raw)
            synchronized(lock) {
                cookies.clear()
                cookies.addAll(parsed)
            }
        } catch (_: Exception) {
            store.remove(KEY_COOKIES)
        }
    }

    private fun persistLocked() {
        try {
            store.putString(KEY_COOKIES, AppJson.encodeToString(cookies.toList()))
        } catch (_: Exception) {
            // Persistence failure keeps the in-memory session usable.
        }
    }

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        synchronized(lock) {
            val now = clock()
            this.cookies.removeAll { it.expiresAt in 1 until now }
            for (cookie in cookies) {
                val persisted = PersistedCookie(
                    name = cookie.name,
                    value = cookie.value,
                    domain = cookie.domain,
                    path = cookie.path,
                    expiresAt = cookie.expiresAt,
                    secure = cookie.secure,
                    httpOnly = cookie.httpOnly,
                )
                this.cookies.removeAll {
                    it.name == persisted.name && it.domain == persisted.domain && it.path == persisted.path
                }
                if (cookie.expiresAt <= now && cookie.expiresAt > 0) {
                    // Deletion cookie: remove without storing.
                    continue
                }
                this.cookies.add(persisted)
            }
            persistLocked()
        }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        synchronized(lock) {
            val now = clock()
            val iterator = cookies.iterator()
            var changed = false
            while (iterator.hasNext()) {
                val c = iterator.next()
                if (c.expiresAt in 1 until now) {
                    iterator.remove()
                    changed = true
                }
            }
            if (changed) persistLocked()
            return cookies.mapNotNull { it.toCookie() }.filter { it.matches(url) }
        }
    }

    fun cookieHeader(url: HttpUrl): String? {
        val matching = loadForRequest(url)
        if (matching.isEmpty()) return null
        return matching.joinToString("; ") { "${it.name}=${it.value}" }
    }

    fun csrfToken(): String {
        synchronized(lock) {
            val now = clock()
            return cookies.firstOrNull {
                it.name == CSRF_COOKIE && (it.expiresAt == Long.MAX_VALUE || it.expiresAt <= 0 || it.expiresAt > now)
            }?.value.orEmpty()
        }
    }

    /** Returns a non-expired cookie value without ever logging the value. */
    fun cookieValue(name: String): String? {
        synchronized(lock) {
            val now = clock()
            val match = cookies.firstOrNull {
                it.name == name && it.value.isNotEmpty() &&
                    (it.expiresAt == Long.MAX_VALUE || it.expiresAt <= 0 || it.expiresAt > now)
            } ?: return null
            return match.value
        }
    }

    fun hasCookie(name: String): Boolean = cookieValue(name) != null

    /**
     * Imports a short-lived host-only authorization cookie (for example the
     * temporary desktop cookie issued by `/api/desktop/start` to the embedded
     * WebView) into this encrypted jar so native cleanup can call
     * `/api/desktop/stop` with the same ownership proof.
     */
    fun importHostCookie(url: HttpUrl, name: String, value: String, httpOnly: Boolean) {
        if (name.isBlank() || value.isBlank()) return
        val parsed = try {
            val builder = Cookie.Builder()
                .name(name)
                .value(value)
                .domain(url.host)
                .path("/")
            // Production always uses HTTPS; keep the secure attribute there.
            if (url.isHttps) builder.secure()
            if (httpOnly) builder.httpOnly()
            builder.build()
        } catch (_: Exception) {
            return
        }
        synchronized(lock) {
            cookies.removeAll {
                it.name == name && it.domain == parsed.domain && it.path == parsed.path
            }
            cookies.add(
                PersistedCookie(
                    name = parsed.name,
                    value = parsed.value,
                    domain = parsed.domain,
                    path = parsed.path,
                    expiresAt = Long.MAX_VALUE,
                    secure = parsed.secure,
                    httpOnly = parsed.httpOnly,
                ),
            )
            persistLocked()
        }
    }

    fun removeCookie(name: String) {
        synchronized(lock) {
            val removed = cookies.removeAll { it.name == name }
            if (removed) persistLocked()
        }
    }

    fun hasSessionCookie(): Boolean = cookieValue(SESSION_COOKIE) != null

    fun clear() {
        synchronized(lock) {
            cookies.clear()
            store.remove(KEY_COOKIES)
        }
    }

    private fun PersistedCookie.toCookie(): Cookie? {
        val host = domain.removePrefix(".")
        if (host.isEmpty()) return null
        return try {
            val builder = Cookie.Builder()
                .name(name)
                .value(value)
                .domain(host)
                .path(path.ifEmpty { "/" })
            if (secure) builder.secure()
            if (httpOnly) builder.httpOnly()
            if (expiresAt in 1 until Long.MAX_VALUE) builder.expiresAt(expiresAt)
            builder.build()
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        const val KEY_COOKIES = "cookies"
        const val SESSION_COOKIE = "ra_control_session"
        const val CSRF_COOKIE = "ra_control_csrf"
        const val DESKTOP_COOKIE = "ra_desktop"
    }
}

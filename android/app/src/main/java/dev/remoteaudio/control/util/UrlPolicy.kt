package dev.remoteaudio.control.util

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URI

/** Result of validating a user-entered server address. */
data class NormalizedBaseUrl(
    val baseUrl: String,
    val origin: String,
    val host: String,
    val port: Int,
    val https: Boolean,
)

/**
 * The native client only talks to an HTTPS origin. Cleartext HTTP is rejected
 * before the OkHttp client is ever constructed, matching the manifest's
 * usesCleartextTraffic=false and network security config.
 */
fun normalizeBaseUrl(raw: String): Result<NormalizedBaseUrl> {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return Result.failure(IllegalArgumentException("Enter the server URL."))
    val parsed: HttpUrl = trimmed.toHttpUrlOrNull()
        ?: return Result.failure(IllegalArgumentException("Enter a valid https:// server URL."))
    if (parsed.scheme != "https") {
        return Result.failure(IllegalArgumentException("HTTPS is required. Use https://\u2026"))
    }
    if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) {
        return Result.failure(IllegalArgumentException("Do not include credentials in the server URL."))
    }
    if (parsed.query != null || parsed.fragment != null) {
        return Result.failure(IllegalArgumentException("Use the server origin without a query or fragment."))
    }
    if (parsed.encodedPath != "/" && parsed.encodedPath.isNotEmpty()) {
        return Result.failure(IllegalArgumentException("Use the server origin without a path."))
    }
    val normalized = parsed.newBuilder()
        .encodedPath("/")
        .query(null)
        .fragment(null)
        .build()
    val origin = buildString {
        append(normalized.scheme)
        append("://")
        append(normalized.host)
        if (normalized.port != 443) {
            append(':')
            append(normalized.port)
        }
    }
    return Result.success(
        NormalizedBaseUrl(
            baseUrl = normalized.toString(),
            origin = origin,
            host = normalized.host,
            port = normalized.port,
            https = true,
        ),
    )
}

/** Build an absolute URL for a relative API path, keeping the base path root. */
fun resolveUrl(baseUrl: String, path: String): String {
    val base = baseUrl.toHttpUrlOrNull() ?: error("invalid base URL")
    val resolved = base.resolve(path) ?: error("invalid path: $path")
    return resolved.toString()
}

/** Same-origin header value for the configured server. */
fun originOf(baseUrl: String): String {
    val uri = URI(baseUrl)
    val scheme = uri.scheme ?: "https"
    val host = uri.host ?: error("invalid base URL")
    val port = uri.port
    return if (port == -1 || (scheme == "https" && port == 443) || (scheme == "http" && port == 80)) {
        "$scheme://$host"
    } else {
        "$scheme://$host:$port"
    }
}

fun streamUrl(
    baseUrl: String,
    leaseId: String,
    generation: Long,
    streamPath: String,
    nowMs: Long,
): String {
    val path = streamPath.takeIf { it.isNotBlank() }
        ?: "/stream?lease=${encodeQuery(leaseId)}&generation=$generation"
    val separator = if (path.contains('?')) '&' else '?'
    return resolveUrl(baseUrl, "$path${separator}ts=$nowMs")
}

private fun encodeQuery(value: String): String =
    java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

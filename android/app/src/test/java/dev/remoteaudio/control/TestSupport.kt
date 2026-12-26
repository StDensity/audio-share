package dev.remoteaudio.control

import dev.remoteaudio.control.data.KeyValueStore
import dev.remoteaudio.control.util.NormalizedBaseUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class InMemoryKeyValueStore : KeyValueStore {
    private val values = linkedMapOf<String, String>()

    override fun getString(key: String): String? = values[key]

    override fun putString(key: String, value: String) {
        values[key] = value
    }

    override fun remove(key: String) {
        values.remove(key)
    }

    fun snapshot(): Map<String, String> = values.toMap()
}

/** Test-only validator that permits MockWebServer's loopback HTTP origin. */
fun allowLoopbackHttpUrl(raw: String): Result<NormalizedBaseUrl> {
    val trimmed = raw.trim()
    val parsed = trimmed.toHttpUrlOrNull()
        ?: return Result.failure(IllegalArgumentException("invalid URL"))
    if (parsed.scheme != "http" && parsed.scheme != "https") {
        return Result.failure(IllegalArgumentException("unsupported scheme"))
    }
    val normalized = parsed.newBuilder().encodedPath("/").query(null).fragment(null).build()
    val origin = buildString {
        append(normalized.scheme).append("://").append(normalized.host)
        if (normalized.port != 80 && normalized.port != 443) append(':').append(normalized.port)
    }
    return Result.success(
        NormalizedBaseUrl(
            baseUrl = normalized.toString(),
            origin = origin,
            host = normalized.host,
            port = normalized.port,
            https = normalized.scheme == "https",
        ),
    )
}

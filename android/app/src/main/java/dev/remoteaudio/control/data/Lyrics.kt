package dev.remoteaudio.control.data

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

const val LYRICS_MAX_LINES = 500
const val LYRICS_MAX_TEXT_CHARS = 300
const val LYRICS_MAX_TIME_MS = 86_400_000L

private val UNAVAILABLE_LYRICS_REASONS = setOf("no_lyrics", "instrumental", "unsupported", "unavailable")
private val strictLyricsJson = Json {
    ignoreUnknownKeys = false
    isLenient = false
}

private fun JsonObject.requiredBoolean(key: String): Boolean {
    val primitive = this[key] as? JsonPrimitive
        ?: throw SerializationException("lyrics $key must be a boolean")
    if (primitive.isString) throw SerializationException("lyrics $key must be a boolean")
    return when (primitive.content) {
        "true" -> true
        "false" -> false
        else -> throw SerializationException("lyrics $key must be a boolean")
    }
}

private fun JsonObject.requiredString(key: String): String {
    val primitive = this[key] as? JsonPrimitive
        ?: throw SerializationException("lyrics $key must be a string")
    if (!primitive.isString) throw SerializationException("lyrics $key must be a string")
    return primitive.content
}

private fun JsonObject.requiredInteger(key: String): Long {
    val primitive = this[key] as? JsonPrimitive
        ?: throw SerializationException("lyrics $key must be an integer")
    if (primitive.isString) throw SerializationException("lyrics $key must be an integer")
    return primitive.content.toLongOrNull()
        ?: throw SerializationException("lyrics $key must be an integer")
}

/**
 * Strictly parse and bound the control service's normalized lyrics payload.
 * Wrong-track, missing, oversized or out-of-order responses are rejected.
 */
fun parseLyricsResponse(raw: String, expectedUri: String): LyricsResponse {
    val root = try {
        strictLyricsJson.parseToJsonElement(raw)
    } catch (e: Exception) {
        throw SerializationException("invalid lyrics response", e)
    }
    val body = root as? JsonObject ?: throw SerializationException("lyrics response must be an object")
    val allowedKeys = setOf("uri", "available", "synced", "lines", "reason")
    if (!allowedKeys.containsAll(body.keys)) {
        throw SerializationException("lyrics response contains an unexpected field")
    }
    val uri = body.requiredString("uri")
    if (uri != expectedUri) throw SerializationException("lyrics uri did not match the requested track")
    val available = body.requiredBoolean("available")
    val synced = body.requiredBoolean("synced")
    val rawLines = body["lines"] as? JsonArray
        ?: throw SerializationException("lyrics lines must be an array")

    if (!available) {
        if (synced || rawLines.isNotEmpty()) {
            throw SerializationException("unavailable lyrics response was inconsistent")
        }
        val reason = if (body.containsKey("reason")) {
            val value = body.requiredString("reason")
            if (value in UNAVAILABLE_LYRICS_REASONS) value else "unavailable"
        } else {
            "unavailable"
        }
        return LyricsResponse(
            uri = uri,
            available = false,
            synced = false,
            lines = emptyList(),
            reason = reason,
        )
    }

    if (rawLines.isEmpty() || rawLines.size > LYRICS_MAX_LINES) {
        throw SerializationException("lyrics line count is out of bounds")
    }
    val lines = ArrayList<LyricsLine>(rawLines.size)
    var lastTime = -1L
    var hasText = false
    for (entry in rawLines) {
        val line = entry as? JsonObject ?: throw SerializationException("lyrics line must be an object")
        if (line.keys != setOf("startTimeMs", "text")) {
            throw SerializationException("lyrics line shape is invalid")
        }
        val startTimeMs = line.requiredInteger("startTimeMs")
        if (startTimeMs < 0 || startTimeMs > LYRICS_MAX_TIME_MS) {
            throw SerializationException("lyrics timestamp is out of range")
        }
        val rawText = line.requiredString("text")
        if (rawText.codePointCount(0, rawText.length) > LYRICS_MAX_TEXT_CHARS) {
            throw SerializationException("lyrics line is too long")
        }
        val text = rawText.trim()
        if (synced) {
            if (startTimeMs < lastTime) {
                throw SerializationException("synced lyrics timestamps are not ordered")
            }
            lastTime = startTimeMs
            if (text.isEmpty()) continue
        }
        if (text.isNotEmpty()) hasText = true
        lines.add(LyricsLine(startTimeMs = if (synced) startTimeMs else 0L, text = text))
    }
    if (!hasText || lines.isEmpty() || lines.size > LYRICS_MAX_LINES) {
        throw SerializationException("lyrics response contains no usable lines")
    }
    return LyricsResponse(uri = uri, available = true, synced = synced, lines = lines, reason = null)
}

/** Last synced line at or before the existing playback position. */
fun activeLyricIndex(lines: List<LyricsLine>, positionMs: Long): Int {
    if (lines.isEmpty() || positionMs < 0) return -1
    var low = 0
    var high = lines.lastIndex
    var active = -1
    while (low <= high) {
        val mid = (low + high) ushr 1
        if (lines[mid].startTimeMs <= positionMs) {
            active = mid
            low = mid + 1
        } else {
            high = mid - 1
        }
    }
    return active
}

fun lyricsUnavailableMessage(reason: String): String = when (reason) {
    "no_track" -> "Nothing is playing right now."
    "no_uri" -> "This track has no Spotify track ID."
    "no_lyrics" -> "No lyrics available from Spotify for this track."
    "instrumental" -> "Instrumental track \u2014 no lyrics."
    "unsupported" -> "Lyrics aren't available from Spotify for this track."
    else -> "Lyrics aren't available for this track."
}

fun lyricsFailedMessage(reason: String): String = when (reason) {
    "rate_limited" -> "Lyrics are temporarily unavailable. Try again shortly."
    "timeout" -> "Lyrics took too long to load."
    else -> "Lyrics couldn't be loaded."
}

fun lyricsStateMessage(state: LyricsState): String = if (state.status == LyricsStatus.Failed) {
    lyricsFailedMessage(state.reason)
} else {
    lyricsUnavailableMessage(state.reason)
}

fun lyricsUnavailableTitle(reason: String): String = when (reason) {
    "instrumental" -> "Instrumental track"
    "no_track" -> "Nothing playing"
    else -> "Lyrics unavailable"
}

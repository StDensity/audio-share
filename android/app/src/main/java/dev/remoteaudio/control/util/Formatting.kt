package dev.remoteaudio.control.util

import java.time.Instant
import kotlin.math.max
import kotlin.math.min

fun formatTime(ms: Long?): String {
    var value = ms ?: 0L
    if (value < 0) value = 0L
    val total = value / 1000
    val hours = total / 3600
    val minutes = (total % 3600) / 60
    val seconds = total % 60
    return if (hours > 0) {
        "$hours:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}"
    } else {
        "$minutes:${seconds.toString().padStart(2, '0')}"
    }
}

fun parseServerTimeMs(value: String?): Long {
    if (value.isNullOrBlank()) return 0L
    return try {
        Instant.parse(value).toEpochMilli()
    } catch (_: Exception) {
        0L
    }
}

fun clamp(value: Long, minValue: Long, maxValue: Long): Long = min(maxValue, max(minValue, value))
fun clamp(value: Double, minValue: Double, maxValue: Double): Double = min(maxValue, max(minValue, value))

/** Server position adjusted for transport age, bounded like the browser client. */
fun adjustedPositionMs(positionMs: Long, serverTimeMs: Long, nowEpochMs: Long, playing: Boolean): Long {
    var position = max(0L, positionMs)
    if (playing && serverTimeMs > 0) {
        val age = clamp(nowEpochMs - serverTimeMs, 0L, 5000L)
        position += age
    }
    return max(0L, position)
}

/** Interpolated position from an anchor captured at a monotonic elapsed timestamp. */
fun interpolatedPositionMs(
    anchorPositionMs: Long,
    anchorElapsedMs: Long,
    nowElapsedMs: Long,
    playing: Boolean,
    durationMs: Long,
): Long {
    var position = max(0L, anchorPositionMs)
    if (playing) {
        position += max(0L, nowElapsedMs - anchorElapsedMs)
    }
    if (durationMs > 0) position = min(durationMs, position)
    return max(0L, position)
}

fun repeatModeLabel(mode: String): String = when (mode) {
    "track" -> "Repeat one"
    "context" -> "Repeat all"
    else -> "Repeat off"
}

fun nextRepeatMode(mode: String): String = when (mode) {
    "none" -> "context"
    "context" -> "track"
    else -> "none"
}

fun formatServerDuration(ms: Long?): String {
    val value = ms ?: 0L
    return if (value > 0) "${(value + 999) / 1000}s" else ""
}

fun mediaDurationHint(durationMs: Long?): Long = (durationMs ?: 0L).coerceAtLeast(0L)

fun formatSampleRateHz(rateHz: Int?): String? {
    if (rateHz == null || rateHz <= 0) return null
    val khz = if (rateHz % 1000 == 0) {
        (rateHz / 1000).toString()
    } else {
        String.format(java.util.Locale.US, "%.1f", rateHz / 1000.0)
    }
    return "$khz kHz"
}

fun formatChannels(channels: Int?): String? = when {
    channels == null || channels <= 0 -> null
    channels == 1 -> "Mono"
    channels == 2 -> "Stereo"
    else -> "$channels channels"
}

fun formatUptimeSeconds(seconds: Double?): String? {
    if (seconds == null || !seconds.isFinite() || seconds < 0) return null
    val total = seconds.toLong()
    val days = total / 86400
    val hours = (total % 86400) / 3600
    val minutes = (total % 3600) / 60
    return when {
        days > 0 -> "${days}d ${hours}h"
        hours > 0 -> "${hours}h ${minutes}m"
        else -> "${minutes}m"
    }
}

fun formatMonthlyListeners(value: Long?): String? {
    val count = value ?: 0L
    if (count <= 0L) return null
    val formatted = String.format(java.util.Locale.US, "%,d", count)
    return "$formatted monthly listener${if (count == 1L) "" else "s"}"
}

fun albumTypeLabel(value: String?): String? = when (value?.trim()?.uppercase()) {
    "ALBUM" -> "Album"
    "EP" -> "EP"
    "SINGLE" -> "Single"
    "COMPILATION" -> "Compilation"
    "AUDIOBOOK" -> "Audiobook"
    else -> null
}

fun albumReleaseMeta(
    albumType: String?,
    releaseDate: String?,
    year: Int?,
    total: Int?,
): String {
    val parts = mutableListOf<String>()
    albumTypeLabel(albumType)?.let(parts::add)
    val date = releaseDate?.trim().orEmpty()
    if (date.isNotEmpty()) parts.add(date)
    else if ((year ?: 0) > 0) parts.add(year.toString())
    val count = total ?: 0
    if (count > 0) parts.add("$count track${if (count == 1) "" else "s"}")
    return parts.joinToString(" \u00b7 ")
}

fun detailUnavailableMessage(kind: String, reason: String?): String {
    val label = if (kind == "album") "Album" else "Artist"
    val lower = if (kind == "album") "album" else "artist"
    return when (reason) {
        "not_found" -> "This $lower is not available on Spotify."
        "unsupported" -> "$label details are unavailable on this Spotify client."
        else -> "$label details are unavailable."
    }
}

fun detailUnavailableCanRetry(reason: String?): Boolean =
    reason != "not_found" && reason != "unsupported"

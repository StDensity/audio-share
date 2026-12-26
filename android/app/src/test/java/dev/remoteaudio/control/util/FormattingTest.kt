package dev.remoteaudio.control

import dev.remoteaudio.control.util.adjustedPositionMs
import dev.remoteaudio.control.util.albumReleaseMeta
import dev.remoteaudio.control.util.albumTypeLabel
import dev.remoteaudio.control.util.detailUnavailableCanRetry
import dev.remoteaudio.control.util.detailUnavailableMessage
import dev.remoteaudio.control.util.formatChannels
import dev.remoteaudio.control.util.formatMonthlyListeners
import dev.remoteaudio.control.util.formatSampleRateHz
import dev.remoteaudio.control.util.formatTime
import dev.remoteaudio.control.util.formatUptimeSeconds
import dev.remoteaudio.control.util.interpolatedPositionMs
import dev.remoteaudio.control.util.nextRepeatMode
import dev.remoteaudio.control.util.parseServerTimeMs
import dev.remoteaudio.control.util.repeatModeLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FormattingTest {
    @Test
    fun formatsTimesLikeTheWebClient() {
        assertEquals("0:00", formatTime(null))
        assertEquals("0:00", formatTime(-100))
        assertEquals("0:05", formatTime(5_900))
        assertEquals("1:01", formatTime(61_000))
        assertEquals("1:00:00", formatTime(3_600_000))
        assertEquals("12:34:56", formatTime(45_296_000))
    }

    @Test
    fun serverTimeParsingIsSafe() {
        assertEquals(0L, parseServerTimeMs(null))
        assertEquals(0L, parseServerTimeMs("not-a-time"))
        assertEquals(1_700_000_000_000L, parseServerTimeMs("2023-11-14T22:13:20Z"))
    }

    @Test
    fun positionInterpolationClampsAndFreezes() {
        assertEquals(10_000L, adjustedPositionMs(10_000, 1_000, 1_000, false))
        assertEquals(12_000L, adjustedPositionMs(10_000, 1_000, 3_000, true))
        // Transport age is bounded to five seconds.
        assertEquals(15_000L, adjustedPositionMs(10_000, 1_000, 100_000, true))
        assertEquals(15_000L, interpolatedPositionMs(10_000, 100, 5_100, true, 0))
        assertEquals(10_000L, interpolatedPositionMs(10_000, 100, 5_100, false, 0))
        assertEquals(8_000L, interpolatedPositionMs(10_000, 100, 5_100, true, 8_000))
        assertEquals(0L, interpolatedPositionMs(-50, 100, 101, false, 0))
        assertEquals(1L, interpolatedPositionMs(-50, 100, 101, true, 0))
    }

    @Test
    fun repeatStateMachineMatchesWeb() {
        assertEquals("context", nextRepeatMode("none"))
        assertEquals("track", nextRepeatMode("context"))
        assertEquals("none", nextRepeatMode("track"))
        assertEquals("Repeat off", repeatModeLabel("none"))
        assertEquals("Repeat all", repeatModeLabel("context"))
        assertEquals("Repeat one", repeatModeLabel("track"))
    }

    @Test
    fun formatsStreamQualityAndUptime() {
        assertEquals("48 kHz", formatSampleRateHz(48000))
        assertEquals("44.1 kHz", formatSampleRateHz(44100))
        assertNull(formatSampleRateHz(null))
        assertNull(formatSampleRateHz(0))
        assertEquals("Mono", formatChannels(1))
        assertEquals("Stereo", formatChannels(2))
        assertEquals("6 channels", formatChannels(6))
        assertNull(formatChannels(null))
        assertNull(formatChannels(0))
        assertEquals("2m", formatUptimeSeconds(125.0))
        assertEquals("2h 5m", formatUptimeSeconds(7500.0))
        assertEquals("1d 2h", formatUptimeSeconds(93600.0))
        assertNull(formatUptimeSeconds(null))
        assertNull(formatUptimeSeconds(Double.NaN))
    }

    @Test
    fun formatsDetailReleaseInfoAndUnavailableStates() {
        assertEquals("1 monthly listener", formatMonthlyListeners(1))
        assertEquals("1,234,567 monthly listeners", formatMonthlyListeners(1_234_567))
        assertNull(formatMonthlyListeners(0))
        assertNull(formatMonthlyListeners(null))
        assertEquals("Album", albumTypeLabel("album"))
        assertEquals("EP", albumTypeLabel("EP"))
        assertEquals("Single", albumTypeLabel("SINGLE"))
        assertNull(albumTypeLabel("MIXTAPE"))
        assertEquals(
            "EP \u00b7 2024-05-10 \u00b7 3 tracks",
            albumReleaseMeta("EP", "2024-05-10", 2024, 3),
        )
        assertEquals("Album \u00b7 2020 \u00b7 1 track", albumReleaseMeta("ALBUM", null, 2020, 1))
        assertEquals("This artist is not available on Spotify.", detailUnavailableMessage("artist", "not_found"))
        assertTrue(detailUnavailableMessage("album", "unsupported").contains("unavailable"))
        assertTrue(detailUnavailableCanRetry("unavailable"))
        assertTrue(!detailUnavailableCanRetry("not_found"))
        assertTrue(!detailUnavailableCanRetry("unsupported"))
    }

    @Test
    fun nextRepeatModeCyclesEveryValue() {
        val seen = mutableSetOf<String>()
        var mode = "none"
        repeat(3) {
            seen += mode
            mode = nextRepeatMode(mode)
        }
        assertEquals(setOf("none", "context", "track"), seen)
        assertTrue(mode == "none")
    }
}

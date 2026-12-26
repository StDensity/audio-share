package dev.remoteaudio.control.data

import kotlinx.serialization.SerializationException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LyricsTest {
    private val uri = "spotify:track:abc123"

    @Test
    fun parsesBoundedSyncedUnsyncedAndUnavailableResponses() {
        val synced = parseLyricsResponse(
            """
            {
              "uri": "$uri", "available": true, "synced": true,
              "lines": [
                {"startTimeMs": 0, "text": "Synthetic line one"},
                {"startTimeMs": 4200, "text": " Synthetic line two "}
              ]
            }
            """.trimIndent(),
            uri,
        )
        assertTrue(synced.available)
        assertTrue(synced.synced)
        assertEquals(
            listOf(
                LyricsLine(0L, "Synthetic line one"),
                LyricsLine(4200L, "Synthetic line two"),
            ),
            synced.lines,
        )
        assertNull(synced.reason)

        val plain = parseLyricsResponse(
            """
            {
              "uri": "$uri", "available": true, "synced": false,
              "lines": [
                {"startTimeMs": 55, "text": "Synthetic verse one"},
                {"startTimeMs": 0, "text": ""},
                {"startTimeMs": 0, "text": "Synthetic verse two"}
              ]
            }
            """.trimIndent(),
            uri,
        )
        assertTrue(plain.available)
        assertFalse(plain.synced)
        assertEquals(
            listOf(
                LyricsLine(0L, "Synthetic verse one"),
                LyricsLine(0L, ""),
                LyricsLine(0L, "Synthetic verse two"),
            ),
            plain.lines,
        )

        val unavailable = parseLyricsResponse(
            """{"uri":"$uri","available":false,"synced":false,"lines":[],"reason":"no_lyrics"}""",
            uri,
        )
        assertFalse(unavailable.available)
        assertFalse(unavailable.synced)
        assertTrue(unavailable.lines.isEmpty())
        assertEquals("no_lyrics", unavailable.reason)

        val unknownReason = parseLyricsResponse(
            """{"uri":"$uri","available":false,"synced":false,"lines":[],"reason":"secret provider detail"}""",
            uri,
        )
        assertEquals("unavailable", unknownReason.reason)
    }

    @Test
    fun rejectsMalformedWrongTrackOversizedAndUnorderedResponses() {
        val invalid = listOf(
            "not-json",
            "[]",
            """{"uri":"spotify:track:other","available":false,"synced":false,"lines":[]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[]}""",
            """{"uri":"$uri","available":true,"synced":false,"lines":[]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"x"}],"extra":1}""",
            """{"uri":"$uri","available":"true","synced":true,"lines":[{"startTimeMs":0,"text":"x"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"x","extra":1}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":"0","text":"x"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":-1,"text":"x"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":86400001,"text":"x"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":500,"text":"a"},{"startTimeMs":400,"text":"b"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"${"x".repeat(301)}"}]}""",
            """{"uri":"$uri","available":true,"synced":false,"lines":[{"startTimeMs":0,"text":""}]}""",
            """{"uri":"$uri","available":false,"synced":true,"lines":[]}""",
            """{"uri":"$uri","available":false,"synced":false,"lines":[{"startTimeMs":0,"text":"x"}]}""",
            """{"uri":"$uri","available":false,"synced":false,"lines":[],"reason":123}""",
            """{"uri":"$uri","available":true,"synced":false,"lines":[${(0 until LYRICS_MAX_LINES + 1).joinToString(",") { """{"startTimeMs":0,"text":"x"}""" }}]}""",
        )
        for (body in invalid) {
            try {
                parseLyricsResponse(body, uri)
                throw AssertionError("accepted invalid lyrics response: $body")
            } catch (_: SerializationException) {
                // Expected: invalid payloads are rejected rather than rendered.
            }
        }
    }

    @Test
    fun findsActiveLineFromPlaybackPosition() {
        val lines = listOf(
            LyricsLine(0L, "zero"),
            LyricsLine(4_000L, "four"),
            LyricsLine(8_000L, "eight"),
            LyricsLine(12_000L, "twelve"),
        )
        assertEquals(-1, activeLyricIndex(lines, -1L))
        assertEquals(0, activeLyricIndex(lines, 0L))
        assertEquals(0, activeLyricIndex(lines, 3_999L))
        assertEquals(1, activeLyricIndex(lines, 4_000L))
        assertEquals(2, activeLyricIndex(lines, 11_999L))
        assertEquals(3, activeLyricIndex(lines, 99_000L))
        assertEquals(-1, activeLyricIndex(listOf(LyricsLine(500L, "later")), 100L))
        assertEquals(-1, activeLyricIndex(emptyList(), 100L))
    }

    @Test
    fun unavailableAndFailureMessagesAreHonest() {
        assertTrue(lyricsUnavailableMessage("no_lyrics").contains("No lyrics"))
        assertTrue(lyricsUnavailableMessage("instrumental").contains("Instrumental"))
        assertTrue(lyricsUnavailableMessage("no_track").contains("Nothing is playing"))
        assertTrue(lyricsUnavailableMessage("something-else").contains("aren't available"))
        assertTrue(lyricsFailedMessage("rate_limited").contains("temporarily unavailable"))
        assertTrue(lyricsFailedMessage("timeout").contains("too long"))
        assertEquals("Lyrics couldn't be loaded.", lyricsFailedMessage("failed"))
        assertEquals(
            "Instrumental track",
            lyricsUnavailableTitle("instrumental"),
        )
    }
}

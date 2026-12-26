package dev.remoteaudio.control.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SseParserTest {
    @Test
    fun parsesNamedStateEvent() {
        val parser = SseParser()
        assertNull(parser.feedLine("retry: 3000"))
        assertNull(parser.feedLine(""))
        assertNull(parser.feedLine(": keepalive"))
        assertNull(parser.feedLine(""))
        assertNull(parser.feedLine("id: 42"))
        assertNull(parser.feedLine("event: state"))
        assertNull(parser.feedLine("data: {\"playing\":true}"))
        val event = parser.feedLine("")
        assertEquals(SseEvent("42", "state", "{\"playing\":true}"), event)
    }

    @Test
    fun joinsMultiLineDataAndDefaultsToMessage() {
        val parser = SseParser()
        parser.feedLine("data: first")
        parser.feedLine("data: second")
        val event = parser.feedLine("")
        assertEquals("message", event?.name)
        assertEquals("first\nsecond", event?.data)
    }

    @Test
    fun handlesCrLfAndFieldWithoutColon() {
        val parser = SseParser()
        assertNull(parser.feedLine("event: listener\r"))
        assertNull(parser.feedLine("data\r"))
        val event = parser.feedLine("\r")
        assertEquals("listener", event?.name)
        assertEquals("", event?.data)
    }

    @Test
    fun namedEventWithEmptyDataStillCompletes() {
        val parser = SseParser()
        parser.feedLine("event: position")
        val event = parser.feedLine("")
        assertEquals("position", event?.name)
        assertEquals("", event?.data)
    }
}

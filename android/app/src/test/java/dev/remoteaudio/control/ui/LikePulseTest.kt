package dev.remoteaudio.control.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LikePulseTest {
    @Test
    fun pulseTokenEmitsOnlyAfterConfirmedLikeAndNeverRepeats() {
        var state = LikePulseState(trackUri = "spotify:track:a").armedFor("spotify:track:a")
        assertTrue(state.armed)
        assertEquals(0, state.token)

        state = state.observe(
            confirmedLiked = false,
            ready = false,
            loading = true,
            busy = false,
            failed = false,
        )
        assertTrue(state.armed)
        assertEquals(0, state.token)

        state = state.observe(
            confirmedLiked = true,
            ready = true,
            loading = false,
            busy = false,
            failed = false,
        )
        assertFalse(state.armed)
        assertEquals(1, state.token)

        // The armed flag clearing must not cancel or re-emit the token pulse.
        val after = state.observe(
            confirmedLiked = true,
            ready = true,
            loading = false,
            busy = false,
            failed = false,
        )
        assertEquals(1, after.token)
        assertFalse(after.armed)
    }

    @Test
    fun confirmedNotLikedOrFailedDisarmsWithoutPulse() {
        val notLiked = LikePulseState(trackUri = "a").armedFor("a").observe(
            confirmedLiked = false,
            ready = true,
            loading = false,
            busy = false,
            failed = false,
        )
        assertFalse(notLiked.armed)
        assertEquals(0, notLiked.token)

        val failed = LikePulseState(trackUri = "a").armedFor("a").observe(
            confirmedLiked = false,
            ready = false,
            loading = false,
            busy = false,
            failed = true,
        )
        assertFalse(failed.armed)
        assertEquals(0, failed.token)

        // Still loading/in-flight keeps the request armed.
        val pending = LikePulseState(trackUri = "a").armedFor("a").observe(
            confirmedLiked = false,
            ready = false,
            loading = false,
            busy = true,
            failed = false,
        )
        assertTrue(pending.armed)
        assertEquals(0, pending.token)
    }

    @Test
    fun trackChangeClearsArmedStateAndToken() {
        val pulsed = LikePulseState(trackUri = "a")
            .armedFor("a")
            .observe(true, true, false, false, false)
        assertEquals(1, pulsed.token)

        val switched = pulsed.forTrack("b")
        assertEquals("b", switched.trackUri)
        assertFalse(switched.armed)
        assertEquals(0, switched.token)

        val armedB = switched.armedFor("b")
        assertTrue(armedB.armed)
        assertEquals(0, armedB.token)

        val otherTrack = armedB.armedFor("c")
        assertEquals("c", otherTrack.trackUri)
        assertTrue(otherTrack.armed)
        assertEquals(0, otherTrack.token)
    }

    @Test
    fun repeatedLikesIncrementTokenAndBlankUriCannotArm() {
        var state = LikePulseState(trackUri = "a")
        assertFalse(state.armedFor(null).armed)
        assertFalse(state.armedFor("  ").armed)

        state = state.armedFor("a").observe(true, true, false, false, false)
        assertEquals(1, state.token)
        state = state.armedFor("a").observe(true, true, false, false, false)
        assertFalse(state.armed)
        assertEquals(2, state.token)
    }
}

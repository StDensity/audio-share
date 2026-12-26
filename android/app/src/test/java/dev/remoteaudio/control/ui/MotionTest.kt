package dev.remoteaudio.control.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MotionTest {
    @Test
    fun reducedMotionIsOnlyZeroDurationScale() {
        assertTrue(isReducedMotion(0f))
        assertFalse(isReducedMotion(0.01f))
        assertFalse(isReducedMotion(0.5f))
        assertFalse(isReducedMotion(1f))
    }

    @Test
    fun ambientArtworkAnimationRespectsReducedMotion() {
        assertFalse(shouldAnimateAmbientArtwork(reducedMotion = true))
        assertTrue(shouldAnimateAmbientArtwork(reducedMotion = false))
    }
}

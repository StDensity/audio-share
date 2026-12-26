package dev.remoteaudio.control.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GesturesTest {
    @Test
    fun horizontalSwipeRequiresThresholdAndDominance() {
        assertEquals(SwipeDirection.Left, classifyHorizontalSwipe(-120f, 20f, 100f))
        assertEquals(SwipeDirection.Right, classifyHorizontalSwipe(120f, -20f, 100f))
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(-80f, 0f, 100f))
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(80f, 0f, 100f))
        // Diagonal or mostly-vertical drags must not skip tracks or block scroll.
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(-120f, 100f, 100f))
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(120f, -100f, 100f))
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(0f, -120f, 100f))
    }

    @Test
    fun verticalSwipeRequiresThresholdAndDominance() {
        assertEquals(SwipeDirection.Up, classifyVerticalSwipe(20f, -120f, 100f))
        assertEquals(SwipeDirection.Down, classifyVerticalSwipe(-20f, 120f, 100f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(0f, -80f, 100f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(0f, 80f, 100f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(100f, -120f, 100f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(-100f, 120f, 100f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(120f, 0f, 100f))
    }

    @Test
    fun tinyTapsAndZeroDeltasAreNotSwipes() {
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(0f, 0f, 0f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(0f, 0f, 0f))
        assertEquals(SwipeDirection.None, classifyHorizontalSwipe(3f, 2f, 12f))
        assertEquals(SwipeDirection.None, classifyVerticalSwipe(3f, 2f, 12f))
    }

    @Test
    fun dragAxisUsesSameDominanceAsSwipeClassification() {
        assertEquals(GestureAxis.Horizontal, resolveDragAxis(100f, 60f, 10f))
        assertEquals(GestureAxis.Vertical, resolveDragAxis(60f, 100f, 10f))
        // 100 vs 70 is not dominant enough for the shared 1.5x rule.
        assertEquals(GestureAxis.None, resolveDragAxis(100f, 70f, 10f))
        assertEquals(GestureAxis.None, resolveDragAxis(100f, 100f, 10f))
        assertEquals(GestureAxis.None, resolveDragAxis(5f, 5f, 10f))
        assertEquals(GestureAxis.None, resolveDragAxis(0f, 0f, 10f))
    }

    @Test
    fun dismissalRequiresCleanSinglePointerTopSwipe() {
        fun dismiss(
            startedAtTop: Boolean = true,
            atTop: Boolean = true,
            enabled: Boolean = true,
            blocked: Boolean = false,
            consumed: Boolean = false,
            multiTouch: Boolean = false,
            dx: Float = 10f,
            dy: Float = 120f,
            threshold: Float = 100f,
        ) = shouldDismissOnSwipe(
            startedAtTop = startedAtTop,
            atTop = atTop,
            enabled = enabled,
            blocked = blocked,
            consumed = consumed,
            multiTouch = multiTouch,
            deltaX = dx,
            deltaY = dy,
            threshold = threshold,
        )

        assertTrue(dismiss())
        assertFalse(dismiss(startedAtTop = false))
        assertFalse(dismiss(atTop = false))
        assertFalse(dismiss(enabled = false))
        assertFalse(dismiss(blocked = true))
        assertFalse(dismiss(consumed = true))
        assertFalse(dismiss(multiTouch = true))
        assertFalse(dismiss(dy = 80f))
        assertFalse(dismiss(dy = -120f))
        assertFalse(dismiss(dx = 120f, dy = 100f))
        assertFalse(dismiss(dx = 10f, dy = 120f, threshold = 200f))
    }

    @Test
    fun expansionRejectsMultiTouchAndWrongDirection() {
        assertTrue(shouldExpandOnSwipe(false, 10f, -120f, 100f))
        assertFalse(shouldExpandOnSwipe(true, 10f, -120f, 100f))
        assertFalse(shouldExpandOnSwipe(false, 10f, 120f, 100f))
        assertFalse(shouldExpandOnSwipe(false, 120f, -100f, 100f))
        assertFalse(shouldExpandOnSwipe(false, 10f, -80f, 100f))
    }
}

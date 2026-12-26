package dev.remoteaudio.control.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import kotlin.math.abs

internal enum class SwipeDirection { Left, Right, Up, Down, None }

internal enum class GestureAxis { None, Horizontal, Vertical }

private const val SWIPE_DOMINANCE = 1.5f

internal fun classifyHorizontalSwipe(deltaX: Float, deltaY: Float, threshold: Float): SwipeDirection = when {
    deltaX <= -threshold && -deltaX > abs(deltaY) * SWIPE_DOMINANCE -> SwipeDirection.Left
    deltaX >= threshold && deltaX > abs(deltaY) * SWIPE_DOMINANCE -> SwipeDirection.Right
    else -> SwipeDirection.None
}

internal fun classifyVerticalSwipe(deltaX: Float, deltaY: Float, threshold: Float): SwipeDirection = when {
    deltaY <= -threshold && -deltaY > abs(deltaX) * SWIPE_DOMINANCE -> SwipeDirection.Up
    deltaY >= threshold && deltaY > abs(deltaX) * SWIPE_DOMINANCE -> SwipeDirection.Down
    else -> SwipeDirection.None
}

/** Resolve the initial drag axis with the same dominance rule as swipe classification. */
internal fun resolveDragAxis(totalX: Float, totalY: Float, slop: Float): GestureAxis = when {
    abs(totalX) > slop && abs(totalX) > abs(totalY) * SWIPE_DOMINANCE -> GestureAxis.Horizontal
    abs(totalY) > slop && abs(totalY) > abs(totalX) * SWIPE_DOMINANCE -> GestureAxis.Vertical
    else -> GestureAxis.None
}

/**
 * Dismiss only for an enabled, started-at-top, single-pointer, unconsumed
 * downward swipe. Consumed drags (sliders, buttons, scroll) never dismiss.
 */
internal fun shouldDismissOnSwipe(
    startedAtTop: Boolean,
    atTop: Boolean,
    enabled: Boolean,
    blocked: Boolean,
    consumed: Boolean,
    multiTouch: Boolean,
    deltaX: Float,
    deltaY: Float,
    threshold: Float,
): Boolean {
    if (!startedAtTop || !atTop || !enabled || blocked || consumed || multiTouch) return false
    return classifyVerticalSwipe(deltaX, deltaY, threshold) == SwipeDirection.Down
}

internal fun shouldExpandOnSwipe(
    multiTouch: Boolean,
    deltaX: Float,
    deltaY: Float,
    threshold: Float,
): Boolean = !multiTouch && classifyVerticalSwipe(deltaX, deltaY, threshold) == SwipeDirection.Up

/**
 * Artwork gestures: horizontal swipe for next/previous and double tap for the
 * like-only action. Vertical drags are never consumed so a compact player's
 * vertical scroll (and any enclosing scroll container) keeps working.
 */
@Composable
internal fun Modifier.artworkGestures(
    swipeLeftEnabled: Boolean,
    swipeRightEnabled: Boolean,
    onSwipeLeft: () -> Unit,
    onSwipeRight: () -> Unit,
    onDoubleTap: () -> Unit,
): Modifier {
    val leftEnabled by rememberUpdatedState(swipeLeftEnabled)
    val rightEnabled by rememberUpdatedState(swipeRightEnabled)
    val currentSwipeLeft by rememberUpdatedState(onSwipeLeft)
    val currentSwipeRight by rememberUpdatedState(onSwipeRight)
    val currentDoubleTap by rememberUpdatedState(onDoubleTap)
    return pointerInput(Unit) {
        val slop = viewConfiguration.touchSlop
        val swipeThreshold = 56.dp.toPx()
        val doubleTapSlop = 48.dp.toPx()
        val doubleTapTimeout = viewConfiguration.doubleTapTimeoutMillis
        val longPressTimeout = viewConfiguration.longPressTimeoutMillis
        var lastTapUptime = Long.MIN_VALUE
        var lastTapPosition = Offset.Unspecified
        fun clearTap() {
            lastTapUptime = Long.MIN_VALUE
            lastTapPosition = Offset.Unspecified
        }
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Main)
            val downTime = down.uptimeMillis
            val secondTapCandidate = downTime - lastTapUptime in 0..doubleTapTimeout &&
                lastTapPosition != Offset.Unspecified &&
                (down.position - lastTapPosition).getDistance() <= doubleTapSlop
            val pointerId = down.id
            var totalX = 0f
            var totalY = 0f
            var axis = GestureAxis.None
            var multiTouch = false
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Main)
                if (event.changes.any { it.id != pointerId && (it.pressed || it.previousPressed) }) {
                    multiTouch = true
                    clearTap()
                    break
                }
                val change = event.changes.firstOrNull { it.id == pointerId } ?: break
                if (!change.pressed) {
                    val duration = change.uptimeMillis - downTime
                    if (multiTouch) {
                        clearTap()
                    } else if (axis == GestureAxis.Horizontal) {
                        when (classifyHorizontalSwipe(totalX, totalY, swipeThreshold)) {
                            SwipeDirection.Left -> if (leftEnabled) currentSwipeLeft()
                            SwipeDirection.Right -> if (rightEnabled) currentSwipeRight()
                            else -> Unit
                        }
                        clearTap()
                    } else if (axis == GestureAxis.None && duration <= longPressTimeout &&
                        abs(totalX) < slop && abs(totalY) < slop
                    ) {
                        if (secondTapCandidate) {
                            clearTap()
                            currentDoubleTap()
                        } else {
                            lastTapUptime = change.uptimeMillis
                            lastTapPosition = down.position
                        }
                    } else {
                        clearTap()
                    }
                    break
                }
                val delta = change.position - change.previousPosition
                totalX += delta.x
                totalY += delta.y
                if (axis == GestureAxis.None) {
                    when (resolveDragAxis(totalX, totalY, slop)) {
                        GestureAxis.Horizontal -> {
                            axis = GestureAxis.Horizontal
                            change.consume()
                        }
                        GestureAxis.Vertical -> {
                            axis = GestureAxis.Vertical
                            // Let the vertical scroll parent take over.
                            break
                        }
                        GestureAxis.None -> Unit
                    }
                } else if (axis == GestureAxis.Horizontal) {
                    change.consume()
                }
            }
            if (multiTouch || axis == GestureAxis.Vertical) {
                clearTap()
            }
        }
    }
}

/** Observe an upward swipe without consuming, so mini-player buttons keep working. */
@Composable
internal fun Modifier.swipeUpToExpand(onExpand: () -> Unit): Modifier {
    val currentOnExpand by rememberUpdatedState(onExpand)
    return pointerInput(Unit) {
        val threshold = 56.dp.toPx()
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            val pointerId = down.id
            var totalX = 0f
            var totalY = 0f
            var multiTouch = false
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                if (event.changes.any { it.id != pointerId && (it.pressed || it.previousPressed) }) {
                    multiTouch = true
                    break
                }
                val change = event.changes.firstOrNull { it.id == pointerId } ?: break
                if (!change.pressed) {
                    if (shouldExpandOnSwipe(multiTouch, totalX, totalY, threshold)) {
                        currentOnExpand()
                    }
                    break
                }
                val delta = change.position - change.previousPosition
                totalX += delta.x
                totalY += delta.y
            }
        }
    }
}

/**
 * Swipe-down-to-dismiss observed in the Final pass so consumed drags from
 * sliders/buttons/scroll never dismiss. It also rejects multi-touch and only
 * fires when the gesture started at the top and stayed there.
 */
@Composable
internal fun Modifier.swipeDownToDismiss(
    enabled: Boolean,
    atTop: () -> Boolean,
    onDismiss: () -> Unit,
): Modifier {
    val currentEnabled by rememberUpdatedState(enabled)
    val currentAtTop by rememberUpdatedState(atTop)
    val currentOnDismiss by rememberUpdatedState(onDismiss)
    return pointerInput(Unit) {
        val threshold = 96.dp.toPx()
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Final)
            val startedAtTop = currentAtTop()
            var blocked = down.isConsumed
            var consumed = false
            var multiTouch = false
            val pointerId = down.id
            var totalX = 0f
            var totalY = 0f
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Final)
                if (event.changes.any { it.id != pointerId && (it.pressed || it.previousPressed) }) {
                    multiTouch = true
                }
                val change = event.changes.firstOrNull { it.id == pointerId }
                if (change == null) {
                    blocked = true
                    break
                }
                if (change.isConsumed) consumed = true
                if (!change.pressed) {
                    if (shouldDismissOnSwipe(
                            startedAtTop = startedAtTop,
                            atTop = currentAtTop(),
                            enabled = currentEnabled,
                            blocked = blocked,
                            consumed = consumed,
                            multiTouch = multiTouch,
                            deltaX = totalX,
                            deltaY = totalY,
                            threshold = threshold,
                        )
                    ) {
                        currentOnDismiss()
                    }
                    break
                }
                val delta = change.position - change.previousPosition
                totalX += delta.x
                totalY += delta.y
            }
        }
    }
}

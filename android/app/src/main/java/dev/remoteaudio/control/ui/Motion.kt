package dev.remoteaudio.control.ui

import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.MotionDurationScale

/**
 * Subtle directional tab switch. Compose's built-in MotionDurationScale applies
 * Android's animator duration scale (including zero / animations disabled).
 */
internal fun tabContentTransform(forward: Boolean): ContentTransform {
    val enter = fadeIn(tween(durationMillis = 180)) +
        slideInHorizontally(
            animationSpec = tween(durationMillis = 220, easing = FastOutSlowInEasing),
        ) { width -> if (forward) width / 14 else -width / 14 }
    val exit = fadeOut(tween(durationMillis = 120)) +
        slideOutHorizontally(
            animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
        ) { width -> if (forward) -width / 14 else width / 14 }
    return enter togetherWith exit
}

internal fun isReducedMotion(scaleFactor: Float): Boolean = scaleFactor == 0f

internal fun shouldAnimateAmbientArtwork(reducedMotion: Boolean): Boolean = !reducedMotion

/**
 * Read the composition's built-in MotionDurationScale (backed by Compose's
 * snapshot state and updated from the system animator setting) so infinite
 * skeleton shimmer and the heart pulse opt out when reduced motion is enabled,
 * without duplicating Android's setting observer.
 */
@Composable
internal fun rememberReducedMotion(): Boolean {
    val scope = rememberCoroutineScope()
    val scaleFactor = scope.coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
    return isReducedMotion(scaleFactor)
}

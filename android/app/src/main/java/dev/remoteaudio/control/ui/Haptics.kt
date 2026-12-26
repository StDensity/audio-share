package dev.remoteaudio.control.ui

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalView

/**
 * Small, discrete haptics for user-triggered events. Uses the platform's
 * performHapticFeedback constants, which respect the system haptic settings
 * and require no VIBRATE permission. API-30 constants (CONFIRM, GESTURE_END)
 * fall back to CLOCK_TICK on older releases (minSdk 26).
 */
internal class AppHaptics(private val view: View) {
    private fun performApi30(api30Constant: Int, fallback: Int = HapticFeedbackConstants.CLOCK_TICK) {
        val constant = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) api30Constant else fallback
        view.performHapticFeedback(constant)
    }

    fun swipeCommitted() {
        performApi30(HapticFeedbackConstants.GESTURE_END)
    }

    fun likeConfirmed() {
        performApi30(HapticFeedbackConstants.CONFIRM)
    }

    fun contextClick() {
        view.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
    }

    fun lightTap() {
        view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }

    fun expandCollapse() {
        view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }
}

@Composable
internal fun rememberAppHaptics(): AppHaptics {
    val view = LocalView.current
    return remember(view) { AppHaptics(view) }
}

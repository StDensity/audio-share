package dev.remoteaudio.control.widget

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.annotation.VisibleForTesting
import dev.remoteaudio.control.RemoteAudioApplication
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.WidgetAction
import dev.remoteaudio.control.data.widgetSnapshotOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Receives only explicit, immutable PendingIntent broadcasts from the widget.
 * The receiver is not exported. Extras are treated as stale-action guards,
 * never as commands or credentials; the controller re-validates them against
 * the authoritative current state and signs in only through its existing
 * encrypted session.
 */
class WidgetActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val appContext = context.applicationContext
        if (intent.component?.packageName != appContext.packageName) return
        if (intent.component?.className != WidgetActionReceiver::class.java.name) return
        val action = intent.action ?: return
        if (action !in WidgetAction.receiverActions) return
        val app = appContext as? RemoteAudioApplication ?: return
        val controller = app.controller

        val expectedTrackKey = intent.getStringExtra(WidgetAction.EXTRA_TRACK_KEY)
        val expectedUri = intent.getStringExtra(WidgetAction.EXTRA_URI)
        val expectedLiked = if (intent.hasExtra(WidgetAction.EXTRA_LIKED)) {
            intent.getBooleanExtra(WidgetAction.EXTRA_LIKED, false)
        } else {
            null
        }
        val expectedRepeatMode = intent.getStringExtra(WidgetAction.EXTRA_REPEAT_MODE)
        val expectedPlaying = if (intent.hasExtra(WidgetAction.EXTRA_PLAYING)) {
            intent.getBooleanExtra(WidgetAction.EXTRA_PLAYING, false)
        } else {
            null
        }
        val pendingResult = goAsync()
        CoroutineScope(Dispatchers.Main.immediate).launch {
            try {
                if (controller.ui.value.auth == AuthState.Main && controller.ui.value.state == null) {
                    // A widget tap can cold-start the process. Wait briefly for
                    // the existing session sync instead of acting on stale data.
                    withTimeoutOrNull(STATE_WAIT_MS) {
                        controller.ui.first {
                            it.auth != AuthState.Main ||
                                it.state != null
                        }
                    }
                }
                if (action == WidgetAction.LIKE &&
                    expectedUri != null &&
                    controller.ui.value.auth == AuthState.Main
                ) {
                    withTimeoutOrNull(LIKE_WAIT_MS) {
                        controller.ui.first { state ->
                            state.auth != AuthState.Main ||
                                (expectedTrackKey != null &&
                                    widgetSnapshotOf(state).trackKey != expectedTrackKey) ||
                                (state.like.uri == expectedUri && !state.like.loading)
                        }
                    }
                }
                controller.handleWidgetAction(
                    action = action,
                    expectedTrackKey = expectedTrackKey,
                    expectedUri = expectedUri,
                    expectedLiked = expectedLiked,
                    expectedRepeatMode = expectedRepeatMode,
                    expectedPlaying = expectedPlaying,
                )
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        @VisibleForTesting
        internal const val STATE_WAIT_MS = 2_500L
        @VisibleForTesting
        internal const val LIKE_WAIT_MS = 1_500L
    }
}

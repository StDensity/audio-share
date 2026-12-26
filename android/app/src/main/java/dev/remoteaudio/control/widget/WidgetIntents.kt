package dev.remoteaudio.control.widget

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import dev.remoteaudio.control.MainActivity
import dev.remoteaudio.control.data.WidgetAction
import dev.remoteaudio.control.data.WidgetSnapshot

/**
 * Builds explicit immutable PendingIntents for the widget. Action intents go
 * only to the non-exported WidgetActionReceiver and carry the minimum expected
 * state needed to reject stale clicks; no credentials or server details are
 * placed in any intent.
 */
object WidgetIntents {
    private const val REQUEST_OPEN = 4100
    private const val REQUEST_PLAY_PAUSE = 4101
    private const val REQUEST_LIKE = 4102
    private const val REQUEST_REPEAT = 4103

    fun openNowPlaying(context: Context): PendingIntent {
        val appContext = context.applicationContext
        val intent = Intent(appContext, MainActivity::class.java).apply {
            action = WidgetAction.OPEN_NOW_PLAYING
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return PendingIntent.getActivity(
            appContext,
            REQUEST_OPEN,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun action(context: Context, action: String, snapshot: WidgetSnapshot): PendingIntent {
        require(action in WidgetAction.receiverActions) { "unsupported widget action" }
        val appContext = context.applicationContext
        val intent = Intent(appContext, WidgetActionReceiver::class.java).apply {
            this.action = action
            when (action) {
                WidgetAction.PLAY_PAUSE -> {
                    putExtra(WidgetAction.EXTRA_TRACK_KEY, snapshot.trackKey)
                    putExtra(WidgetAction.EXTRA_PLAYING, snapshot.playing)
                }
                WidgetAction.LIKE -> {
                    putExtra(WidgetAction.EXTRA_TRACK_KEY, snapshot.trackKey)
                    putExtra(WidgetAction.EXTRA_URI, snapshot.trackUri)
                    putExtra(WidgetAction.EXTRA_LIKED, snapshot.liked)
                }
                WidgetAction.REPEAT -> {
                    putExtra(WidgetAction.EXTRA_REPEAT_MODE, snapshot.repeatMode)
                }
            }
        }
        val requestCode = when (action) {
            WidgetAction.PLAY_PAUSE -> REQUEST_PLAY_PAUSE
            WidgetAction.LIKE -> REQUEST_LIKE
            else -> REQUEST_REPEAT
        }
        return PendingIntent.getBroadcast(
            appContext,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}

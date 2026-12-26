package dev.remoteaudio.control.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.util.SizeF
import android.widget.RemoteViews
import androidx.annotation.RequiresApi
import dev.remoteaudio.control.R
import dev.remoteaudio.control.RemoteAudioApplication
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.WidgetAction
import dev.remoteaudio.control.data.WidgetSnapshot
import dev.remoteaudio.control.data.widgetSnapshotOf

/**
 * Responsive dark-charcoal/lime home-screen media widget. The launcher only
 * sees RemoteViews; all actions are explicit immutable PendingIntents handled
 * by the app's own non-exported receiver or MainActivity.
 */
class MediaWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        val appContext = context.applicationContext
        val app = appContext as? RemoteAudioApplication
        val snapshot = if (app != null) {
            val current = widgetSnapshotOf(app.controller.ui.value)
            WidgetSnapshotStore.save(appContext, current)
            if (app.controller.ui.value.auth == AuthState.Main) {
                app.controller.refreshState()
            }
            current
        } else {
            WidgetSnapshotStore.load(appContext) ?: WidgetSnapshot()
        }
        render(appContext, appWidgetManager, appWidgetIds, snapshot)
    }

    override fun onEnabled(context: Context) {
        refresh(context.applicationContext)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: android.os.Bundle?,
    ) {
        super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return
        val appContext = context.applicationContext
        val snapshot = (appContext as? RemoteAudioApplication)?.let {
            widgetSnapshotOf(it.controller.ui.value)
        } ?: WidgetSnapshotStore.load(appContext) ?: return
        val minWidth = newOptions?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 250) ?: 250
        val minHeight = newOptions?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 100) ?: 100
        appWidgetManager.updateAppWidget(
            appWidgetId,
            buildForLayout(appContext, snapshot, preS32Layout(minWidth, minHeight)),
        )
    }

    override fun onDisabled(context: Context) {
        WidgetArtwork.clear()
        WidgetSnapshotStore.clear(context.applicationContext)
    }

    companion object {
        fun hasWidgets(context: Context): Boolean = runCatching {
            val appContext = context.applicationContext
            val manager = AppWidgetManager.getInstance(appContext) ?: return false
            manager.getAppWidgetIds(
                ComponentName(appContext, MediaWidgetProvider::class.java),
            ).isNotEmpty()
        }.getOrDefault(false)

        fun refresh(context: Context) {
            val appContext = context.applicationContext
            val manager = AppWidgetManager.getInstance(appContext) ?: return
            val ids = manager.getAppWidgetIds(
                ComponentName(appContext, MediaWidgetProvider::class.java),
            )
            if (ids.isEmpty()) return
            val snapshot = WidgetSnapshotStore.load(appContext) ?: return
            render(appContext, manager, ids, snapshot)
        }

        private fun render(
            context: Context,
            manager: AppWidgetManager,
            ids: IntArray,
            snapshot: WidgetSnapshot,
        ) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                ids.forEach { id ->
                    val options = runCatching { manager.getAppWidgetOptions(id) }.getOrNull()
                    val minWidth = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 250) ?: 250
                    val minHeight = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 100) ?: 100
                    manager.updateAppWidget(
                        id,
                        buildForLayout(context, snapshot, preS32Layout(minWidth, minHeight)),
                    )
                }
            } else {
                val views = buildRemoteViews(context, snapshot)
                ids.forEach { id -> manager.updateAppWidget(id, views) }
            }
            if (snapshot.artworkUrl.isNotBlank() && WidgetArtwork.get(snapshot.artworkUrl) == null) {
                WidgetArtwork.request(context, snapshot.artworkUrl) {
                    refresh(context)
                }
            }
        }

        private fun preS32Layout(minWidth: Int, minHeight: Int): Int = when {
            minWidth < 230 || minHeight < 96 -> R.layout.widget_media_small
            minWidth >= 310 || minHeight >= 160 -> R.layout.widget_media_wide
            else -> R.layout.widget_media_medium
        }

        fun buildRemoteViews(context: Context, snapshot: WidgetSnapshot): RemoteViews {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val compact = buildForLayout(context, snapshot, R.layout.widget_media_small)
                val medium = buildForLayout(context, snapshot, R.layout.widget_media_medium)
                val wide = buildForLayout(context, snapshot, R.layout.widget_media_wide)
                responsiveViews(compact, medium, wide)
            } else {
                buildForLayout(context, snapshot, R.layout.widget_media_medium)
            }
        }

        @RequiresApi(Build.VERSION_CODES.S)
        private fun responsiveViews(
            compact: RemoteViews,
            medium: RemoteViews,
            wide: RemoteViews,
        ): RemoteViews = RemoteViews(
            mapOf(
                SizeF(180f, 100f) to compact,
                SizeF(180f, 200f) to compact,
                SizeF(250f, 100f) to medium,
                SizeF(250f, 200f) to medium,
                SizeF(320f, 100f) to wide,
                SizeF(320f, 200f) to wide,
            ),
        )

        private fun buildForLayout(
            context: Context,
            snapshot: WidgetSnapshot,
            layoutRes: Int,
        ): RemoteViews = RemoteViews(context.packageName, layoutRes).also {
            apply(context, it, snapshot)
        }

        private fun apply(context: Context, views: RemoteViews, snapshot: WidgetSnapshot) {
            val open = WidgetIntents.openNowPlaying(context)
            views.setTextViewText(R.id.widget_title, snapshot.title)
            views.setTextViewText(R.id.widget_artist, snapshot.artist)
            views.setTextViewText(R.id.widget_status, snapshot.statusText)
            views.setTextColor(R.id.widget_status, statusColor(context, snapshot.statusTone))

            val artwork = WidgetArtwork.get(snapshot.artworkUrl)
            if (artwork != null) {
                views.setImageViewBitmap(R.id.widget_artwork, artwork)
            } else {
                views.setImageViewResource(R.id.widget_artwork, R.drawable.ic_widget_artwork_placeholder)
            }

            views.setOnClickPendingIntent(R.id.widget_root, open)
            views.setOnClickPendingIntent(R.id.widget_artwork, open)
            views.setOnClickPendingIntent(R.id.widget_title, open)
            views.setOnClickPendingIntent(R.id.widget_artist, open)

            applyLike(context, views, snapshot, open)
            applyPlay(context, views, snapshot, open)
            applyRepeat(context, views, snapshot, open)
        }

        private fun applyLike(
            context: Context,
            views: RemoteViews,
            snapshot: WidgetSnapshot,
            open: PendingIntent,
        ) {
            val enabled = snapshot.likeAvailable && snapshot.trackUri.isNotBlank()
            views.setImageViewResource(
                R.id.widget_like,
                if (snapshot.liked) R.drawable.ic_widget_heart_filled
                else R.drawable.ic_widget_heart_outline,
            )
            val tint = when {
                !enabled -> context.getColor(R.color.widget_disabled)
                snapshot.liked -> context.getColor(R.color.widget_accent)
                else -> context.getColor(R.color.widget_text_primary)
            }
            views.setInt(R.id.widget_like, "setColorFilter", tint)
            views.setContentDescription(
                R.id.widget_like,
                likeDescription(snapshot, enabled),
            )
            views.setOnClickPendingIntent(
                R.id.widget_like,
                if (enabled) WidgetIntents.action(context, WidgetAction.LIKE, snapshot) else open,
            )
        }

        private fun applyPlay(
            context: Context,
            views: RemoteViews,
            snapshot: WidgetSnapshot,
            open: PendingIntent,
        ) {
            val enabled = snapshot.canTogglePlay
            views.setInt(
                R.id.widget_play,
                "setBackgroundResource",
                if (enabled) R.drawable.widget_play_enabled_bg else R.drawable.widget_play_disabled_bg,
            )
            views.setImageViewResource(
                R.id.widget_play,
                if (snapshot.playing) R.drawable.ic_widget_pause else R.drawable.ic_widget_play,
            )
            views.setInt(
                R.id.widget_play,
                "setColorFilter",
                if (enabled) context.getColor(R.color.widget_on_accent)
                else context.getColor(R.color.widget_disabled),
            )
            views.setContentDescription(R.id.widget_play, playDescription(snapshot, enabled))
            views.setOnClickPendingIntent(
                R.id.widget_play,
                if (enabled) WidgetIntents.action(context, WidgetAction.PLAY_PAUSE, snapshot) else open,
            )
        }

        private fun applyRepeat(
            context: Context,
            views: RemoteViews,
            snapshot: WidgetSnapshot,
            open: PendingIntent,
        ) {
            val icon = when (snapshot.repeatMode) {
                "context" -> R.drawable.ic_widget_repeat
                "track" -> R.drawable.ic_widget_repeat_one
                else -> R.drawable.ic_widget_repeat_off
            }
            views.setImageViewResource(R.id.widget_repeat, icon)
            val tint = when {
                !snapshot.repeatAvailable -> context.getColor(R.color.widget_disabled)
                snapshot.repeatMode == "none" -> context.getColor(R.color.widget_text_secondary)
                else -> context.getColor(R.color.widget_accent)
            }
            views.setInt(R.id.widget_repeat, "setColorFilter", tint)
            views.setContentDescription(R.id.widget_repeat, repeatDescription(snapshot))
            views.setOnClickPendingIntent(
                R.id.widget_repeat,
                if (snapshot.repeatAvailable) {
                    WidgetIntents.action(context, WidgetAction.REPEAT, snapshot)
                } else {
                    open
                },
            )
        }

        private fun statusColor(context: Context, tone: String): Int = when (tone) {
            "live" -> context.getColor(R.color.widget_accent)
            "paused" -> context.getColor(R.color.widget_text_primary)
            "warning" -> context.getColor(R.color.widget_warning)
            else -> context.getColor(R.color.widget_text_muted)
        }

        private fun likeDescription(snapshot: WidgetSnapshot, enabled: Boolean): String {
            if (!enabled) return "Favorite unavailable. ${snapshot.statusText}. Open Remote Audio"
            return if (snapshot.liked) "Unlike" else "Like"
        }

        private fun playDescription(snapshot: WidgetSnapshot, enabled: Boolean): String {
            if (!enabled) return "${snapshot.statusText}. Open Remote Audio"
            return when {
                snapshot.playing -> "Pause"
                snapshot.statusText.startsWith("Spotify stopped") ||
                    snapshot.statusText.startsWith("Spotify failed") -> "Start Spotify"
                else -> "Play"
            }
        }

        private fun repeatDescription(snapshot: WidgetSnapshot): String {
            if (!snapshot.repeatAvailable) return "Repeat unavailable. Open Remote Audio"
            val label = when (snapshot.repeatMode) {
                "context" -> "Repeat all"
                "track" -> "Repeat one"
                else -> "Repeat off"
            }
            return "$label. Tap to change"
        }
    }
}

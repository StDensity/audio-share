package dev.remoteaudio.control.util

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri

/**
 * Launches the installed Spotify Android app without calling any playback or
 * device-transfer API. The self-hosted PC Spotify session remains the active
 * playback target while the phone app is merely opened.
 */
object SpotifyAndroidApp {
    const val PACKAGE_NAME = "com.spotify.music"
    const val PLAY_STORE_WEB_URL =
        "https://play.google.com/store/apps/details?id=com.spotify.music"
    const val PLAY_STORE_MARKET_URI = "market://details?id=com.spotify.music"

    fun open(context: Context): Boolean {
        val intent = context.packageManager.getLaunchIntentForPackage(PACKAGE_NAME) ?: return false
        return try {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        }
    }

    fun openPlayStore(context: Context) {
        val market = Intent(Intent.ACTION_VIEW, Uri.parse(PLAY_STORE_MARKET_URI))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(market)
        } catch (_: ActivityNotFoundException) {
            val web = Intent(Intent.ACTION_VIEW, Uri.parse(PLAY_STORE_WEB_URL))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(web) }
        } catch (_: SecurityException) {
            val web = Intent(Intent.ACTION_VIEW, Uri.parse(PLAY_STORE_WEB_URL))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(web) }
        }
    }
}

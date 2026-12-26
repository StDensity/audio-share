package dev.remoteaudio.control.widget

import android.content.Context
import dev.remoteaudio.control.data.WidgetSnapshot
import dev.remoteaudio.control.data.decodeWidgetSnapshot
import dev.remoteaudio.control.data.encodeWidgetSnapshot

/**
 * Plain private SharedPreferences store for the non-secret widget snapshot.
 * It is intentionally separate from AndroidSecureStore and never contains
 * the server URL, token, cookies, listener lease or stream URL.
 */
object WidgetSnapshotStore {
    private const val PREFS = "remote_audio_widget"
    private const val KEY_SNAPSHOT = "snapshot_v1"

    fun load(context: Context): WidgetSnapshot? {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return decodeWidgetSnapshot(prefs.getString(KEY_SNAPSHOT, null))
    }

    fun save(context: Context, snapshot: WidgetSnapshot) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.edit().putString(KEY_SNAPSHOT, encodeWidgetSnapshot(snapshot)).apply()
    }

    fun clear(context: Context) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.edit().remove(KEY_SNAPSHOT).apply()
    }
}

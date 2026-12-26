package dev.remoteaudio.control.widget

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import android.util.LruCache
import androidx.core.graphics.drawable.toBitmap
import coil.imageLoader
import coil.request.ImageRequest
import dev.remoteaudio.control.data.safeArtworkUrl
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Collections

/**
 * Loads external album art for the widget without sharing the control
 * service's authenticated OkHttp client/cookie jar. Only HTTPS URLs without
 * user-info are accepted; Coil's default image loader has no app cookies.
 */
object WidgetArtwork {
    private val cache = object : LruCache<String, Bitmap>(8 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount
    }
    private val loading = Collections.synchronizedSet(mutableSetOf<String>())
    private val failed = Collections.synchronizedSet(mutableSetOf<String>())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun get(url: String): Bitmap? {
        if (safeArtworkUrl(url) != url) return null
        return cache.get(url)
    }

    fun request(context: Context, url: String, onLoaded: () -> Unit) {
        if (safeArtworkUrl(url) != url) return
        if (cache.get(url) != null) return
        if (failed.contains(url) || !loading.add(url)) return
        val appContext = context.applicationContext
        scope.launch {
            try {
                val request = ImageRequest.Builder(appContext)
                    .data(url)
                    .allowHardware(false)
                    .size(IMAGE_SIZE, IMAGE_SIZE)
                    .build()
                val result = appContext.imageLoader.execute(request)
                val drawable = result.drawable ?: error("artwork unavailable")
                val bitmap = drawable.toBitmap(IMAGE_SIZE, IMAGE_SIZE, Bitmap.Config.ARGB_8888)
                val rounded = roundSquare(bitmap, IMAGE_SIZE)
                cache.put(url, rounded)
                withContext(Dispatchers.Main) { onLoaded() }
            } catch (_: Exception) {
                failed.add(url)
                if (failed.size > 64) failed.clear()
            } finally {
                loading.remove(url)
            }
        }
    }

    fun clear() {
        cache.evictAll()
        loading.clear()
        failed.clear()
    }

    private fun roundSquare(source: Bitmap, size: Int): Bitmap {
        val side = minOf(source.width, source.height).coerceAtLeast(1)
        val x = (source.width - side) / 2
        val y = (source.height - side) / 2
        val square = Bitmap.createBitmap(source, x, y, side, side)
        val scaled = Bitmap.createScaledBitmap(square, size, size, true)
        val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(output)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = BitmapShader(scaled, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        }
        val radius = size * 0.18f
        val path = Path().apply {
            addRoundRect(0f, 0f, size.toFloat(), size.toFloat(), radius, radius, Path.Direction.CW)
        }
        canvas.drawPath(path, paint)
        return output
    }

    private const val IMAGE_SIZE = 128
}

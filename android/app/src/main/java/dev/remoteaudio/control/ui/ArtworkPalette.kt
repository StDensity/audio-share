package dev.remoteaudio.control.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import coil.imageLoader
import coil.request.ImageRequest
import coil.request.SuccessResult
import dev.remoteaudio.control.ui.theme.PlayerPalette
import dev.remoteaudio.control.ui.theme.PlayerPalettes
import dev.remoteaudio.control.ui.theme.extractPlayerPalette
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal data class PlayerColors(
    val backgroundTop: Color,
    val backgroundBottom: Color,
    val accent: Color,
    val onAccent: Color,
    val textPrimary: Color,
    val textSecondary: Color,
)

internal fun PlayerPalette.toPlayerColors(): PlayerColors = PlayerColors(
    backgroundTop = Color(backgroundTopArgb),
    backgroundBottom = Color(backgroundBottomArgb),
    accent = Color(accentArgb),
    onAccent = Color(onAccentArgb),
    textPrimary = Color(textPrimaryArgb),
    textSecondary = Color(textSecondaryArgb),
)

internal val FallbackPlayerColors: PlayerColors = PlayerPalettes.Fallback.toPlayerColors()

private object ArtworkPaletteCache {
    private val entries = object : LinkedHashMap<String, PlayerPalette>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, PlayerPalette>?): Boolean =
            size > 24
    }

    @Synchronized
    fun get(url: String): PlayerPalette? = entries[url]

    @Synchronized
    fun put(url: String, palette: PlayerPalette) {
        entries[url] = palette
    }
}

/**
 * Load the current artwork through Coil (same loader/cache as [Artwork], no
 * credentials) and derive a readable player palette. Results are memoized per
 * URL. Use neutral controls while loading so a previous cover never flashes.
 */
@Composable
internal fun rememberArtworkPalette(url: String?): PlayerColors {
    if (url.isNullOrBlank()) return FallbackPlayerColors
    val context = LocalContext.current
    return key(url) {
        val cached = ArtworkPaletteCache.get(url)?.toPlayerColors()
        val colors by produceState(cached ?: FallbackPlayerColors.copy(accent = Color(0xFFE0E2E4))) {
            if (cached != null) return@produceState
            repeat(2) { attempt ->
                if (attempt > 0) delay(1000L)
                val loaded = try {
                    withContext(Dispatchers.IO) { loadArtworkPalette(context, url) }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    null
                }
                if (loaded != null) {
                    ArtworkPaletteCache.put(url, loaded)
                    value = loaded.toPlayerColors()
                    return@produceState
                }
            }
            value = FallbackPlayerColors
        }
        colors
    }
}

private suspend fun loadArtworkPalette(context: Context, url: String): PlayerPalette? {
    val request = ImageRequest.Builder(context)
        .data(url)
        .size(64)
        .allowHardware(false)
        .build()
    val result = context.imageLoader.execute(request)
    val drawable = (result as? SuccessResult)?.drawable ?: return null
    val bitmap = drawable.toSampledBitmap(96)
    val pixels = IntArray(bitmap.width * bitmap.height)
    bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
    return extractPlayerPalette(pixels)
}

private fun Drawable.toSampledBitmap(maxSize: Int): Bitmap {
    val source = (this as? BitmapDrawable)?.bitmap
    if (source != null) {
        val largest = maxOf(source.width, source.height)
        if (largest <= maxSize || largest <= 0) return source
        val scale = maxSize.toFloat() / largest
        return Bitmap.createScaledBitmap(
            source,
            maxOf(1, (source.width * scale).toInt()),
            maxOf(1, (source.height * scale).toInt()),
            true,
        )
    }
    val width = intrinsicWidth.takeIf { it > 0 }?.coerceAtMost(maxSize) ?: 48
    val height = intrinsicHeight.takeIf { it > 0 }?.coerceAtMost(maxSize) ?: 48
    val created = Bitmap.createBitmap(maxOf(1, width), maxOf(1, height), Bitmap.Config.ARGB_8888)
    val canvas = Canvas(created)
    setBounds(0, 0, canvas.width, canvas.height)
    draw(canvas)
    return created
}

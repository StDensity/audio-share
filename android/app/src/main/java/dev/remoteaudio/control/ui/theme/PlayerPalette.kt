package dev.remoteaudio.control.ui.theme

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Colours for the full player derived from the current artwork. Pure Kotlin
 * (no Android/Compose imports) so contrast and fallback behaviour are covered
 * by JVM unit tests.
 */
data class PlayerPalette(
    val backgroundTopArgb: Int,
    val backgroundBottomArgb: Int,
    val accentArgb: Int,
    val onAccentArgb: Int,
    val textPrimaryArgb: Int,
    val textSecondaryArgb: Int,
    val isFallback: Boolean,
)

object PlayerPalettes {
    /** Existing dark charcoal/lime app palette, used when artwork is missing or neutral. */
    val Fallback = PlayerPalette(
        backgroundTopArgb = 0xFF2A2E20.toInt(),
        backgroundBottomArgb = 0xFF121314.toInt(),
        accentArgb = 0xFFD8F36A.toInt(),
        onAccentArgb = 0xFF171A06.toInt(),
        textPrimaryArgb = 0xFFF4F5EF.toInt(),
        textSecondaryArgb = 0xFFA5A8A3.toInt(),
        isFallback = true,
    )
}

private const val DARK_BOTTOM = 0xFF121314.toInt()
private const val DARK_INK = 0xFF171A06.toInt()
private const val WHITE = 0xFFFFFFFF.toInt()
private const val TEXT_PRIMARY_BASE = 0xFFF4F5EF.toInt()
private const val TEXT_SECONDARY_BASE = 0xFFA5A8A3.toInt()
private const val MIN_ACCENT_CONTRAST = 4.6
private const val MIN_TEXT_SECONDARY_CONTRAST = 4.6
private const val MIN_TEXT_PRIMARY_CONTRAST = 7.0
private const val MIN_CHROMA = 18

private fun alphaOf(argb: Int): Int = (argb ushr 24) and 0xFF

private fun redOf(argb: Int): Int = (argb shr 16) and 0xFF

private fun greenOf(argb: Int): Int = (argb shr 8) and 0xFF

private fun blueOf(argb: Int): Int = argb and 0xFF

private fun argbOf(r: Int, g: Int, b: Int): Int =
    (0xFF shl 24) or (r.coerceIn(0, 255) shl 16) or (g.coerceIn(0, 255) shl 8) or b.coerceIn(0, 255)

private fun linearize(channel: Double): Double =
    if (channel <= 0.03928) channel / 12.92 else ((channel + 0.055) / 1.055).pow(2.4)

/** WCAG 2.x relative luminance (alpha ignored). */
fun relativeLuminance(argb: Int): Double {
    val r = linearize(redOf(argb) / 255.0)
    val g = linearize(greenOf(argb) / 255.0)
    val b = linearize(blueOf(argb) / 255.0)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2.x contrast ratio between two opaque colours. */
fun contrastRatio(a: Int, b: Int): Double {
    val la = relativeLuminance(a)
    val lb = relativeLuminance(b)
    val lighter = max(la, lb)
    val darker = min(la, lb)
    return (lighter + 0.05) / (darker + 0.05)
}

private fun mix(from: Int, to: Int, amountOfTo: Double): Int {
    val t = amountOfTo.coerceIn(0.0, 1.0)
    val inv = 1.0 - t
    return argbOf(
        (redOf(from) * inv + redOf(to) * t).roundToInt(),
        (greenOf(from) * inv + greenOf(to) * t).roundToInt(),
        (blueOf(from) * inv + blueOf(to) * t).roundToInt(),
    )
}

private fun rgbToHsv(r: Int, g: Int, b: Int): Triple<Double, Double, Double> {
    val rf = r / 255.0
    val gf = g / 255.0
    val bf = b / 255.0
    val maxC = max(rf, max(gf, bf))
    val minC = min(rf, min(gf, bf))
    val delta = maxC - minC
    val hue = when {
        delta <= 0.0 -> 0.0
        maxC == rf -> 60.0 * (((gf - bf) / delta) % 6.0)
        maxC == gf -> 60.0 * (((bf - rf) / delta) + 2.0)
        else -> 60.0 * (((rf - gf) / delta) + 4.0)
    }.let { if (it < 0.0) it + 360.0 else it }
    val saturation = if (maxC <= 0.0) 0.0 else delta / maxC
    return Triple(hue, saturation, maxC)
}

private fun hsvToRgb(hue: Double, saturation: Double, value: Double): Int {
    val h = ((hue % 360.0) + 360.0) % 360.0
    val s = saturation.coerceIn(0.0, 1.0)
    val v = value.coerceIn(0.0, 1.0)
    val c = v * s
    val x = c * (1.0 - abs((h / 60.0) % 2.0 - 1.0))
    val m = v - c
    val (r1, g1, b1) = when {
        h < 60.0 -> Triple(c, x, 0.0)
        h < 120.0 -> Triple(x, c, 0.0)
        h < 180.0 -> Triple(0.0, c, x)
        h < 240.0 -> Triple(0.0, x, c)
        h < 300.0 -> Triple(x, 0.0, c)
        else -> Triple(c, 0.0, x)
    }
    return argbOf(
        ((r1 + m) * 255.0).roundToInt(),
        ((g1 + m) * 255.0).roundToInt(),
        ((b1 + m) * 255.0).roundToInt(),
    )
}

private fun lightenUntilContrast(
    start: Int,
    backgrounds: List<Int>,
    minRatio: Double,
): Int {
    fun acceptable(color: Int): Boolean = backgrounds.all { contrastRatio(color, it) >= minRatio }
    if (acceptable(start)) return start
    for (step in 1..100) {
        val candidate = mix(start, WHITE, step / 100.0)
        if (acceptable(candidate)) return candidate
    }
    return WHITE
}

private fun textColorWithContrast(base: Int, background: Int, minRatio: Double): Int {
    if (contrastRatio(base, background) >= minRatio) return base
    for (step in 1..100) {
        val candidate = mix(base, WHITE, step / 100.0)
        if (contrastRatio(candidate, background) >= minRatio) return candidate
    }
    return WHITE
}

private class ColorBucket(val key: Int) {
    var count: Int = 0
    var redSum: Long = 0L
    var greenSum: Long = 0L
    var blueSum: Long = 0L
    var weight: Double = 0.0
}

/**
 * Extract a deterministic vibrant palette from ARGB artwork pixels. Neutral,
 * transparent or near-empty images return the dark/lime [PlayerPalettes.Fallback].
 */
fun extractPlayerPalette(
    argbPixels: IntArray,
    fallback: PlayerPalette = PlayerPalettes.Fallback,
): PlayerPalette {
    var opaqueCount = 0
    val buckets = HashMap<Int, ColorBucket>()
    for (pixel in argbPixels) {
        if (alphaOf(pixel) < 128) continue
        opaqueCount += 1
        val r = redOf(pixel)
        val g = greenOf(pixel)
        val b = blueOf(pixel)
        // A flat black border must not outweigh a gradient of related blues.
        if (max(r, max(g, b)) - min(r, min(g, b)) < MIN_CHROMA) continue
        val (hue, saturation) = rgbToHsv(r, g, b)
        val key = (hue / 20.0).roundToInt() % 18
        val bucket = buckets.getOrPut(key) { ColorBucket(key) }
        val luminance = relativeLuminance(pixel)
        val midPreference = 1.0 - (abs(luminance - 0.42).coerceAtMost(0.42) / 0.42)
        val weight = 0.25 + saturation * 1.25 + 0.35 * midPreference
        bucket.count += 1
        bucket.redSum += r
        bucket.greenSum += g
        bucket.blueSum += b
        bucket.weight += weight
    }
    if (opaqueCount < 8) return fallback
    val best = buckets.values.maxWithOrNull(
        compareBy<ColorBucket> { it.weight }
            .thenBy { it.count }
            .thenBy { it.key },
    ) ?: return fallback
    // Ignore isolated colored compression noise on monochrome artwork.
    if (best.count * 100 < opaqueCount) return fallback
    val domR = (best.redSum.toDouble() / best.count).roundToInt()
    val domG = (best.greenSum.toDouble() / best.count).roundToInt()
    val domB = (best.blueSum.toDouble() / best.count).roundToInt()
    val chroma = max(domR, max(domG, domB)) - min(domR, min(domG, domB))
    if (chroma < MIN_CHROMA) return fallback
    val dominant = argbOf(domR, domG, domB)

    val backgroundTop = mix(DARK_BOTTOM, dominant, 0.22)
    val backgroundBottom = DARK_BOTTOM
    val (hue, saturation, value) = rgbToHsv(domR, domG, domB)
    var accent = hsvToRgb(
        hue = hue,
        saturation = max(saturation, 0.55),
        value = max(value, 0.88),
    )
    accent = lightenUntilContrast(accent, listOf(backgroundTop, backgroundBottom), MIN_ACCENT_CONTRAST)

    val darkInkContrast = contrastRatio(accent, DARK_INK)
    val whiteContrast = contrastRatio(accent, WHITE)
    var onAccent = if (darkInkContrast >= whiteContrast) DARK_INK else WHITE
    if (max(darkInkContrast, whiteContrast) < MIN_ACCENT_CONTRAST) {
        for (step in 1..50) {
            val candidate = mix(accent, WHITE, step / 50.0)
            if (contrastRatio(candidate, DARK_INK) >= MIN_ACCENT_CONTRAST) {
                accent = candidate
                onAccent = DARK_INK
                break
            }
        }
    }

    val textPrimary = textColorWithContrast(TEXT_PRIMARY_BASE, backgroundTop, MIN_TEXT_PRIMARY_CONTRAST)
    val textSecondary = textColorWithContrast(TEXT_SECONDARY_BASE, backgroundTop, MIN_TEXT_SECONDARY_CONTRAST)
    return PlayerPalette(
        backgroundTopArgb = backgroundTop,
        backgroundBottomArgb = backgroundBottom,
        accentArgb = accent,
        onAccentArgb = onAccent,
        textPrimaryArgb = textPrimary,
        textSecondaryArgb = textSecondary,
        isFallback = false,
    )
}

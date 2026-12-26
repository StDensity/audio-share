package dev.remoteaudio.control.ui.theme

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayerPaletteTest {
    private fun pixels(vararg colors: Int, count: Int = 16): IntArray =
        IntArray(count) { colors[it % colors.size] }

    private fun assertReadable(palette: PlayerPalette) {
        assertTrue(contrastRatio(palette.accentArgb, palette.backgroundTopArgb) >= 4.5)
        assertTrue(contrastRatio(palette.accentArgb, palette.backgroundBottomArgb) >= 4.5)
        assertTrue(contrastRatio(palette.onAccentArgb, palette.accentArgb) >= 4.5)
        assertTrue(contrastRatio(palette.textPrimaryArgb, palette.backgroundTopArgb) >= 7.0)
        assertTrue(contrastRatio(palette.textSecondaryArgb, palette.backgroundTopArgb) >= 4.5)
        assertTrue(relativeLuminance(palette.backgroundTopArgb) < 0.15)
    }

    @Test
    fun emptyTransparentAndTinyImagesUseDarkLimeFallback() {
        assertEquals(PlayerPalettes.Fallback, extractPlayerPalette(IntArray(0)))
        assertEquals(
            PlayerPalettes.Fallback,
            extractPlayerPalette(IntArray(32) { 0x00FF0000 }),
        )
        assertEquals(
            PlayerPalettes.Fallback,
            extractPlayerPalette(IntArray(7) { 0xFFFF0000.toInt() }),
        )
        assertTrue(PlayerPalettes.Fallback.isFallback)
        assertEquals(0xFFD8F36A.toInt(), PlayerPalettes.Fallback.accentArgb)
        assertEquals(0xFF121314.toInt(), PlayerPalettes.Fallback.backgroundBottomArgb)
    }

    @Test
    fun neutralBlackWhiteAndGrayscaleImagesUseFallback() {
        assertEquals(
            PlayerPalettes.Fallback,
            extractPlayerPalette(pixels(0xFF000000.toInt(), 0xFFFFFFFF.toInt())),
        )
        assertEquals(
            PlayerPalettes.Fallback,
            extractPlayerPalette(pixels(0xFF808080.toInt(), 0xFF404040.toInt(), 0xFFC0C0C0.toInt())),
        )
        assertEquals(
            PlayerPalettes.Fallback,
            extractPlayerPalette(pixels(0xFFFFFFFF.toInt())),
        )
    }

    @Test
    fun saturatedArtworkProducesChromaticReadablePalette() {
        val red = extractPlayerPalette(pixels(0xFFD32F2F.toInt(), 0xFFFF5252.toInt()))
        assertFalse(red.isFallback)
        assertReadable(red)
        assertTrue((red.accentArgb shr 16 and 0xFF) > (red.accentArgb and 0xFF))
        assertTrue((red.accentArgb shr 16 and 0xFF) > (red.accentArgb shr 8 and 0xFF))

        val blue = extractPlayerPalette(pixels(0xFF1565C0.toInt(), 0xFF42A5F5.toInt()))
        assertFalse(blue.isFallback)
        assertReadable(blue)
        assertTrue((blue.accentArgb and 0xFF) > (blue.accentArgb shr 16 and 0xFF))

        val green = extractPlayerPalette(pixels(0xFF2E7D32.toInt(), 0xFF66BB6A.toInt()))
        assertFalse(green.isFallback)
        assertReadable(green)
        assertTrue((green.accentArgb shr 8 and 0xFF) > (green.accentArgb shr 16 and 0xFF))

        val yellow = extractPlayerPalette(pixels(0xFFFFEB3B.toInt(), 0xFFFFC107.toInt()))
        assertFalse(yellow.isFallback)
        assertReadable(yellow)
    }

    @Test
    fun blueGradientWinsOverFlatGrayBorderAndSmallLogo() {
        val cover = IntArray(1000) { i ->
            when {
                i < 350 -> 0xFF202020.toInt()
                i < 410 -> 0xFFFF6100.toInt()
                else -> 0xFF002060.toInt() + (i % 150) * 0x010101
            }
        }
        val palette = extractPlayerPalette(cover)
        assertFalse(palette.isFallback)
        assertReadable(palette)
        assertTrue((palette.accentArgb and 255) > (palette.accentArgb shr 16 and 255))
        cover.fill(0xFF222222.toInt(), 1)
        cover[0] = 0xFF00AACC.toInt()
        assertTrue(extractPlayerPalette(cover).isFallback)
    }

    @Test
    fun dominantColorWinsOverMinorityAccent() {
        val pixels = IntArray(100) { index ->
            if (index < 70) 0xFFE65100.toInt() else 0xFF1E88E5.toInt()
        }
        val palette = extractPlayerPalette(pixels)
        assertFalse(palette.isFallback)
        assertReadable(palette)
        val r = palette.accentArgb shr 16 and 0xFF
        val b = palette.accentArgb and 0xFF
        assertTrue("expected warm dominant accent, r=$r b=$b", r > b)
    }

    @Test
    fun extractionIsDeterministicAndOrderIndependent() {
        val source = IntArray(64) { index ->
            when (index % 4) {
                0 -> 0xFF00ACC1.toInt()
                1 -> 0xFF8E24AA.toInt()
                2 -> 0xFF43A047.toInt()
                else -> 0xFFFDD835.toInt()
            }
        }
        val first = extractPlayerPalette(source)
        val second = extractPlayerPalette(source.copyOf())
        assertEquals(first, second)
        val reversed = source.reversedArray()
        assertEquals(first, extractPlayerPalette(reversed))
        assertReadable(first)
    }

    @Test
    fun contrastAndLuminanceMatchWcagSanityValues() {
        assertEquals(0.0, relativeLuminance(0xFF000000.toInt()), 0.0001)
        assertEquals(1.0, relativeLuminance(0xFFFFFFFF.toInt()), 0.0001)
        assertEquals(21.0, contrastRatio(0xFF000000.toInt(), 0xFFFFFFFF.toInt()), 0.01)
        assertEquals(1.0, contrastRatio(0xFF336699.toInt(), 0xFF336699.toInt()), 0.0001)
        assertEquals(
            contrastRatio(0xFF336699.toInt(), 0xFFFFFFFF.toInt()),
            contrastRatio(0xFFFFFFFF.toInt(), 0xFF336699.toInt()),
            0.0001,
        )
    }
}

package dev.remoteaudio.control.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NowPlayingLayoutTest {
    @Test
    fun standardPhoneKeepsLargeSquareArtworkAndFitsWithoutScrolling() {
        val layout = computeNowPlayingLayout(
            maxWidthDp = 360f,
            maxHeightDp = 780f,
            fontScale = 1f,
            extraChrome = false,
        )
        assertFalse(layout.fallbackScroll)
        assertFalse(layout.compact)
        assertEquals(18f, layout.cardPaddingDp, 0.01f)
        assertEquals(259.2f, layout.artworkSizeDp, 0.1f)
    }

    @Test
    fun widePhoneScalesArtworkUpButCapsItForTablets() {
        val phone = computeNowPlayingLayout(
            maxWidthDp = 412f,
            maxHeightDp = 915f,
            fontScale = 1f,
            extraChrome = false,
        )
        assertFalse(phone.fallbackScroll)
        assertEquals(296.64f, phone.artworkSizeDp, 0.1f)

        val tablet = computeNowPlayingLayout(
            maxWidthDp = 800f,
            maxHeightDp = 1280f,
            fontScale = 1f,
            extraChrome = false,
        )
        assertEquals(360f, tablet.artworkSizeDp, 0.01f)
        assertFalse(tablet.fallbackScroll)
    }

    @Test
    fun shortScreenSwitchesToScrollableCompactCard() {
        val layout = computeNowPlayingLayout(
            maxWidthDp = 360f,
            maxHeightDp = 560f,
            fontScale = 1f,
            extraChrome = false,
        )
        assertTrue(layout.fallbackScroll)
        assertTrue(layout.compact)
        assertEquals(14f, layout.cardPaddingDp, 0.01f)
        assertEquals(190.4f, layout.artworkSizeDp, 0.1f)
        assertTrue(layout.artworkSizeDp < 259.2f)
    }

    @Test
    fun narrowScreenTightensMarginsAndNeverShrinksArtworkBelowMinimum() {
        val narrow = computeNowPlayingLayout(
            maxWidthDp = 300f,
            maxHeightDp = 640f,
            fontScale = 1f,
            extraChrome = false,
        )
        assertTrue(narrow.fallbackScroll)
        assertEquals(14f, narrow.cardPaddingDp, 0.01f)
        // 300 - 2*8 margin - 2*14 padding = 256, width cap 300*0.72 = 216,
        // height cap 640*0.34 = 217.6
        assertEquals(216f, narrow.artworkSizeDp, 0.1f)

        val tiny = computeNowPlayingLayout(
            maxWidthDp = 160f,
            maxHeightDp = 200f,
            fontScale = 1f,
            extraChrome = false,
        )
        assertTrue(tiny.fallbackScroll)
        assertEquals(88f, tiny.artworkSizeDp, 0.01f)
    }

    @Test
    fun largeFontAndExtraChromeKeepControlsReachable() {
        val largeFont = computeNowPlayingLayout(
            maxWidthDp = 360f,
            maxHeightDp = 780f,
            fontScale = 1.4f,
            extraChrome = false,
        )
        assertTrue(largeFont.fallbackScroll)

        val banner = computeNowPlayingLayout(
            maxWidthDp = 360f,
            maxHeightDp = 740f,
            fontScale = 1f,
            extraChrome = true,
        )
        assertTrue(banner.fallbackScroll)
        assertEquals(222f, banner.artworkSizeDp, 0.1f)
    }
}

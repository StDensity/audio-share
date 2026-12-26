package dev.remoteaudio.control.ui

import dev.remoteaudio.control.data.LyricsStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import androidx.compose.ui.unit.dp

class LyricsLayoutTest {
    @Test
    fun lyricsOverlayDrawsAboveSharedElementArtworkOverlay() {
        assertTrue(LYRICS_SHARED_OVERLAY_Z_INDEX > 0f)
    }

    @Test
    fun footerUsesPositiveHeightAndPadding() {
        assertTrue(LyricsFooterMinHeight.value > 0f)
        assertTrue(LyricsFooterVerticalPadding.value > 0f)
        assertTrue(LyricsFooterHorizontalPadding.value > 0f)
        assertEquals(60.dp, LyricsFooterMinHeight)
    }

    @Test
    fun followActionOnlyAppearsForReadySyncedManualScrollWithActiveLine() {
        assertTrue(shouldShowFollowAction(LyricsStatus.Ready, true, false, 4))
        assertFalse(shouldShowFollowAction(LyricsStatus.Ready, true, true, 4))
        assertFalse(shouldShowFollowAction(LyricsStatus.Ready, false, false, 4))
        assertFalse(shouldShowFollowAction(LyricsStatus.Ready, true, false, -1))
        assertFalse(shouldShowFollowAction(LyricsStatus.Loading, true, false, 4))
        assertFalse(shouldShowFollowAction(LyricsStatus.Failed, true, false, 4))
        assertFalse(shouldShowFollowAction(LyricsStatus.Unavailable, true, false, 4))
    }
}

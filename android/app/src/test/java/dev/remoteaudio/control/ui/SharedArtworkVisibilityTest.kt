package dev.remoteaudio.control.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SharedArtworkVisibilityTest {
    @Test
    fun miniPlayerArtworkIsHiddenBehindPlayerAndDetailOverlays() {
        assertTrue(
            playerArtworkSharedElementVisible(
                playerOpen = false,
                detailOpen = false,
                expandedPlayer = false,
            ),
        )
        assertFalse(
            playerArtworkSharedElementVisible(
                playerOpen = true,
                detailOpen = false,
                expandedPlayer = false,
            ),
        )
        assertFalse(
            playerArtworkSharedElementVisible(
                playerOpen = false,
                detailOpen = true,
                expandedPlayer = false,
            ),
        )
        assertFalse(
            playerArtworkSharedElementVisible(
                playerOpen = true,
                detailOpen = true,
                expandedPlayer = false,
            ),
        )
    }

    @Test
    fun expandedPlayerArtworkIsHiddenWhenDetailPageIsOnTop() {
        assertTrue(
            playerArtworkSharedElementVisible(
                playerOpen = true,
                detailOpen = false,
                expandedPlayer = true,
            ),
        )
        assertFalse(
            playerArtworkSharedElementVisible(
                playerOpen = true,
                detailOpen = true,
                expandedPlayer = true,
            ),
        )
        assertFalse(
            playerArtworkSharedElementVisible(
                playerOpen = false,
                detailOpen = false,
                expandedPlayer = true,
            ),
        )
        assertFalse(
            playerArtworkSharedElementVisible(
                playerOpen = false,
                detailOpen = true,
                expandedPlayer = true,
            ),
        )
    }

    @Test
    fun detailOverlayAlwaysWinsOverSharedArtworkVisibility() {
        for (playerOpen in listOf(false, true)) {
            for (expandedPlayer in listOf(false, true)) {
                assertFalse(
                    "detailOpen=true, playerOpen=$playerOpen, expandedPlayer=$expandedPlayer",
                    playerArtworkSharedElementVisible(
                        playerOpen = playerOpen,
                        detailOpen = true,
                        expandedPlayer = expandedPlayer,
                    ),
                )
            }
        }
    }
}

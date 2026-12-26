package dev.remoteaudio.control.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class ModelsTest {
    private fun base() = StatePayload(
        available = true,
        connection = "connected",
        playing = false,
        stopped = false,
        track = Track(title = "Song", artist = "Artist", album = "Album", trackId = "spotify:track:1", durationMs = 120_000),
        capabilities = Capabilities(play = true, pause = true),
        lifecycle = LifecycleStatus(state = "ready"),
        sessionAuthenticated = true,
    )

    @Test
    fun playbackLabelDerivationMatchesWebContract() {
        assertEquals("idle", resolvePlayback(base()))
        assertEquals("playing", resolvePlayback(base().copy(playing = true)))
        assertEquals("stopped", resolvePlayback(base().copy(lifecycle = LifecycleStatus(state = "stopped"))))
        assertEquals("starting", resolvePlayback(base().copy(lifecycle = LifecycleStatus(state = "starting"))))
        assertEquals("failed", resolvePlayback(base().copy(lifecycle = LifecycleStatus(state = "failed"))))
        assertEquals("unavailable", resolvePlayback(base().copy(available = false, lifecycle = null)))
        assertEquals(
            "login_required",
            resolvePlayback(
                base().copy(
                    lifecycle = null,
                    capabilities = Capabilities(play = false, pause = false),
                    stopped = true,
                    sessionAuthenticated = false,
                ),
            ),
        )
        assertEquals("ready", resolvePlayback(base().copy(track = Track())))
    }

    @Test
    fun trackKeyAndDurationHelpers() {
        assertEquals("spotify:track:1", trackKeyOf(Track(uri = "spotify:track:1")))
        assertEquals("spotify:track:1", trackKeyOf(Track(uri = "spotify:track:1", trackId = "id")))
        assertEquals("id", trackKeyOf(Track(trackId = "id")))
        assertEquals("Title\u0000Artist", trackKeyOf(Track(title = "Title", artist = "Artist")))
        assertEquals("explicit-key", trackKeyOf(Track(uri = "spotify:track:1"), base().copy(trackKey = "explicit-key")))
        assertEquals(120_000L, durationOf(base()))
        assertEquals(0L, durationOf(base().copy(track = Track(durationMs = -1))))
        assertEquals(0L, durationOf(null))
    }

    @Test
    fun displayAndConnectionHelpers() {
        assertEquals("Login required", trackDisplay("login_required", null).first)
        assertEquals("Song", trackDisplay("playing", base().track).first)
        assertEquals("Unknown artist", trackDisplay("idle", Track(title = "Song")).second)
        assertEquals("connected", connectionForPlayback(base(), "playing").first)
        assertEquals("stale", connectionForPlayback(base(), "login_required").first)
        assertEquals("disconnected", connectionForPlayback(base().copy(available = false), "unavailable").first)
        assertFalse(lifecycleLabel("playing").isBlank())
        assertTrue(lifecycleLabel("stopped").contains("stopped"))
    }

    @Test
    fun pausedTrackLabelNeverFallsBackToNothingPlaying() {
        val paused = Track(title = "Paused Song", artist = "Artist", album = "Album")
        assertEquals("Paused Song", trackDisplay("idle", paused).first)
        assertEquals(Triple("Paused Song", "Artist", "Album"), trackDisplay("paused", paused))
        assertEquals("Paused Song", trackDisplay("ready", paused).first)
        assertEquals("Paused", lifecycleLabel("paused"))
        assertTrue(playbackShowsTrack("idle", paused))
        assertTrue(playbackShowsTrack("paused", paused))
        assertTrue(playbackShowsTrack("ready", paused))
        assertFalse(playbackShowsTrack("ready", Track()))
        assertFalse(playbackShowsTrack("stopped", paused))
    }

    @Test
    fun discoveryErrorsMapLikeTheWebClient() {
        assertEquals(
            "Too many requests. Try again in 3s.",
            discoveryErrorText(ApiException(429, "rate", retryAfterSeconds = 3), "Home"),
        )
        assertEquals(
            "Discovery is unavailable. Basic playback still works.",
            discoveryErrorText(ApiException(503, "unavailable"), "Search"),
        )
        assertEquals(
            "Discovery timed out. Try again.",
            discoveryErrorText(ApiException(504, "timeout"), "Playlist"),
        )
        assertEquals(
            "Spotify did not accept that item.",
            discoveryErrorText(ApiException(409, "rejected"), "Add to queue"),
        )
        assertEquals("Home failed: offline", discoveryErrorText(IOException("offline"), "Home"))
        assertEquals("Home failed.", discoveryErrorText(null, "Home"))
    }
}

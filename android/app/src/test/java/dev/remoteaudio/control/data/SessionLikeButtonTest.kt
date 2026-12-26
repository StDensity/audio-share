package dev.remoteaudio.control.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionLikeButtonTest {
    private val uriA = "spotify:track:abc"
    private val uriB = "spotify:track:def"

    private fun track(uri: String, title: String = "Song") = Track(
        title = title,
        artist = "Artist",
        artworkUrl = "https://images.example/cover.jpg",
        durationMs = 180_000L,
        trackId = uri,
    )

    private fun state(track: Track?) = StatePayload(
        available = true,
        connection = "connected",
        playing = true,
        playback = "playing",
        track = track,
        positionMs = 1_000L,
        repeat = "none",
        capabilities = Capabilities(
            play = true,
            pause = true,
            next = true,
            previous = true,
            seek = true,
            volume = true,
            repeat = true,
        ),
        lifecycle = LifecycleStatus(state = "ready"),
        sessionAuthenticated = true,
        trackKey = track?.trackId.orEmpty(),
    )

    private fun ui(
        auth: AuthState = AuthState.Main,
        displayedTrack: Track? = track(uriA),
        like: TrackLikeState = TrackLikeState(
            uri = uriA,
            liked = true,
            source = LikeSource.Server,
        ),
    ) = AppUiState(
        auth = auth,
        state = state(displayedTrack),
        playback = "playing",
        displayedTrack = displayedTrack,
        trackKey = displayedTrack?.trackId.orEmpty(),
        repeatMode = "none",
        like = like,
    )

    @Test
    fun onlyExactSameTrackConfirmedStateFillsOrMutatesTheHeart() {
        val liked = sessionLikeButtonOf(ui())!!
        assertTrue(liked.filled)
        assertTrue(liked.actionable)
        assertEquals("Unlike", liked.label)
        assertEquals(PlaybackCustomActions.ACTION_LIKE, liked.commandAction)
        assertEquals(uriA, liked.trackKey)
        assertEquals(uriA, liked.uri)
        assertEquals(true, liked.liked)

        val unliked = sessionLikeButtonOf(
            ui(like = TrackLikeState(uri = uriA, liked = false, source = LikeSource.Server)),
        )!!
        assertFalse(unliked.filled)
        assertTrue(unliked.actionable)
        assertEquals("Like", unliked.label)
        assertEquals(PlaybackCustomActions.ACTION_LIKE, unliked.commandAction)
        assertEquals(false, unliked.liked)

        // A confirmed old track must not fill or stay actionable after a skip.
        val staleAfterSkip = sessionLikeButtonOf(
            ui(
                displayedTrack = track(uriB, "Other Song"),
                like = TrackLikeState(uri = uriA, liked = true, source = LikeSource.Server),
            ),
        )!!
        assertFalse(staleAfterSkip.filled)
        assertFalse(staleAfterSkip.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, staleAfterSkip.commandAction)
        assertEquals("Checking favorite\u2026", staleAfterSkip.label)
        assertNull(staleAfterSkip.trackKey)
        assertNull(staleAfterSkip.uri)
        assertNull(staleAfterSkip.liked)

        // Brief missing metadata between skips keeps the slot pending, not filled.
        val missingMetadata = sessionLikeButtonOf(
            ui(
                displayedTrack = null,
                like = TrackLikeState(uri = uriA, liked = true, source = LikeSource.Server),
            ),
        )!!
        assertFalse(missingMetadata.filled)
        assertFalse(missingMetadata.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, missingMetadata.commandAction)
        assertEquals("Checking favorite\u2026", missingMetadata.label)

        assertNull(sessionLikeButtonOf(ui(auth = AuthState.Login)))
    }

    @Test
    fun loadingMutationFailureAndUnknownKeepOutlineWithHonestPendingLabels() {
        val loading = sessionLikeButtonOf(
            ui(
                displayedTrack = track(uriB),
                like = TrackLikeState(uri = uriB, loading = true),
            ),
        )!!
        assertFalse(loading.filled)
        assertFalse(loading.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, loading.commandAction)
        assertEquals("Checking favorite\u2026", loading.label)

        val updating = sessionLikeButtonOf(
            ui(
                displayedTrack = track(uriB),
                like = TrackLikeState(
                    uri = uriB,
                    liked = true,
                    source = LikeSource.Server,
                    busy = true,
                ),
            ),
        )!!
        assertFalse(updating.filled)
        assertFalse(updating.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, updating.commandAction)
        assertEquals("Updating favorite\u2026", updating.label)

        val failed = sessionLikeButtonOf(
            ui(
                displayedTrack = track(uriB),
                like = TrackLikeState(
                    uri = uriB,
                    liked = true,
                    source = LikeSource.Server,
                    failed = true,
                ),
            ),
        )!!
        assertFalse(failed.filled)
        assertFalse(failed.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, failed.commandAction)
        assertEquals("Favorite unavailable", failed.label)

        val unknown = sessionLikeButtonOf(
            ui(
                displayedTrack = track(uriB),
                like = TrackLikeState(uri = uriB),
            ),
        )!!
        assertFalse(unknown.filled)
        assertFalse(unknown.actionable)
        assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, unknown.commandAction)
        assertEquals("Checking favorite\u2026", unknown.label)
    }

    @Test
    fun everySessionHeartButtonUsesAGrantedCommandAndInertIsDistinct() {
        assertNotNull(PlaybackCustomActions.ACTION_LIKE_INERT)
        assertFalse(PlaybackCustomActions.ACTION_LIKE_INERT == PlaybackCustomActions.ACTION_LIKE)
        assertFalse(PlaybackCustomActions.ACTION_LIKE_INERT == PlaybackCustomActions.ACTION_REPEAT)
        assertTrue(PlaybackCustomActions.ACTION_LIKE_INERT.startsWith("dev.remoteaudio.control."))
        assertEquals(
            setOf(
                PlaybackCustomActions.ACTION_LIKE,
                PlaybackCustomActions.ACTION_LIKE_INERT,
                PlaybackCustomActions.ACTION_REPEAT,
            ),
            PlaybackCustomActions.trustedSessionActions,
        )

        val states = listOf(
            ui(),
            ui(like = TrackLikeState(uri = uriA, liked = false, source = LikeSource.Server)),
            ui(displayedTrack = track(uriB), like = TrackLikeState(uri = uriB, loading = true)),
            ui(
                displayedTrack = track(uriB),
                like = TrackLikeState(
                    uri = uriB,
                    liked = true,
                    source = LikeSource.Server,
                    busy = true,
                ),
            ),
            ui(
                displayedTrack = track(uriB),
                like = TrackLikeState(
                    uri = uriB,
                    liked = true,
                    source = LikeSource.Server,
                    failed = true,
                ),
            ),
            ui(displayedTrack = null, like = TrackLikeState()),
        )
        for (state in states) {
            val button = sessionLikeButtonOf(state)!!
            assertTrue(button.commandAction in PlaybackCustomActions.trustedSessionActions)
            if (!button.actionable) {
                assertFalse(button.filled)
                assertEquals(PlaybackCustomActions.ACTION_LIKE_INERT, button.commandAction)
                assertFalse(button.label == "Like" || button.label == "Unlike")
            }
        }
    }
}

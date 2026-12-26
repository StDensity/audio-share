package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackLikeTest {
    private val trackUri = "spotify:track:0000000000000000000001"

    @Test
    fun spotifyTrackUriAcceptsOnlyExplicitSpotifyTrackIdentifiers() {
        assertEquals(trackUri, normalizeSpotifyTrackUri(trackUri))
        assertEquals(trackUri, normalizeSpotifyTrackUri("  $trackUri  "))
        assertNull(normalizeSpotifyTrackUri("spotify:album:abc"))
        assertNull(normalizeSpotifyTrackUri("spotify:track:abc?uri=evil"))
        assertNull(normalizeSpotifyTrackUri("spotify:track:bad!id"))
        assertNull(normalizeSpotifyTrackUri("spotify:track:" + "a".repeat(181)))
        assertEquals(
            "spotify:track:" + "a".repeat(180),
            normalizeSpotifyTrackUri("spotify:track:" + "a".repeat(180)),
        )

        assertEquals(trackUri, spotifyTrackUri(Track(uri = trackUri)))
        assertEquals("spotify:track:mock", spotifyTrackUri(Track(trackId = "spotify:track:mock")))
        assertEquals(trackUri, spotifyTrackUri(Track(trackId = "/com/spotify/track/0000000000000000000001")))
        // Ads, generic MPRIS paths and titles are never converted into track URIs.
        assertNull(spotifyTrackUri(Track(trackId = "/com/spotify/ad/123")))
        assertNull(spotifyTrackUri(Track(trackId = "/com/spotify/track/short")))
        assertNull(spotifyTrackUri(Track(title = "Song", artist = "Artist")))
        assertNull(spotifyTrackUri(null))
    }

    @Test
    fun obsoleteLocalFavoritesStorageIsRemovedWithoutTouchingOtherData() {
        val store = InMemoryKeyValueStore()
        store.putString(LEGACY_LOCAL_FAVORITES_KEY, """["$trackUri"]""")
        store.putString("unrelated_setting", "keep-me")
        store.putString("remote_audio_session", "encrypted-cookie-data")

        removeObsoleteLocalFavorites(store)

        assertNull(store.getString(LEGACY_LOCAL_FAVORITES_KEY))
        assertEquals("keep-me", store.getString("unrelated_setting"))
        assertEquals("encrypted-cookie-data", store.getString("remote_audio_session"))
    }

    @Test
    fun onlyConfirmedServerStateIsReady() {
        val server = TrackLikeState(uri = trackUri, liked = true, source = LikeSource.Server)
        assertTrue(server.ready)
        assertTrue(server.canRetryOrToggle)
        assertFalse(server.copy(loading = true).ready)
        assertFalse(server.copy(busy = true).ready)
        assertFalse(server.copy(failed = true).ready)
        assertFalse(server.copy(source = LikeSource.None).ready)
        assertFalse(server.copy(uri = "").ready)
        assertEquals("Synced with Spotify", likeSourceLabel(LikeSource.Server))
        assertEquals("", likeSourceLabel(LikeSource.None))
    }

    @Test
    fun widgetSnapshotHonestStatesForPlayingPausedDisconnectedAndUnavailableLikes() {
        val track = Track(
            title = "Song",
            artist = "Artist",
            artworkUrl = "https://images.example/cover.jpg",
            trackId = trackUri,
            durationMs = 180_000L,
        )
        fun state(
            playing: Boolean = true,
            available: Boolean = true,
            connection: String = "connected",
            playback: String = if (playing) "playing" else "idle",
        ) = StatePayload(
            available = available,
            connection = connection,
            playing = playing,
            playback = playback,
            track = track,
            repeat = "context",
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
            trackKey = trackUri,
        )

        fun ui(
            auth: AuthState = AuthState.Main,
            payload: StatePayload? = state(),
            like: TrackLikeState = TrackLikeState(
                uri = trackUri,
                liked = false,
                source = LikeSource.Server,
            ),
        ) = AppUiState(
            auth = auth,
            state = payload,
            playback = payload?.playback ?: "unavailable",
            displayedTrack = if (payload != null) track else null,
            trackKey = trackUri,
            repeatMode = payload?.repeat ?: "none",
            connectionKind = if (payload?.connection == "connected") "connected" else "disconnected",
            like = like,
        )

        val pending = ui().copy(busy = true)
        assertTrue(showSessionRepeat(ui()))
        assertTrue(showSessionRepeat(pending))
        assertTrue(showSessionRepeat(pending.copy(trackKey = "next", repeatMode = "track")))
        assertTrue(pending.transportDisabled)
        assertFalse(widgetCanCycleRepeat(pending))
        assertFalse(showSessionRepeat(pending.copy(superseded = true)))
        assertFalse(showSessionRepeat(ui(payload = state(available = false))))
        assertFalse(showSessionRepeat(ui(payload = state().copy(capabilities = Capabilities(repeat = false)))))
        val playing = widgetSnapshotOf(ui())
        assertTrue(playing.authenticated)
        assertEquals("Song", playing.title)
        assertEquals("Artist", playing.artist)
        assertEquals("Playing", playing.statusText)
        assertEquals("live", playing.statusTone)
        assertTrue(playing.canTogglePlay)
        assertTrue(playing.repeatAvailable)
        assertEquals("context", playing.repeatMode)
        assertTrue(playing.likeAvailable)
        assertFalse(playing.liked)
        assertEquals("server", playing.likeSource)
        assertEquals("https://images.example/cover.jpg", playing.artworkUrl)

        val paused = widgetSnapshotOf(ui(payload = state(playing = false)))
        assertEquals("Paused", paused.statusText)
        assertEquals("paused", paused.statusTone)
        assertFalse(paused.playing)
        assertTrue(paused.canTogglePlay)
        assertTrue(paused.repeatAvailable)

        val disconnected = widgetSnapshotOf(
            ui(payload = state(available = false, connection = "disconnected", playback = "unavailable")),
        )
        assertEquals("Disconnected", disconnected.statusText)
        assertEquals("muted", disconnected.statusTone)
        assertFalse(disconnected.canTogglePlay)
        assertFalse(disconnected.repeatAvailable)
        assertFalse(disconnected.likeAvailable)

        val failed = widgetSnapshotOf(
            ui(
                like = TrackLikeState(
                    uri = trackUri,
                    liked = true,
                    source = LikeSource.Server,
                    failed = true,
                ),
            ),
        )
        assertFalse(failed.liked)
        assertFalse(failed.likeAvailable)
        assertEquals("none", failed.likeSource)

        val loading = widgetSnapshotOf(
            ui(
                like = TrackLikeState(
                    uri = trackUri,
                    liked = true,
                    source = LikeSource.Server,
                    loading = true,
                ),
            ),
        )
        assertFalse(loading.liked)
        assertFalse(loading.likeAvailable)
        assertEquals("none", loading.likeSource)

        val disabledRepeat = widgetSnapshotOf(
            ui(
                payload = state().copy(
                    capabilities = Capabilities(
                        play = true,
                        pause = true,
                        next = true,
                        previous = true,
                        seek = true,
                        volume = true,
                        repeat = false,
                    ),
                ),
            ),
        )
        assertFalse(disabledRepeat.repeatAvailable)

        val signedOut = widgetSnapshotOf(ui(auth = AuthState.Login, payload = null))
        assertEquals("Sign in to control", signedOut.statusText)
        assertEquals("Remote Audio", signedOut.title)
        assertFalse(signedOut.authenticated)
        assertFalse(signedOut.canTogglePlay)
        assertFalse(signedOut.repeatAvailable)
        assertFalse(signedOut.likeAvailable)

        val stopped = widgetSnapshotOf(
            ui(
                payload = state(playing = false, playback = "stopped").copy(
                    lifecycle = LifecycleStatus(state = "stopped"),
                ),
            ),
        )
        assertEquals("Spotify stopped", stopped.statusText)
        assertTrue(stopped.canTogglePlay)

        val starting = widgetSnapshotOf(
            ui(
                payload = state(playing = false, playback = "starting").copy(
                    lifecycle = LifecycleStatus(state = "starting"),
                ),
            ),
        )
        assertEquals("Starting Spotify\u2026", starting.statusText)
        assertEquals("warning", starting.statusTone)
        assertFalse(starting.canTogglePlay)
    }

    @Test
    fun widgetSnapshotSerializationIsBoundedAndOmitsSecrets() {
        val snapshot = WidgetSnapshot(
            authenticated = true,
            title = "Song",
            artist = "Artist",
            artworkUrl = "http://insecure.example/cover.jpg",
            trackKey = trackUri,
            trackUri = "not-a-track-uri",
            statusText = "Playing",
            statusTone = "unexpected",
            repeatMode = "bogus",
            liked = true,
            likeAvailable = true,
            likeSource = "local",
        ).sanitized()
        assertEquals("", snapshot.artworkUrl)
        assertEquals("", snapshot.trackUri)
        assertEquals("muted", snapshot.statusTone)
        assertEquals("none", snapshot.repeatMode)
        assertEquals("none", snapshot.likeSource)
        assertFalse(snapshot.liked)
        assertFalse(snapshot.likeAvailable)
        assertEquals("", safeArtworkUrl("https://user:pass@images.example/cover.jpg"))
        assertEquals("", safeArtworkUrl("https://images.example/cover.jpg with space"))
        assertEquals(
            "https://images.example/cover.jpg",
            safeArtworkUrl("https://images.example/cover.jpg"),
        )

        val encoded = encodeWidgetSnapshot(snapshot.copy(artworkUrl = "https://images.example/cover.jpg"))
        assertFalse(encoded.contains("secret-token"))
        assertFalse(encoded.contains("cookie"))
        assertFalse(encoded.contains("serverUrl"))
        val decoded = decodeWidgetSnapshot(encoded)
        assertEquals("Song", decoded?.title)
        assertEquals("https://images.example/cover.jpg", decoded?.artworkUrl)
        assertNull(decodeWidgetSnapshot("not-json"))
        assertEquals("Remote Audio", decodeWidgetSnapshot("{}")?.title)
        assertNull(decodeWidgetSnapshot("x".repeat(20_000)))

        val legacyLocal = decodeWidgetSnapshot(
            """{"title":"Old","trackUri":"$trackUri","liked":true,"likeAvailable":true,"likeSource":"local","localLikeNote":"Local favorite"}""",
        )
        assertNotNull(legacyLocal)
        assertEquals("none", legacyLocal?.likeSource)
        assertFalse(legacyLocal?.liked ?: true)
        assertFalse(legacyLocal?.likeAvailable ?: true)
    }

    @Test
    fun widgetActionConstantsAreNamespacedAndSeparatedFromMedia3Commands() {
        val values = setOf(
            WidgetAction.OPEN_NOW_PLAYING,
            WidgetAction.PLAY_PAUSE,
            WidgetAction.LIKE,
            WidgetAction.REPEAT,
            PlaybackCustomActions.ACTION_LIKE,
            PlaybackCustomActions.ACTION_LIKE_INERT,
            PlaybackCustomActions.ACTION_REPEAT,
        )
        assertEquals(7, values.size)
        assertTrue(values.all { it.startsWith("dev.remoteaudio.control.") })
        assertTrue(WidgetAction.OPEN_NOW_PLAYING !in WidgetAction.receiverActions)
        assertEquals(
            setOf(WidgetAction.PLAY_PAUSE, WidgetAction.LIKE, WidgetAction.REPEAT),
            WidgetAction.receiverActions,
        )
    }
}

package dev.remoteaudio.control.ui

import dev.remoteaudio.control.data.DiscoveryStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeUiTest {
    private fun notice(
        playback: String = "ready",
        lifecycle: String = "ready",
        loginRequired: Boolean = false,
        busy: Boolean = false,
        lifecycleBusy: Boolean = false,
        homeBusy: Boolean = false,
        refreshing: Boolean = false,
        available: Boolean = true,
        status: DiscoveryStatus? = null,
    ) = resolveHomeNotice(
        playback = playback,
        lifecycle = lifecycle,
        loginRequired = loginRequired,
        busy = busy,
        lifecycleBusy = lifecycleBusy,
        homeBusy = homeBusy,
        refreshing = refreshing,
        available = available,
        status = status,
    )

    @Test
    fun staleStatusesDoNotHideStartSpotifyOrLogin() {
        val start = notice(
            playback = "stopped",
            lifecycle = "stopped",
            status = DiscoveryStatus("Sign in to Spotify to load your library."),
        )
        assertEquals("Start Spotify to load your music.", start?.text)
        assertTrue(start?.showStartSpotify == true)
        assertTrue(start?.startEnabled == true)
        assertFalse(start?.showRetry == true)

        val login = notice(
            playback = "login_required",
            loginRequired = true,
            status = DiscoveryStatus("Home failed: offline", isError = true),
        )
        assertEquals("Sign in to Spotify to load your library.", login?.text)
        assertFalse(login?.isError == true)
        assertFalse(login?.showStartSpotify == true)
        assertFalse(login?.showRetry == true)
    }

    @Test
    fun startActionHonorsBusyAndLifecycleGuards() {
        assertEquals(false, notice(playback = "stopped", lifecycle = "stopped", busy = true)?.startEnabled)
        assertEquals(false, notice(playback = "failed", lifecycle = "failed", lifecycleBusy = true)?.startEnabled)
        assertTrue(notice(playback = "stopped", lifecycle = "stopped")?.startEnabled == true)

        val starting = notice(playback = "starting", lifecycle = "starting", status = DiscoveryStatus("Home failed", isError = true))
        assertEquals("Spotify is starting\u2026", starting?.text)
        assertFalse(starting?.showStartSpotify == true)
        val stopping = notice(playback = "stopping", lifecycle = "stopping")
        assertEquals("Spotify is stopping\u2026", stopping?.text)
        assertFalse(stopping?.showStartSpotify == true)
    }

    @Test
    fun staleLifecycleStatusDoesNotSurviveReadyLifecycle() {
        assertNull(notice(status = DiscoveryStatus("Start Spotify to load your music.")))
        assertNull(notice(status = DiscoveryStatus("Sign in to Spotify to load your library.")))
        assertNull(notice(status = DiscoveryStatus("Spotify is starting\u2026")))
        assertNull(notice(status = DiscoveryStatus("Spotify is stopping\u2026")))
    }

    @Test
    fun unavailableEmptyHomeHasFallbackAndNoDuplicateLoadingDuringRefresh() {
        val idle = notice(available = false, playback = "unavailable", lifecycle = "unavailable")
        assertEquals("Discovery is unavailable. Basic playback still works.", idle?.text)
        assertTrue(idle?.isError == true)
        assertTrue(idle?.showRetry == true)

        val loadingWhilePull = notice(
            available = false,
            playback = "unavailable",
            lifecycle = "unavailable",
            homeBusy = true,
            refreshing = true,
            status = DiscoveryStatus("Loading your music\u2026"),
        )
        assertNull(loadingWhilePull)

        val connectingWhilePull = notice(
            available = false,
            playback = "unavailable",
            lifecycle = "unavailable",
            refreshing = true,
            status = DiscoveryStatus("Connecting\u2026"),
        )
        assertNull(connectingWhilePull)

        val loadingWithoutPull = notice(
            available = false,
            homeBusy = true,
            status = DiscoveryStatus("Loading your music\u2026"),
        )
        assertNull(loadingWithoutPull)

        val errorDuringRefresh = notice(
            available = false,
            refreshing = true,
            status = DiscoveryStatus("Discovery is unavailable. Basic playback still works.", isError = true),
        )
        assertEquals("Discovery is unavailable. Basic playback still works.", errorDuringRefresh?.text)
        assertTrue(errorDuringRefresh?.showRetry == true)
    }

    @Test
    fun readyDiscoveryErrorKeepsRetry() {
        val error = notice(status = DiscoveryStatus("Home failed: offline", isError = true))
        assertEquals("Home failed: offline", error?.text)
        assertTrue(error?.showRetry == true)
        assertFalse(error?.showStartSpotify == true)
    }
}

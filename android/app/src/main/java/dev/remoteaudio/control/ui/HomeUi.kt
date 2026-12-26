package dev.remoteaudio.control.ui

import dev.remoteaudio.control.data.DiscoveryStatus

internal data class HomeNotice(
    val text: String,
    val isError: Boolean = false,
    val showStartSpotify: Boolean = false,
    val startEnabled: Boolean = true,
    val showRetry: Boolean = false,
)

private val STALE_LIFECYCLE_STATUS =
    Regex("^(Start Spotify to load|Sign in to Spotify to load|Spotify is starting|Spotify is stopping)")

/**
 * Resolve Home's compact notice from authoritative playback/lifecycle state.
 * Stored discovery statuses are only used for ready/unavailable lifecycle so
 * stale text cannot hide the current Start Spotify or sign-in state, and
 * refresh loading is left to the pull indicator instead of duplicated.
 */
internal fun resolveHomeNotice(
    playback: String,
    lifecycle: String,
    loginRequired: Boolean,
    busy: Boolean,
    lifecycleBusy: Boolean,
    homeBusy: Boolean,
    refreshing: Boolean,
    available: Boolean,
    status: DiscoveryStatus?,
): HomeNotice? {
    if (loginRequired) {
        return HomeNotice("Sign in to Spotify to load your library.")
    }
    if (lifecycle == "starting" || playback == "starting") {
        return HomeNotice("Spotify is starting\u2026")
    }
    if (lifecycle == "stopping" || playback == "stopping") {
        return HomeNotice("Spotify is stopping\u2026")
    }
    val canStart = lifecycle == "stopped" || lifecycle == "failed" ||
        (lifecycle == "unavailable" && (playback == "stopped" || playback == "failed"))
    if (canStart) {
        return HomeNotice(
            text = "Start Spotify to load your music.",
            showStartSpotify = true,
            startEnabled = !busy && !lifecycleBusy,
        )
    }
    val stored = status?.takeIf { it.text.isNotBlank() }?.takeUnless { item ->
        !item.isError && (
            homeBusy ||
                (refreshing &&
                    (item.text.startsWith("Loading") || item.text.startsWith("Connecting")))
            )
    }
    val usable = stored?.takeUnless { STALE_LIFECYCLE_STATUS.containsMatchIn(it.text) }
    if (usable != null) {
        return HomeNotice(
            text = usable.text,
            isError = usable.isError,
            showRetry = usable.isError,
        )
    }
    if (!available && !homeBusy && !refreshing) {
        return HomeNotice(
            text = "Discovery is unavailable. Basic playback still works.",
            isError = true,
            showRetry = true,
        )
    }
    return null
}

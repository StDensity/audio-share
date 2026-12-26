package dev.remoteaudio.control.data

/** Media3 custom session command actions and extras shared with widget actions. */
object PlaybackCustomActions {
    const val ACTION_LIKE = "dev.remoteaudio.control.action.LIKE"
    const val ACTION_LIKE_INERT = "dev.remoteaudio.control.action.LIKE_INERT"
    const val ACTION_REPEAT = "dev.remoteaudio.control.action.REPEAT"

    /** Session commands granted to trusted controllers, including notification/System UI. */
    val trustedSessionActions: Set<String> = setOf(
        ACTION_LIKE,
        ACTION_LIKE_INERT,
        ACTION_REPEAT,
    )

    const val EXTRA_TRACK_KEY = "dev.remoteaudio.control.extra.TRACK_KEY"
    const val EXTRA_TRACK_URI = "dev.remoteaudio.control.extra.TRACK_URI"
    const val EXTRA_LIKED = "dev.remoteaudio.control.extra.LIKED"
    const val EXTRA_REPEAT_MODE = "dev.remoteaudio.control.extra.REPEAT_MODE"
}

/** Widget actions are explicit receiver actions, never transport credentials. */
object WidgetAction {
    const val OPEN_NOW_PLAYING = "dev.remoteaudio.control.widget.OPEN_NOW_PLAYING"
    const val PLAY_PAUSE = "dev.remoteaudio.control.widget.PLAY_PAUSE"
    const val LIKE = "dev.remoteaudio.control.widget.LIKE"
    const val REPEAT = "dev.remoteaudio.control.widget.REPEAT"

    const val EXTRA_TRACK_KEY = "dev.remoteaudio.control.widget.extra.TRACK_KEY"
    const val EXTRA_URI = "dev.remoteaudio.control.widget.extra.URI"
    const val EXTRA_LIKED = "dev.remoteaudio.control.widget.extra.LIKED"
    const val EXTRA_REPEAT_MODE = "dev.remoteaudio.control.widget.extra.REPEAT_MODE"
    const val EXTRA_PLAYING = "dev.remoteaudio.control.widget.extra.PLAYING"

    val receiverActions: Set<String> = setOf(PLAY_PAUSE, LIKE, REPEAT)
}

fun widgetCanTogglePlay(ui: AppUiState): Boolean {
    if (ui.auth != AuthState.Main || ui.superseded) return false
    if (ui.busy || ui.lifecycleBusy) return false
    val lifecycle = ui.lifecycleState
    if (lifecycle == "starting" || lifecycle == "stopping") return false
    if (ui.canStartLifecycle) return true
    return !ui.playDisabled
}

fun widgetCanCycleRepeat(ui: AppUiState): Boolean =
    !ui.busy && showSessionRepeat(ui)

// Keep Media3's action list stable while a command is in flight.
// ControlController.cycleRepeat still checks busy and the expected mode.
fun showSessionRepeat(ui: AppUiState): Boolean =
    ui.auth == AuthState.Main &&
        !ui.superseded &&
        !ui.transportUnavailable &&
        ui.capabilities.repeat == true

fun widgetCanToggleLike(ui: AppUiState): Boolean {
    if (ui.auth != AuthState.Main) return false
    val state = ui.state ?: return false
    if (ui.loginRequired || state.available != true || state.connection != "connected") return false
    val uri = spotifyTrackUri(ui.displayedTrack ?: ui.state?.track) ?: return false
    val like = ui.like
    return like.ready && like.uri == uri && !like.busy && !like.loading && !like.failed
}

/**
 * Stable Media3 notification heart slot.
 *
 * The slot stays present while the current track is changing/loading/mutating,
 * or while metadata is briefly unavailable. Only an exact same-track server
 * confirmation may fill the heart or carry a mutating command; every other
 * state uses an enabled inert command (Media3 omits disabled custom buttons
 * from the notification) so a pending/stale tap can never mutate a track.
 */
data class SessionLikeButton(
    val filled: Boolean,
    val label: String,
    val commandAction: String,
    val actionable: Boolean,
    val trackKey: String? = null,
    val uri: String? = null,
    val liked: Boolean? = null,
)

fun sessionLikeButtonOf(ui: AppUiState): SessionLikeButton? {
    if (ui.auth != AuthState.Main) return null
    val like = ui.like
    val uri = spotifyTrackUri(ui.displayedTrack)
    val sameTrack = uri != null && like.uri == uri
    if (sameTrack && like.ready) {
        return SessionLikeButton(
            filled = like.liked,
            label = if (like.liked) "Unlike" else "Like",
            commandAction = PlaybackCustomActions.ACTION_LIKE,
            actionable = true,
            trackKey = ui.trackKey,
            uri = uri,
            liked = like.liked,
        )
    }
    val label = when {
        sameTrack && like.busy -> "Updating favorite\u2026"
        sameTrack && like.failed -> "Favorite unavailable"
        else -> "Checking favorite\u2026"
    }
    return SessionLikeButton(
        filled = false,
        label = label,
        commandAction = PlaybackCustomActions.ACTION_LIKE_INERT,
        actionable = false,
    )
}

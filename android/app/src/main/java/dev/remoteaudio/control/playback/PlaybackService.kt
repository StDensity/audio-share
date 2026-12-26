package dev.remoteaudio.control.playback

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.SilenceMediaSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionCommands
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import dev.remoteaudio.control.MainActivity
import dev.remoteaudio.control.RemoteAudioApplication
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.PlaybackCustomActions
import dev.remoteaudio.control.data.PlaybackEngine
import dev.remoteaudio.control.data.WebRtcRtpStats
import dev.remoteaudio.control.data.sessionLikeButtonOf
import dev.remoteaudio.control.data.showSessionRepeat
import dev.remoteaudio.control.data.spotifyTrackUri
import dev.remoteaudio.control.data.usesWebRtc
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import okhttp3.Call
import java.io.IOException

/**
 * Background Media3 session service owned by the app process.
 *
 * ExoPlayer performs authenticated Ogg/Opus streaming through the shared
 * OkHttp cookie jar. A ForwardingPlayer intercepts transport, next/previous
 * and seek commands from the lock screen, Bluetooth and notification so they
 * are sent to the control server (the stream itself is live and unseekable).
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService(), PlaybackEngine {
    private lateinit var controller: ControlController
    private var exoPlayer: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private var systemPlayer: SystemPlayer? = null
    private val sessionScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var customButtonsJob: Job? = null
    private var lastCustomSignature: String? = null
    private var webRtcSession: AndroidWebRtcSession? = null
    private var webRtcMode: Boolean = false
    private var carrierErrorReported = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private val audioManager: AudioManager? by lazy { getSystemService(AudioManager::class.java) }
    private var audioFocusRequest: AudioFocusRequest? = null
    private var hasAudioFocus: Boolean = false
    private var noisyReceiverRegistered: Boolean = false
    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        if (focusChange <= 0) {
            mainHandler.post { pauseForAudioInterruption() }
        }
    }
    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                mainHandler.post { pauseForAudioInterruption() }
            }
        }
    }

    private val sessionCallback = object : MediaSession.Callback {
        override fun onConnect(
            session: MediaSession,
            controllerInfo: MediaSession.ControllerInfo,
        ): MediaSession.ConnectionResult {
            val builder = SessionCommands.Builder()
                .addSessionCommands(MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.commands)
            if (isTrustedForCustomCommands(controllerInfo)) {
                PlaybackCustomActions.trustedSessionActions.forEach { action ->
                    builder.add(SessionCommand(action, Bundle.EMPTY))
                }
            }
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(builder.build())
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession,
            controllerInfo: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle,
        ): ListenableFuture<SessionResult> {
            if (!isTrustedForCustomCommands(controllerInfo)) {
                return Futures.immediateFuture(
                    SessionResult(SessionError.ERROR_PERMISSION_DENIED),
                )
            }
            // Media3 notification actions arrive via customCommand.customExtras;
            // legacy lockscreen custom actions arrive in args. Both are only
            // stale-state guards validated by the controller.
            val extras = Bundle(customCommand.customExtras).apply { putAll(args) }
            val result = when (customCommand.customAction) {
                PlaybackCustomActions.ACTION_LIKE -> {
                    val trackKey = extras.getString(PlaybackCustomActions.EXTRA_TRACK_KEY)
                    val uri = extras.getString(PlaybackCustomActions.EXTRA_TRACK_URI)
                    if (trackKey == null || uri == null ||
                        !extras.containsKey(PlaybackCustomActions.EXTRA_LIKED)
                    ) {
                        SessionResult.RESULT_ERROR_BAD_VALUE
                    } else {
                        val liked = extras.getBoolean(PlaybackCustomActions.EXTRA_LIKED, false)
                        val accepted = controller.toggleLike(
                            expectedTrackKey = trackKey,
                            expectedUri = uri,
                            expectedLiked = liked,
                        )
                        if (accepted) SessionResult.RESULT_SUCCESS
                        else SessionResult.RESULT_ERROR_INVALID_STATE
                    }
                }
                PlaybackCustomActions.ACTION_LIKE_INERT -> {
                    // Pending/unknown heart slots stay enabled so Media3 keeps
                    // them visible, but taps are deliberately inert.
                    SessionResult.RESULT_SUCCESS
                }
                PlaybackCustomActions.ACTION_REPEAT -> {
                    val mode = extras.getString(PlaybackCustomActions.EXTRA_REPEAT_MODE)
                    if (mode == null) {
                        SessionResult.RESULT_ERROR_BAD_VALUE
                    } else {
                        val accepted = controller.cycleRepeat(expectedMode = mode)
                        if (accepted) SessionResult.RESULT_SUCCESS
                        else SessionResult.RESULT_ERROR_INVALID_STATE
                    }
                }
                else -> SessionResult.RESULT_ERROR_NOT_SUPPORTED
            }
            return Futures.immediateFuture(SessionResult(result))
        }
    }

    override fun onCreate() {
        super.onCreate()
        controller = (application as RemoteAudioApplication).controller
        // Warm the native factory early only when the saved preference may use
        // WebRTC (Auto or explicit WebRTC); HTTP only never loads it.
        if (controller.ui.value.transportPreference.usesWebRtc()) {
            AndroidWebRtcRuntime.warmUp(this)
        }

        // Resolve the OkHttp client per request so a new server/login updates
        // the cookie jar and Origin header without recreating the player.
        val callFactory = Call.Factory { request -> controller.streamingClient().newCall(request) }
        val httpFactory = OkHttpDataSource.Factory(callFactory)
        val dataSourceFactory = DefaultDataSource.Factory(this, httpFactory)
        val mediaSourceFactory = DefaultMediaSourceFactory(this)
            .setDataSourceFactory(dataSourceFactory)
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(1500, 4000, 300, 600)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()

        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(mediaSourceFactory)
            .setLoadControl(loadControl)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        exoPlayer = player

        val wrapper = SystemPlayer(player, controller)
        systemPlayer = wrapper

        player.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                // In WebRTC mode the silent ExoPlayer carrier only keeps the
                // Media3 session/notification/timeline alive; "live" is driven
                // by the WebRTC connection callback, not this silent player.
                if (isPlaying && !webRtcMode) {
                    controller.onEnginePlaying()
                    if (dev.remoteaudio.control.BuildConfig.DEBUG) {
                        mediaSession?.let { session ->
                            val platform = android.media.session.MediaController(this@PlaybackService, session.platformToken)
                            val length = platform.metadata?.getLong(android.media.MediaMetadata.METADATA_KEY_DURATION)
                            android.util.Log.d("AudioShareTimeline", "platformDurationMs=$length trackDurationMs=${controller.ui.value.durationMs}")
                        }
                    }
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (webRtcMode) return
                if (playbackState == Player.STATE_ENDED) {
                    controller.onEngineEnded()
                } else if (playbackState == Player.STATE_IDLE) {
                    player.playerError?.let { controller.onEngineError(it.errorCodeName) }
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (webRtcMode) {
                    reportCarrierErrorOnce()
                } else {
                    controller.onEngineError(error.errorCodeName)
                }
            }
        })

        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val session = MediaSession.Builder(this, wrapper)
            .setSessionActivity(openApp)
            .setCallback(sessionCallback)
            .build()

        mediaSession = session
        // The app binds directly and drives ExoPlayer without a MediaController.
        // Register now so notification updates do not depend on onGetSession.
        addSession(session)
        controller.attachPlaybackEngine(this)
        customButtonsJob = sessionScope.launch {
            controller.ui.collect {
                controller.ensureCurrentLikeKnown()
                updateSessionCustomButtons(controller.ui.value)
            }
        }
        controller.ensureCurrentLikeKnown()
        updateSessionCustomButtons(controller.ui.value)
    }

    private fun isTrustedForCustomCommands(controllerInfo: MediaSession.ControllerInfo): Boolean =
        controllerInfo.packageName == this.packageName || controllerInfo.isTrusted

    private fun customButtonSignature(ui: AppUiState): String {
        val uri = spotifyTrackUri(ui.displayedTrack).orEmpty()
        val like = ui.like
        val likeButton = sessionLikeButtonOf(ui)
        return listOf(
            ui.auth.name,
            ui.trackKey,
            uri,
            like.uri,
            like.ready.toString(),
            like.liked.toString(),
            like.loading.toString(),
            like.busy.toString(),
            like.failed.toString(),
            like.source.name,
            likeButton?.filled.toString(),
            likeButton?.actionable.toString(),
            likeButton?.label.orEmpty(),
            likeButton?.commandAction.orEmpty(),
            ui.repeatMode,
            showSessionRepeat(ui).toString(),
        ).joinToString("|")
    }

    private fun buildCustomButtons(ui: AppUiState): List<CommandButton> {
        if (ui.auth != AuthState.Main) return emptyList()
        val buttons = mutableListOf<CommandButton>()
        val likeButton = sessionLikeButtonOf(ui)
        if (likeButton != null) {
            val command = if (likeButton.actionable) {
                val extras = Bundle().apply {
                    putString(PlaybackCustomActions.EXTRA_TRACK_KEY, likeButton.trackKey)
                    putString(PlaybackCustomActions.EXTRA_TRACK_URI, likeButton.uri)
                    putBoolean(PlaybackCustomActions.EXTRA_LIKED, likeButton.liked == true)
                }
                SessionCommand(likeButton.commandAction, extras)
            } else {
                SessionCommand(likeButton.commandAction, Bundle.EMPTY)
            }
            // Keep the button enabled even while pending/unknown: Media3's
            // DefaultMediaNotificationProvider omits disabled custom buttons.
            buttons += CommandButton.Builder(
                if (likeButton.filled) CommandButton.ICON_HEART_FILLED
                else CommandButton.ICON_HEART_UNFILLED,
            )
                .setDisplayName(likeButton.label)
                .setSessionCommand(command)
                .setSlots(CommandButton.SLOT_OVERFLOW)
                .build()
        }
        if (showSessionRepeat(ui)) {
            val mode = when (ui.repeatMode) {
                "context", "track" -> ui.repeatMode
                else -> "none"
            }
            val icon = when (mode) {
                "context" -> CommandButton.ICON_REPEAT_ALL
                "track" -> CommandButton.ICON_REPEAT_ONE
                else -> CommandButton.ICON_REPEAT_OFF
            }
            val label = when (mode) {
                "context" -> "Repeat all"
                "track" -> "Repeat one"
                else -> "Repeat off"
            }
            val extras = Bundle().apply {
                putString(PlaybackCustomActions.EXTRA_TRACK_KEY, ui.trackKey)
                putString(PlaybackCustomActions.EXTRA_REPEAT_MODE, mode)
            }
            buttons += CommandButton.Builder(icon)
                .setDisplayName(label)
                .setSessionCommand(
                    SessionCommand(PlaybackCustomActions.ACTION_REPEAT, extras),
                )
                .setSlots(CommandButton.SLOT_OVERFLOW)
                .build()
        }
        return buttons
    }

    private fun updateSessionCustomButtons(ui: AppUiState) {
        val session = mediaSession ?: return
        val signature = customButtonSignature(ui)
        if (signature == lastCustomSignature) return
        lastCustomSignature = signature
        // Dynamic preferences update both the Media3 notification actions and
        // the legacy PlaybackStateCompat custom actions used by lockscreen/system UI.
        session.setMediaButtonPreferences(buildCustomButtons(ui))
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

    override fun onDestroy() {
        customButtonsJob?.cancel()
        customButtonsJob = null
        sessionScope.cancel()
        lastCustomSignature = null
        controller.attachPlaybackEngine(null)
        releaseAudioFocus()
        mainHandler.removeCallbacksAndMessages(null)
        stopWebRtcSessionOnly()
        webRtcMode = false
        carrierErrorReported = false
        mediaSession?.release()
        mediaSession = null
        systemPlayer = null
        exoPlayer?.release()
        exoPlayer = null
        super.onDestroy()
    }

    private fun buildMetadata(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
    ): MediaMetadata {
        val metadataBuilder = MediaMetadata.Builder()
            .setTitle(title)
            .setArtist(artist.ifBlank { null })
            .setAlbumTitle(album.ifBlank { null })
        durationMs.takeIf { it > 0L }?.let { metadataBuilder.setDurationMs(it) }
        if (artworkUrl.isNotBlank()) {
            runCatching { metadataBuilder.setArtworkUri(Uri.parse(artworkUrl)) }
        }
        return metadataBuilder.build()
    }

    private fun stopWebRtcSessionOnly() {
        val session = webRtcSession
        webRtcSession = null
        session?.dispose()
    }

    private fun mediaAudioAttributes(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
        .build()

    private fun ensureAudioFocus(): Boolean {
        if (hasAudioFocus) return true
        val manager = audioManager ?: return false
        val request = audioFocusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(mediaAudioAttributes())
            .setOnAudioFocusChangeListener(audioFocusListener, mainHandler)
            .setWillPauseWhenDucked(true)
            .build()
            .also { audioFocusRequest = it }
        val granted = try {
            manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        } catch (_: Throwable) {
            false
        }
        hasAudioFocus = granted
        if (granted) registerNoisyReceiver()
        return granted
    }

    private fun registerNoisyReceiver() {
        if (noisyReceiverRegistered) return
        try {
            ContextCompat.registerReceiver(
                this,
                noisyReceiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            noisyReceiverRegistered = true
        } catch (_: Throwable) {
            noisyReceiverRegistered = false
        }
    }

    private fun releaseAudioFocus() {
        val manager = audioManager
        val request = audioFocusRequest
        if (hasAudioFocus && manager != null && request != null) {
            runCatching { manager.abandonAudioFocusRequest(request) }
        }
        hasAudioFocus = false
        if (noisyReceiverRegistered) {
            runCatching { unregisterReceiver(noisyReceiver) }
            noisyReceiverRegistered = false
        }
    }

    private fun pauseForAudioInterruption() {
        // Stop actual RTC output immediately, even if the controller is between
        // transport commands; the silent carrier alone is not enough.
        webRtcSession?.setPlayout(false)
        exoPlayer?.pause()
        releaseAudioFocus()
        controller.onSystemPause()
    }

    private fun reportCarrierErrorOnce() {
        if (carrierErrorReported || !webRtcMode) return
        carrierErrorReported = true
        controller.onEngineError("webrtc carrier error")
    }

    private fun buildSilentItem(metadata: MediaMetadata): MediaItem =
        MediaItem.Builder()
            .setMediaId(SILENT_MEDIA_ID)
            .setUri(Uri.EMPTY)
            .setMimeType(MimeTypes.AUDIO_RAW)
            .setMediaMetadata(metadata)
            .build()

    private fun startSilentCarrier(metadata: MediaMetadata) {
        val player = exoPlayer ?: return
        val item = buildSilentItem(metadata)
        val source = SilenceMediaSource(SILENT_WEBRTC_DURATION_US).apply {
            updateMediaItem(item)
        }
        player.setMediaSource(source)
        player.prepare()
        player.playWhenReady = true
    }

    override fun playStream(
        url: String,
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
    ) {
        stopWebRtcSessionOnly()
        webRtcMode = false
        carrierErrorReported = false
        val player = exoPlayer
        if (!ensureAudioFocus()) {
            player?.pause()
            mainHandler.post { controller.onEngineError("audio focus unavailable") }
            return
        }
        if (player == null) return
        val metadata = buildMetadata(
            title = title,
            artist = artist,
            album = album,
            artworkUrl = artworkUrl,
            durationMs = controller.ui.value.durationMs,
        )
        val item = MediaItem.Builder()
            .setUri(url)
            .setMediaId(title)
            .setMediaMetadata(metadata)
            .build()
        player.setMediaItem(item)
        player.prepare()
        player.playWhenReady = true
    }

    override fun pauseLocal() {
        val player = exoPlayer
        if (webRtcMode && webRtcSession != null) {
            webRtcSession?.setPlayout(false)
            player?.pause()
            releaseAudioFocus()
            return
        }
        player?.pause()
        releaseAudioFocus()
    }

    override fun stopLocal() {
        stopWebRtcSessionOnly()
        webRtcMode = false
        carrierErrorReported = false
        releaseAudioFocus()
        val player = exoPlayer ?: return
        player.stop()
        player.clearMediaItems()
    }

    override fun supportsWebRtc(): Boolean = true

    override fun warmUpWebRtc() {
        AndroidWebRtcRuntime.warmUp(this)
    }

    override fun prepareWebRtcOffer(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
        callback: (Result<String>) -> Unit,
    ) {
        AndroidWebRtcRuntime.warmUp(this)
        // Never create or unmute RTC audio before audio focus is granted.
        if (!ensureAudioFocus()) {
            callback(Result.failure(IOException("WebRTC audio focus unavailable")))
            return
        }
        stopWebRtcSessionOnly()
        webRtcMode = true
        carrierErrorReported = false
        startSilentCarrier(buildMetadata(title, artist, album, artworkUrl, durationMs))
        var sessionRef: AndroidWebRtcSession? = null
        val session = AndroidWebRtcSession(
            context = this,
            listener = object : AndroidWebRtcSession.Listener {
                override fun onConnected() {
                    mainHandler.post {
                        if (webRtcMode && webRtcSession === sessionRef) {
                            controller.onEnginePlaying()
                        }
                    }
                }

                override fun onError() {
                    mainHandler.post {
                        if (webRtcMode && webRtcSession === sessionRef) {
                            controller.onEngineError("webrtc")
                        }
                    }
                }

                override fun onStats(stats: WebRtcRtpStats) {
                    mainHandler.post {
                        if (webRtcMode && webRtcSession === sessionRef) {
                            controller.onWebRtcStats(stats)
                        }
                    }
                }
            },
        )
        sessionRef = session
        webRtcSession = session
        session.createOffer { result ->
            mainHandler.post {
                if (webRtcMode && webRtcSession === session) {
                    callback(result)
                }
            }
        }
    }

    override fun setWebRtcAnswer(sdp: String, callback: (Result<Unit>) -> Unit) {
        val session = webRtcSession
        if (!webRtcMode || session == null) {
            callback(Result.failure(IllegalStateException("WebRTC unavailable")))
            return
        }
        session.setAnswer(sdp) { result ->
            mainHandler.post {
                if (webRtcMode && webRtcSession === session) {
                    callback(result)
                }
            }
        }
    }

    override fun resumeWebRtc(): Boolean {
        if (!webRtcMode) return false
        val session = webRtcSession ?: return false
        if (!session.canResume()) return false
        if (!ensureAudioFocus()) return false
        session.setPlayout(true)
        exoPlayer?.playWhenReady = true
        return true
    }

    override fun updateWebRtcMetadata(
        title: String,
        artist: String,
        album: String,
        artworkUrl: String,
        durationMs: Long,
    ) {
        if (!webRtcMode) return
        val player = exoPlayer ?: return
        val metadata = buildMetadata(title, artist, album, artworkUrl, durationMs)
        if (player.mediaItemCount > 0) {
            val item = buildSilentItem(metadata)
            if (runCatching { player.replaceMediaItem(0, item) }.isFailure) {
                reportCarrierErrorOnce()
            }
        } else {
            startSilentCarrier(metadata)
        }
    }

    override fun stopWebRtc() {
        stopWebRtcSessionOnly()
        if (webRtcMode) {
            webRtcMode = false
            exoPlayer?.stop()
            exoPlayer?.clearMediaItems()
        }
        carrierErrorReported = false
        releaseAudioFocus()
    }

    /**
     * Player wrapper handed to MediaSession. It advertises transport commands
     * even while the live HTTP stream has no seekable timeline, and forwards
     * every user/system transport action to the server-backed controller.
     */
    private class SystemPlayer(
        private val delegate: ExoPlayer,
        private val controller: ControlController,
    ) : ForwardingPlayer(delegate) {
        override fun getAvailableCommands(): Player.Commands {
            return super.getAvailableCommands().buildUpon()
                .addAll(
                    Player.COMMAND_PLAY_PAUSE,
                    Player.COMMAND_STOP,
                    Player.COMMAND_SEEK_TO_NEXT,
                    Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                    Player.COMMAND_SEEK_TO_PREVIOUS,
                    Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                    Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
                    Player.COMMAND_SEEK_TO_MEDIA_ITEM,
                )
                .build()
        }

        override fun play() {
            controller.onSystemPlay()
        }

        override fun pause() {
            controller.onSystemPause()
        }

        override fun setPlayWhenReady(playWhenReady: Boolean) {
            if (playWhenReady) controller.onSystemPlay() else controller.onSystemPause()
        }

        override fun stop() {
            controller.onSystemPause()
        }

        override fun seekTo(positionMs: Long) {
            controller.seekTo(positionMs)
        }

        override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
            controller.seekTo(positionMs)
        }

        override fun seekToNext() {
            controller.nextTrack()
        }

        override fun seekToNextMediaItem() {
            controller.nextTrack()
        }

        override fun seekToPrevious() {
            controller.previousTrack()
        }

        override fun seekToPreviousMediaItem() {
            controller.previousTrack()
        }

        override fun seekBack() {
            controller.seekTo((controller.currentPositionMs() - 10_000L).coerceAtLeast(0L))
        }

        override fun seekForward() {
            controller.seekTo(controller.currentPositionMs() + 10_000L)
        }

        // The stream restarts on resume and seek. Expose one song-relative clock
        // to both platform MediaController and Media3 clients.
        override fun getCurrentPosition(): Long = controller.currentPositionMs()

        override fun getContentPosition(): Long = currentPosition

        override fun getContentDuration(): Long = duration

        override fun isCurrentMediaItemLive(): Boolean = duration == C.TIME_UNSET && super.isCurrentMediaItemLive()

        override fun isCurrentMediaItemSeekable(): Boolean =
            duration > 0 && controller.ui.value.state?.capabilities?.seek == true

        override fun getBufferedPosition(): Long {
            val end = currentPosition + delegate.totalBufferedDuration.coerceAtLeast(0L)
            return if (duration > 0L) end.coerceAtMost(duration) else end
        }

        override fun getContentBufferedPosition(): Long = bufferedPosition

        override fun getBufferedPercentage(): Int =
            if (duration > 0L) (100L * bufferedPosition / duration).toInt().coerceIn(0, 100) else 0

        override fun getDuration(): Long =
            controller.ui.value.durationMs.takeIf { it > 0L } ?: C.TIME_UNSET
    }

    private companion object {
        const val SILENT_MEDIA_ID = "webrtc-silent-carrier"
        const val SILENT_WEBRTC_DURATION_US = 24L * 60L * 60L * 1_000_000L
    }
}

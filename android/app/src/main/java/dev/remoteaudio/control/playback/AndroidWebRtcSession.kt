package dev.remoteaudio.control.playback

import android.content.Context
import android.media.AudioAttributes
import dev.remoteaudio.control.data.WEBRTC_MEDIA_PROGRESS_INTERVAL_MS
import dev.remoteaudio.control.data.WEBRTC_MEDIA_STALL_TIMEOUT_MS
import dev.remoteaudio.control.data.WebRtcMediaProgressTracker
import dev.remoteaudio.control.data.WebRtcRtpStats
import dev.remoteaudio.control.data.WebRtcStat
import dev.remoteaudio.control.data.parseWebRtcInboundAudioStats
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsCollectorCallback
import org.webrtc.RTCStatsReport
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Process-wide WebRTC runtime for the receive-only transport.
 * Native libraries load lazily on the first WebRTC attempt, never for
 * default HTTP playback. No camera/video factories or local audio source are
 * created. All PeerConnection calls are serialized on one daemon thread.
 */
internal object AndroidWebRtcRuntime {
    // Short post-initialization delay before the first offer attempt to hide
    // factory/ADM setup; it is not a network-monitor wait (that monitor is
    // disabled in factory() below).
    private const val WARMUP_MS = 500L

    private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "AudioShareWebRtc").apply { isDaemon = true }
    }
    private var initialized = false
    private var factory: PeerConnectionFactory? = null
    private var audioDeviceModule: JavaAudioDeviceModule? = null
    @Volatile private var factoryCreatedAtMs: Long = 0L

    fun execute(task: () -> Unit) {
        executor.execute {
            runCatching { task() }
        }
    }

    fun schedule(delayMs: Long, task: () -> Unit): ScheduledFuture<*> =
        executor.schedule({ runCatching { task() } }, delayMs, TimeUnit.MILLISECONDS)

    fun scheduleRepeating(intervalMs: Long, task: () -> Unit): ScheduledFuture<*> =
        executor.scheduleWithFixedDelay(
            { runCatching { task() } },
            intervalMs,
            intervalMs,
            TimeUnit.MILLISECONDS,
        )

    /**
     * Initialize the native WebRTC factory and audio device module early on
     * the main thread so the first offer does not pay initialization cost on
     * the signaling path. The Android network monitor is disabled in factory(),
     * so this does not wait for a network list; ICE enumerates interfaces via
     * getifaddrs (including tun0).
     */
    fun warmUp(context: Context) {
        if (factory != null) return
        runCatching { factory(context.applicationContext) }
    }

    /** Remaining fraction of the short post-factory delay before the first offer attempt. */
    fun warmupRemainingMs(): Long {
        val created = factoryCreatedAtMs
        if (created == 0L) return WARMUP_MS
        val age = (System.nanoTime() / 1_000_000L) - created
        return (WARMUP_MS - age).coerceAtLeast(0L)
    }

    @Synchronized
    private fun factory(context: Context): PeerConnectionFactory {
        factory?.let { return it }
        val appContext = context.applicationContext
        if (!initialized) {
            PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions
                    .builder(appContext)
                    .createInitializationOptions(),
            )
            initialized = true
        }
        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        val adm = JavaAudioDeviceModule.builder(appContext)
            .setUseStereoOutput(true)
            .setUseStereoInput(false)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setUseLowLatency(true)
            .setEnableVolumeLogger(false)
            .setAudioAttributes(attributes)
            .createAudioDeviceModule()
        // Android's ConnectivityManager network monitor does not surface the
        // Tailscale VPN interface in this setup (offers had 0 or only an
        // unusable cellular candidate). With the network monitor disabled,
        // WebRTC enumerates interfaces via getifaddrs, includes tun0, and uses
        // normal app socket routing through the VPN.
        val options = PeerConnectionFactory.Options().apply {
            disableNetworkMonitor = true
        }
        val created = PeerConnectionFactory.builder()
            .setOptions(options)
            .setAudioDeviceModule(adm)
            .createPeerConnectionFactory()
        audioDeviceModule = adm
        factory = created
        factoryCreatedAtMs = System.nanoTime() / 1_000_000L
        return created
    }

    fun factoryFor(context: Context): PeerConnectionFactory = factory(context)
}

private const val MAX_OFFER_ATTEMPTS = 3

/**
 * One non-trickle, fully gathered recvonly audio PeerConnection.
 *
 * No STUN/TURN servers are configured and TCP candidates are disabled, so ICE
 * uses direct host UDP candidates gathered before the single offer is returned.
 * The client never creates local audio/video tracks. Error messages are generic
 * and never include SDP, candidates or credentials.
 */
internal class AndroidWebRtcSession(
    private val context: Context,
    private val listener: Listener,
) {
    interface Listener {
        fun onConnected()
        fun onError()
        fun onStats(stats: WebRtcRtpStats) {}
    }

    @Volatile private var disposed = false
    @Volatile private var connected = false
    @Volatile private var playoutEnabled = true

    private val progressTracker = WebRtcMediaProgressTracker(
        stallTimeoutMs = WEBRTC_MEDIA_STALL_TIMEOUT_MS,
    )
    private var peerConnection: PeerConnection? = null
    private var remoteAudioTrack: AudioTrack? = null
    private var offerCallback: ((Result<String>) -> Unit)? = null
    private var answerCallback: ((Result<Unit>) -> Unit)? = null
    private var localDescriptionSet = false
    private var iceGatheringComplete = false
    private var offerDelivered = false
    private var signalingComplete = false
    private var failureNotified = false
    private var statsPollInFlight = false
    private var disconnectTimeout: ScheduledFuture<*>? = null
    private var progressMonitor: ScheduledFuture<*>? = null
    private var offerAttempts = 0
    private var offerRetryScheduled = false

    fun canResume(): Boolean = !disposed && !failureNotified && connected && peerConnection != null

    fun setPlayout(enabled: Boolean) {
        if (!enabled) {
            playoutEnabled = false
            progressTracker.onPlayout(false)
        }
        AndroidWebRtcRuntime.execute {
            if (disposed) return@execute
            val pc = peerConnection ?: return@execute
            if (enabled) {
                if (!connected || failureNotified) return@execute
                playoutEnabled = true
                progressTracker.onPlayout(true)
                remoteAudioTrack?.let { track -> runCatching { track.setEnabled(true) } }
                runCatching { pc.setAudioPlayout(true) }
                maybeNotifyConnected()
            } else {
                playoutEnabled = false
                progressTracker.onPlayout(false)
                runCatching { pc.setAudioPlayout(false) }
                remoteAudioTrack?.let { track -> runCatching { track.setEnabled(false) } }
            }
        }
    }

    fun createOffer(callback: (Result<String>) -> Unit) {
        AndroidWebRtcRuntime.execute {
            if (disposed) {
                callback(Result.failure(IOException("WebRTC stopped")))
                return@execute
            }
            if (peerConnection != null || offerCallback != null) {
                callback(Result.failure(IOException("WebRTC already active")))
                return@execute
            }
            offerCallback = callback
            offerAttempts = 0
            offerRetryScheduled = false
            val pc = try {
                AndroidWebRtcRuntime.factoryFor(context)
            } catch (_: Throwable) {
                failOffer()
                return@execute
            }
            val waitMs = AndroidWebRtcRuntime.warmupRemainingMs()
            if (waitMs > 0L) {
                AndroidWebRtcRuntime.schedule(waitMs) {
                    if (!disposed && !offerDelivered && offerCallback != null) {
                        startOfferAttempt(pc)
                    }
                }
            } else {
                startOfferAttempt(pc)
            }
        }
    }

    private fun startOfferAttempt(factory: PeerConnectionFactory) {
        if (disposed || offerCallback == null) return
        offerAttempts += 1
        offerRetryScheduled = false
        progressMonitor?.cancel(false)
        progressMonitor = AndroidWebRtcRuntime.scheduleRepeating(
            WEBRTC_MEDIA_PROGRESS_INTERVAL_MS,
        ) { monitorMediaProgress() }
        try {
            val config = PeerConnection.RTCConfiguration(emptyList()).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
                tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED
            }
            val pc = factory.createPeerConnection(config, observer)
            if (pc == null) {
                failOffer()
                return
            }
            peerConnection = pc
            pc.setAudioRecording(false)
            pc.setAudioPlayout(playoutEnabled)
            pc.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY),
            )
            val constraints = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"))
                mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
            }
            pc.createOffer(offerCreateObserver, constraints)
        } catch (_: Throwable) {
            failOffer()
        }
    }

    private fun scheduleOfferRetry() {
        if (disposed || offerDelivered || offerRetryScheduled) return
        offerRetryScheduled = true
        val playout = playoutEnabled
        progressMonitor?.cancel(false)
        progressMonitor = null
        disconnectTimeout?.cancel(false)
        disconnectTimeout = null
        val pc = peerConnection
        peerConnection = null
        remoteAudioTrack?.let { track -> runCatching { track.setEnabled(false) } }
        remoteAudioTrack = null
        connected = false
        statsPollInFlight = false
        localDescriptionSet = false
        iceGatheringComplete = false
        signalingComplete = false
        if (pc != null) {
            runCatching { pc.close() }
            runCatching { pc.dispose() }
        }
        playoutEnabled = playout
        AndroidWebRtcRuntime.schedule(350L) {
            if (!disposed && !offerDelivered && offerCallback != null) {
                val factory = try {
                    AndroidWebRtcRuntime.factoryFor(context)
                } catch (_: Throwable) {
                    failOffer()
                    return@schedule
                }
                startOfferAttempt(factory)
            }
        }
    }

    fun setAnswer(sdp: String, callback: (Result<Unit>) -> Unit) {
        AndroidWebRtcRuntime.execute {
            if (disposed || peerConnection == null) {
                callback(Result.failure(IOException("WebRTC stopped")))
                return@execute
            }
            if (answerCallback != null) {
                callback(Result.failure(IOException("WebRTC already negotiating")))
                return@execute
            }
            answerCallback = callback
            try {
                peerConnection?.setRemoteDescription(
                    remoteObserver,
                    SessionDescription(SessionDescription.Type.ANSWER, sdp),
                )
            } catch (_: Throwable) {
                answerCallback = null
                cleanupNative()
                callback(Result.failure(IOException("WebRTC answer failed")))
            }
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true
        playoutEnabled = false
        progressTracker.markDisposed()
        progressMonitor?.cancel(false)
        progressMonitor = null
        AndroidWebRtcRuntime.execute { disposeOnExecutor() }
    }

    private fun disposeOnExecutor() {
        val offer = offerCallback
        offerCallback = null
        val answer = answerCallback
        answerCallback = null
        cleanupNative()
        offer?.invoke(Result.failure(IOException("WebRTC stopped")))
        answer?.invoke(Result.failure(IOException("WebRTC stopped")))
    }

    private fun maybeDeliverOffer() {
        if (disposed || offerDelivered) return
        if (!localDescriptionSet || !iceGatheringComplete) return
        val description = peerConnection?.localDescription?.description
        if (description.isNullOrBlank()) {
            failOffer()
            return
        }
        if (!hasIceCandidateLine(description) && offerAttempts < MAX_OFFER_ATTEMPTS) {
            scheduleOfferRetry()
            return
        }
        offerDelivered = true
        val callback = offerCallback
        offerCallback = null
        callback?.invoke(Result.success(description))
    }

    private fun hasIceCandidateLine(sdp: String): Boolean =
        sdp.lineSequence().any { it.trimStart().startsWith("a=candidate:") }

    private fun failOffer() {
        val callback = offerCallback
        offerCallback = null
        val answer = answerCallback
        answerCallback = null
        cleanupNative()
        val failure = Result.failure<String>(IOException("WebRTC offer failed"))
        callback?.invoke(failure)
        answer?.invoke(Result.failure(IOException("WebRTC offer failed")))
    }

    private fun maybeNotifyConnected() {
        if (disposed) return
        if (progressTracker.consumeLiveNotification()) {
            listener.onConnected()
        }
    }

    private fun monitorMediaProgress() {
        if (disposed) return
        pollInboundStats()
        if (progressTracker.isStalled()) {
            handleConnectionFailure()
        }
    }

    private fun pollInboundStats() {
        if (disposed || statsPollInFlight || !connected) return
        val pc = peerConnection ?: return
        statsPollInFlight = true
        try {
            pc.getStats(object : RTCStatsCollectorCallback {
                override fun onStatsDelivered(report: RTCStatsReport) {
                    AndroidWebRtcRuntime.execute {
                        statsPollInFlight = false
                        if (disposed) return@execute
                        val membersList = report.statsMap.values.map { stat ->
                            val members = stat.members.entries.associate { entry -> entry.key to entry.value }
                            WebRtcStat(stat.type, members)
                        }
                        val rtpStats = parseWebRtcInboundAudioStats(membersList) ?: return@execute
                        val packets = rtpStats.packetsReceived
                        val bytes = rtpStats.bytesReceived
                        if (packets != null || bytes != null) {
                            progressTracker.onInboundCounters(packets ?: 0L, bytes ?: 0L)
                            maybeNotifyConnected()
                        }
                        listener.onStats(rtpStats)
                    }
                }
            })
        } catch (_: Throwable) {
            statsPollInFlight = false
        }
    }

    private fun handleConnectionFailure() {
        if (disposed || failureNotified) return
        failureNotified = true
        connected = false
        progressTracker.markDisposed()
        progressMonitor?.cancel(false)
        progressMonitor = null
        disconnectTimeout?.cancel(false)
        disconnectTimeout = null
        val offer = offerCallback
        offerCallback = null
        val answer = answerCallback
        answerCallback = null
        val completedSignaling = signalingComplete
        offer?.invoke(Result.failure(IOException("WebRTC failed")))
        answer?.invoke(Result.failure(IOException("WebRTC failed")))
        cleanupNative()
        if (completedSignaling && offer == null && answer == null) {
            listener.onError()
        }
    }

    private fun scheduleDisconnectTimeout() {
        if (disposed || disconnectTimeout?.isDone == false) return
        disconnectTimeout?.cancel(false)
        disconnectTimeout = AndroidWebRtcRuntime.schedule(4_000L) {
            if (!disposed && !connected) handleConnectionFailure()
        }
    }

    private fun cleanupNative() {
        playoutEnabled = false
        progressTracker.markDisposed()
        progressMonitor?.cancel(false)
        progressMonitor = null
        disconnectTimeout?.cancel(false)
        disconnectTimeout = null
        val pc = peerConnection
        peerConnection = null
        remoteAudioTrack?.let { track -> runCatching { track.setEnabled(false) } }
        remoteAudioTrack = null
        connected = false
        statsPollInFlight = false
        localDescriptionSet = false
        iceGatheringComplete = false
        offerDelivered = false
        signalingComplete = false
        if (pc != null) {
            runCatching { pc.setAudioPlayout(false) }
            runCatching { pc.close() }
            runCatching { pc.dispose() }
        }
    }

    private val offerCreateObserver = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) {
            AndroidWebRtcRuntime.execute {
                if (disposed) return@execute
                val pc = peerConnection
                if (pc == null) {
                    failOffer()
                    return@execute
                }
                try {
                    pc.setLocalDescription(localObserver, sdp)
                } catch (_: Throwable) {
                    failOffer()
                }
            }
        }

        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String?) {
            AndroidWebRtcRuntime.execute { failOffer() }
        }
        override fun onSetFailure(error: String?) = Unit
    }

    private val localObserver = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) = Unit
        override fun onCreateFailure(error: String?) = Unit
        override fun onSetSuccess() {
            AndroidWebRtcRuntime.execute {
                if (disposed) return@execute
                localDescriptionSet = true
                val pc = peerConnection ?: return@execute
                if (pc.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE) {
                    iceGatheringComplete = true
                }
                maybeDeliverOffer()
            }
        }
        override fun onSetFailure(error: String?) {
            AndroidWebRtcRuntime.execute { failOffer() }
        }
    }

    private val remoteObserver = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) = Unit
        override fun onCreateFailure(error: String?) = Unit
        override fun onSetSuccess() {
            AndroidWebRtcRuntime.execute {
                if (disposed) return@execute
                signalingComplete = true
                val callback = answerCallback
                answerCallback = null
                callback?.invoke(Result.success(Unit))
            }
        }
        override fun onSetFailure(error: String?) {
            AndroidWebRtcRuntime.execute {
                if (disposed) return@execute
                val callback = answerCallback
                answerCallback = null
                cleanupNative()
                callback?.invoke(Result.failure(IOException("WebRTC answer failed")))
            }
        }
    }

    private val observer = object : PeerConnection.Observer {
        override fun onSignalingChange(newState: PeerConnection.SignalingState) = Unit

        override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState) {
            if (newState == PeerConnection.IceConnectionState.FAILED ||
                newState == PeerConnection.IceConnectionState.CLOSED
            ) {
                AndroidWebRtcRuntime.execute { handleConnectionFailure() }
            } else if (newState == PeerConnection.IceConnectionState.DISCONNECTED) {
                AndroidWebRtcRuntime.execute {
                    if (!disposed) {
                        connected = false
                        progressTracker.onConnectionChanged(false)
                        scheduleDisconnectTimeout()
                    }
                }
            } else if (newState == PeerConnection.IceConnectionState.CONNECTED ||
                newState == PeerConnection.IceConnectionState.COMPLETED
            ) {
                AndroidWebRtcRuntime.execute {
                    if (disposed) return@execute
                    connected = true
                    progressTracker.onConnectionChanged(true)
                    disconnectTimeout?.cancel(false)
                    disconnectTimeout = null
                    maybeNotifyConnected()
                }
            }
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            AndroidWebRtcRuntime.execute {
                if (disposed) return@execute
                when (newState) {
                    PeerConnection.PeerConnectionState.CONNECTED -> {
                        connected = true
                        progressTracker.onConnectionChanged(true)
                        disconnectTimeout?.cancel(false)
                        disconnectTimeout = null
                        maybeNotifyConnected()
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED -> {
                        connected = false
                        progressTracker.onConnectionChanged(false)
                        scheduleDisconnectTimeout()
                    }
                    PeerConnection.PeerConnectionState.FAILED,
                    PeerConnection.PeerConnectionState.CLOSED,
                    -> handleConnectionFailure()
                    else -> Unit
                }
            }
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit

        override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState) {
            if (newState == PeerConnection.IceGatheringState.COMPLETE) {
                AndroidWebRtcRuntime.execute {
                    if (disposed) return@execute
                    iceGatheringComplete = true
                    maybeDeliverOffer()
                }
            }
        }

        // Non-trickle signaling: candidates are gathered into the single offer
        // SDP before it is returned, so candidate callbacks are ignored.
        override fun onIceCandidate(candidate: IceCandidate) = Unit
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onDataChannel(dataChannel: DataChannel) = Unit
        override fun onRenegotiationNeeded() = Unit

        override fun onAddTrack(receiver: RtpReceiver, mediaStreams: Array<out MediaStream>) {
            attachRemoteTrack(receiver.track())
        }

        override fun onTrack(transceiver: RtpTransceiver) {
            attachRemoteTrack(transceiver.receiver.track())
        }

        override fun onRemoveTrack(receiver: RtpReceiver) {
            val track = receiver.track()
            AndroidWebRtcRuntime.execute {
                if (!disposed && track != null && track === remoteAudioTrack) {
                    handleConnectionFailure()
                }
            }
        }
    }

    private fun attachRemoteTrack(track: MediaStreamTrack?) {
        val audioTrack = track as? AudioTrack ?: return
        AndroidWebRtcRuntime.execute {
            if (disposed) return@execute
            if (audioTrack === remoteAudioTrack) {
                maybeNotifyConnected()
                return@execute
            }
            remoteAudioTrack?.let { old -> runCatching { old.setEnabled(false) } }
            remoteAudioTrack = audioTrack
            runCatching { audioTrack.setEnabled(playoutEnabled) }
            progressTracker.onTrackAttached()
            maybeNotifyConnected()
        }
    }
}

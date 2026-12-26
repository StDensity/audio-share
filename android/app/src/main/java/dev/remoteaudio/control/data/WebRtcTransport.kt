package dev.remoteaudio.control.data

import java.util.Locale

/** Audio transport currently selected for the local player. */
enum class PlaybackTransport { None, Http, WebRtc }

/**
 * Persisted playback transport preference. Auto tries WebRTC first and falls
 * back to HTTP on trouble; Http never attempts WebRTC; WebRtc stays selected
 * and never silently changes transport.
 */
enum class PlaybackTransportPreference { Auto, Http, WebRtc }

const val KEY_PLAYBACK_TRANSPORT_PREFERENCE = "playback_transport_v2"
const val KEY_PREFER_WEBRTC_LEGACY = "prefer_webrtc_v1"

fun parsePlaybackTransportPreference(
    stored: String?,
    legacyPreferWebRtc: String?,
): PlaybackTransportPreference = when (stored?.trim()?.lowercase(Locale.US)) {
    "auto" -> PlaybackTransportPreference.Auto
    "http" -> PlaybackTransportPreference.Http
    "webrtc" -> PlaybackTransportPreference.WebRtc
    // A legacy opt-in was explicit WebRTC; an absent/false legacy value is Auto.
    else -> if (legacyPreferWebRtc == "true") {
        PlaybackTransportPreference.WebRtc
    } else {
        PlaybackTransportPreference.Auto
    }
}

fun PlaybackTransportPreference.storageValue(): String = when (this) {
    PlaybackTransportPreference.Auto -> "auto"
    PlaybackTransportPreference.Http -> "http"
    PlaybackTransportPreference.WebRtc -> "webrtc"
}

/** Whether this preference may ever attempt WebRTC. HTTP only never does. */
fun PlaybackTransportPreference.usesWebRtc(): Boolean = this != PlaybackTransportPreference.Http

/** Dialog/readout label for the saved preference. */
fun PlaybackTransportPreference.displayLabel(): String = when (this) {
    PlaybackTransportPreference.Auto -> "Auto (WebRTC first)"
    PlaybackTransportPreference.Http -> "HTTP only"
    PlaybackTransportPreference.WebRtc -> "WebRTC"
}

/** Short three-choice Settings chip label. */
fun PlaybackTransportPreference.chipLabel(): String = when (this) {
    PlaybackTransportPreference.Auto -> "Auto (default)"
    PlaybackTransportPreference.Http -> "HTTP only"
    PlaybackTransportPreference.WebRtc -> "WebRTC"
}

/** Timeouts/limits for the WebRTC transport and bounded fallback. */
const val WEBRTC_FALLBACK_MAX_ATTEMPTS = 2
const val WEBRTC_FALLBACK_WINDOW_MS = 5 * 60_000L
const val WEBRTC_FALLBACK_COOLDOWN_MS = 60_000L
const val WEBRTC_FALLBACK_MAX_COOLDOWN_MS = 5 * 60_000L
const val WEBRTC_START_TIMEOUT_MS = 8_000L
const val WEBRTC_MEDIA_STALL_TIMEOUT_MS = 4_000L
const val WEBRTC_MEDIA_PROGRESS_INTERVAL_MS = 500L

/** Sustained WebRTC degradation thresholds measured over interval deltas. */
const val WEBRTC_DEGRADE_WINDOW_MS = 10_000L
const val WEBRTC_DEGRADE_CONCEALMENT_THRESHOLD = 0.03
const val WEBRTC_DEGRADE_LOSS_THRESHOLD = 0.03
const val WEBRTC_STATS_FRESH_MS = 3_000L

/**
 * Upper bound for an Auto retry to prove a healthy WebRTC window. If live
 * statistics stay missing or incomplete this long, recovery is not confirmed
 * and playback returns to HTTP instead of showing "testing" indefinitely.
 */
const val WEBRTC_RECOVERY_VERIFY_TIMEOUT_MS = 15_000L

/** One RTCStats entry projected out of org.webrtc.RTCStats for pure tests. */
data class WebRtcStat(val type: String, val members: Map<String, Any?>)

data class WebRtcInboundCounters(val packetsReceived: Long, val bytesReceived: Long)

/**
 * Pure projection of the inbound audio RTP stats used for live quality and
 * fallback decisions. Missing members stay null so the UI can say "Not
 * reported" instead of showing invented zeroes.
 */
data class WebRtcRtpStats(
    val packetsReceived: Long? = null,
    val bytesReceived: Long? = null,
    val packetsLost: Long? = null,
    val jitterMs: Double? = null,
    val concealedSamples: Long? = null,
    val totalSamplesReceived: Long? = null,
    val jitterBufferDelaySeconds: Double? = null,
    val jitterBufferEmittedCount: Long? = null,
) {
    val bufferDelayMs: Double?
        get() {
            val delay = jitterBufferDelaySeconds
            val emitted = jitterBufferEmittedCount
            return if (delay != null && emitted != null && emitted > 0L) {
                delay / emitted.toDouble() * 1000.0
            } else {
                null
            }
        }
}

/** Live quality window computed only from interval deltas, never lifetime totals. */
data class WebRtcQualityWindow(
    val spanMs: Long = 0L,
    val hasWindow: Boolean = false,
    val mediaAdvancing: Boolean = false,
    val concealmentRatio: Double? = null,
    val lossRatio: Double? = null,
    val degraded: Boolean = false,
    val healthy: Boolean = false,
    val degradeReason: String = "",
)

/** Latest WebRTC statistics snapshot paired with the rolling interval window. */
data class WebRtcStatsUi(
    val sample: WebRtcRtpStats,
    val window: WebRtcQualityWindow = WebRtcQualityWindow(),
    val observedAtElapsedMs: Long,
    val live: Boolean,
)

/** Pure, deterministic Connection details dialog model. */
data class ConnectionMetric(val label: String, val value: String)

data class ConnectionDetails(
    val preferenceLabel: String,
    val activeTransportLabel: String,
    val status: String,
    val metrics: List<ConnectionMetric>,
    val fallbackReason: String? = null,
    val showSwitchToHttp: Boolean = false,
    val switchReason: String? = null,
)

private fun numericLong(value: Any?): Long? = when (value) {
    is Number -> value.toLong()
    is String -> value.trim().toLongOrNull()
    else -> null
}

private fun numericDouble(value: Any?): Double? = when (value) {
    is Number -> value.toDouble()
    is String -> value.trim().toDoubleOrNull()
    else -> null
}

/**
 * Extract inbound audio RTP counters and quality fields from getStats()
 * output. Packet counters, not AudioTrackSink callbacks, are authoritative:
 * libwebrtc can keep invoking a sink with PLC/synthesized frames when no
 * inbound packets arrive.
 */
fun parseWebRtcInboundAudioStats(stats: List<WebRtcStat>): WebRtcRtpStats? {
    var found = false
    var hasPackets = false
    var hasBytes = false
    var hasLost = false
    var hasJitter = false
    var hasConcealed = false
    var hasTotalSamples = false
    var hasBufferDelay = false
    var hasBufferEmitted = false
    var packets = 0L
    var bytes = 0L
    var lost = 0L
    var jitterMs = 0.0
    var concealed = 0L
    var totalSamples = 0L
    var bufferDelaySeconds = 0.0
    var bufferEmitted = 0L

    for (stat in stats) {
        if (stat.type != "inbound-rtp") continue
        val kind = stat.members["kind"] ?: stat.members["mediaType"]
        if (kind != null && !kind.toString().equals("audio", ignoreCase = true)) continue

        var audioStat = false
        numericLong(stat.members["packetsReceived"])?.let {
            audioStat = true
            hasPackets = true
            packets += it
        }
        numericLong(stat.members["bytesReceived"])?.let {
            audioStat = true
            hasBytes = true
            bytes += it
        }
        numericLong(stat.members["packetsLost"])?.let {
            audioStat = true
            hasLost = true
            lost += it
        }
        numericDouble(stat.members["jitter"])?.let {
            audioStat = true
            hasJitter = true
            jitterMs = maxOf(jitterMs, it * 1000.0)
        }
        numericLong(stat.members["concealedSamples"])?.let {
            audioStat = true
            hasConcealed = true
            concealed += it
        }
        numericLong(stat.members["totalSamplesReceived"])?.let {
            audioStat = true
            hasTotalSamples = true
            totalSamples += it
        }
        numericDouble(stat.members["jitterBufferDelay"])?.let {
            audioStat = true
            hasBufferDelay = true
            bufferDelaySeconds += it
        }
        numericLong(stat.members["jitterBufferEmittedCount"])?.let {
            audioStat = true
            hasBufferEmitted = true
            bufferEmitted += it
        }
        if (audioStat) found = true
    }
    if (!found) return null
    return WebRtcRtpStats(
        packetsReceived = if (hasPackets) packets else null,
        bytesReceived = if (hasBytes) bytes else null,
        packetsLost = if (hasLost) lost else null,
        jitterMs = if (hasJitter) jitterMs else null,
        concealedSamples = if (hasConcealed) concealed else null,
        totalSamplesReceived = if (hasTotalSamples) totalSamples else null,
        jitterBufferDelaySeconds = if (hasBufferDelay) bufferDelaySeconds else null,
        jitterBufferEmittedCount = if (hasBufferEmitted) bufferEmitted else null,
    )
}

/** Backwards-compatible packet/byte counter projection used by startup liveness. */
fun parseWebRtcInboundAudioCounters(stats: List<WebRtcStat>): WebRtcInboundCounters? {
    val parsed = parseWebRtcInboundAudioStats(stats) ?: return null
    if (parsed.packetsReceived == null && parsed.bytesReceived == null) return null
    return WebRtcInboundCounters(
        packetsReceived = parsed.packetsReceived ?: 0L,
        bytesReceived = parsed.bytesReceived ?: 0L,
    )
}

/**
 * Tracks advancing inbound-rtp packetsReceived/bytesReceived counters. A session
 * only becomes live after packets advance, and a playing session fails after
 * [stallTimeoutMs] without a counter advance. Paused playout is ignored; resume
 * takes one fresh baseline snapshot and then requires another advance, so old or
 * synthesized sink activity cannot mask a stalled transport.
 */
class WebRtcMediaProgressTracker(
    private val stallTimeoutMs: Long = WEBRTC_MEDIA_STALL_TIMEOUT_MS,
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    private var disposed = false
    private var playoutAllowed = true
    private var connected = false
    private var hasTrack = false
    private var lastProgressAtMs = 0L
    private var waitStartedAtMs = 0L
    private var liveNotified = false
    private var haveCounters = false
    private var lastPackets = 0L
    private var lastBytes = 0L
    private var requireBaseline = false

    private fun armWaitIfNeeded(now: Long) {
        if (connected && hasTrack && playoutAllowed && lastProgressAtMs == 0L && waitStartedAtMs == 0L) {
            waitStartedAtMs = now
        }
    }

    @Synchronized
    fun markDisposed() {
        disposed = true
        playoutAllowed = false
        liveNotified = false
    }

    @Synchronized
    fun onConnectionChanged(connected: Boolean) {
        if (disposed) return
        this.connected = connected
        if (!connected) {
            lastProgressAtMs = 0L
            waitStartedAtMs = 0L
            liveNotified = false
            haveCounters = false
            lastPackets = 0L
            lastBytes = 0L
            requireBaseline = true
        } else {
            armWaitIfNeeded(nowMs())
        }
    }

    @Synchronized
    fun onTrackAttached() {
        if (disposed) return
        hasTrack = true
        armWaitIfNeeded(nowMs())
    }

    @Synchronized
    fun onPlayout(enabled: Boolean) {
        if (disposed) return
        if (!enabled) {
            playoutAllowed = false
            waitStartedAtMs = 0L
            return
        }
        if (!playoutAllowed) {
            playoutAllowed = true
            lastProgressAtMs = 0L
            waitStartedAtMs = 0L
            liveNotified = false
            requireBaseline = true
        }
        armWaitIfNeeded(nowMs())
    }

    @Synchronized
    fun onInboundCounters(packets: Long, bytes: Long, now: Long = nowMs()) {
        if (disposed || !connected || !hasTrack) return
        if (!playoutAllowed) {
            haveCounters = true
            lastPackets = packets
            lastBytes = bytes
            return
        }
        if (requireBaseline) {
            requireBaseline = false
            haveCounters = true
            lastPackets = packets
            lastBytes = bytes
            return
        }
        if (!haveCounters) {
            haveCounters = true
            lastPackets = packets
            lastBytes = bytes
            if (packets > 0L || bytes > 0L) lastProgressAtMs = now
            return
        }
        if (packets > lastPackets || bytes > lastBytes) {
            lastProgressAtMs = now
        }
        lastPackets = packets
        lastBytes = bytes
    }

    @Synchronized
    fun hasPendingLive(): Boolean =
        !disposed && playoutAllowed && connected && hasTrack &&
            lastProgressAtMs > 0L && !liveNotified

    @Synchronized
    fun consumeLiveNotification(): Boolean {
        if (!hasPendingLive()) return false
        liveNotified = true
        return true
    }

    @Synchronized
    fun isStalled(now: Long = nowMs()): Boolean {
        if (disposed || !playoutAllowed || !connected || !hasTrack) return false
        if (lastProgressAtMs == 0L) {
            if (waitStartedAtMs == 0L) waitStartedAtMs = now
            return now - waitStartedAtMs > stallTimeoutMs
        }
        return now - lastProgressAtMs > stallTimeoutMs
    }
}

/**
 * Bounded WebRTC attempt budget. Once the server reports WebRTC disabled or a
 * WebRTC start/connect fails, the active stream falls back to HTTP immediately.
 * At most [maxAttempts] WebRTC attempts are allowed inside [windowMs], with a
 * [failureCooldownMs] pause after a failure, so recovery cannot loop on a broken
 * WebRTC path. A confirmed WebRTC connection resets the budget.
 */
class WebRtcFallbackBudget(
    private val maxAttempts: Int = WEBRTC_FALLBACK_MAX_ATTEMPTS,
    private val windowMs: Long = WEBRTC_FALLBACK_WINDOW_MS,
    private val failureCooldownMs: Long = WEBRTC_FALLBACK_COOLDOWN_MS,
) {
    private val attempts = ArrayDeque<Long>()
    private var cooldownUntilMs: Long = 0L

    private fun prune(nowMs: Long) {
        while (attempts.isNotEmpty() && nowMs - attempts.first() >= windowMs) {
            attempts.removeFirst()
        }
    }

    @Synchronized
    fun canAttempt(nowMs: Long): Boolean {
        prune(nowMs)
        return attempts.size < maxAttempts && nowMs >= cooldownUntilMs
    }

    @Synchronized
    fun recordAttempt(nowMs: Long) {
        prune(nowMs)
        attempts.addLast(nowMs)
    }

    @Synchronized
    fun recordFailure(nowMs: Long) {
        cooldownUntilMs = nowMs + failureCooldownMs
    }

    @Synchronized
    fun recordSuccess() {
        attempts.clear()
        cooldownUntilMs = 0L
    }

    @Synchronized
    fun reset() {
        attempts.clear()
        cooldownUntilMs = 0L
    }
}

/**
 * Computes interval deltas over a rolling ~10s window of RTC stats snapshots.
 * Lifetime cumulative totals are intentionally never compared to thresholds:
 * a long healthy session with many old concealed samples must not look bad,
 * and paused/reset windows need fresh samples. Both concealment and RTP loss
 * must reach the configured threshold over a full window before marking
 * [WebRtcQualityWindow.degraded], and [WebRtcQualityWindow.healthy] requires
 * media counters to advance across the full window with all reported metrics
 * below threshold.
 */
class WebRtcQualityMonitor(
    private val windowMs: Long = WEBRTC_DEGRADE_WINDOW_MS,
    private val concealmentThreshold: Double = WEBRTC_DEGRADE_CONCEALMENT_THRESHOLD,
    private val lossThreshold: Double = WEBRTC_DEGRADE_LOSS_THRESHOLD,
) {
    private data class Sample(val atMs: Long, val stats: WebRtcRtpStats)

    private val samples = ArrayDeque<Sample>()

    @Synchronized
    fun reset() {
        samples.clear()
    }

    private fun resetIfCounterWentBackwards(previous: Sample, next: WebRtcRtpStats) {
        fun decreased(a: Long?, b: Long?): Boolean = a != null && b != null && b < a
        if (decreased(previous.stats.packetsReceived, next.packetsReceived) ||
            decreased(previous.stats.bytesReceived, next.bytesReceived) ||
            decreased(previous.stats.concealedSamples, next.concealedSamples) ||
            decreased(previous.stats.totalSamplesReceived, next.totalSamplesReceived)
        ) {
            samples.clear()
        }
    }

    private fun delta(latest: Long?, baseline: Long?): Long? =
        if (latest != null && baseline != null && latest >= baseline) latest - baseline else null

    @Synchronized
    fun add(stats: WebRtcRtpStats, nowMs: Long): WebRtcQualityWindow {
        val previous = samples.lastOrNull()
        if (previous != null) {
            if (nowMs < previous.atMs) {
                samples.clear()
            } else {
                resetIfCounterWentBackwards(previous, stats)
                if (nowMs - previous.atMs > windowMs) {
                    // A long gap (stale/missed polls) starts a fresh window
                    // instead of comparing across a long stale interval.
                    samples.clear()
                }
            }
        }
        samples.addLast(Sample(nowMs, stats))
        // Keep one sample at/before the window boundary so the measured span is
        // a full window rather than resetting to a shorter interval each poll.
        while (samples.size >= 2 && samples[1].atMs <= nowMs - windowMs) {
            samples.removeFirst()
        }
        val latest = samples.last()
        val baseline = samples.lastOrNull { it.atMs <= nowMs - windowMs } ?: return WebRtcQualityWindow()
        if (baseline === latest) return WebRtcQualityWindow()
        val spanMs = latest.atMs - baseline.atMs
        if (spanMs <= 0L) return WebRtcQualityWindow()

        val packetsDelta = delta(latest.stats.packetsReceived, baseline.stats.packetsReceived)
        val bytesDelta = delta(latest.stats.bytesReceived, baseline.stats.bytesReceived)
        val mediaAdvancing = (packetsDelta != null && packetsDelta > 0L) ||
            (bytesDelta != null && bytesDelta > 0L)

        val concealedDelta = delta(latest.stats.concealedSamples, baseline.stats.concealedSamples)
        val totalSamplesDelta = delta(
            latest.stats.totalSamplesReceived,
            baseline.stats.totalSamplesReceived,
        )
        val concealmentRatio = if (concealedDelta != null && totalSamplesDelta != null && totalSamplesDelta > 0L) {
            concealedDelta.toDouble() / totalSamplesDelta.toDouble()
        } else {
            null
        }

        val lostDelta = delta(latest.stats.packetsLost, baseline.stats.packetsLost)
        val receivedDelta = delta(latest.stats.packetsReceived, baseline.stats.packetsReceived)
        val lossRatio = if (lostDelta != null && receivedDelta != null) {
            val total = receivedDelta + lostDelta
            if (total > 0L) lostDelta.toDouble() / total.toDouble() else null
        } else {
            null
        }

        val fullWindow = spanMs >= windowMs
        val concealDegraded = concealmentRatio != null && concealmentRatio >= concealmentThreshold
        val lossDegraded = lossRatio != null && lossRatio >= lossThreshold
        val degraded = fullWindow && (concealDegraded || lossDegraded)
        val healthy = fullWindow && mediaAdvancing && !degraded &&
            (concealmentRatio != null || lossRatio != null)
        return WebRtcQualityWindow(
            spanMs = spanMs,
            hasWindow = fullWindow,
            mediaAdvancing = mediaAdvancing,
            concealmentRatio = concealmentRatio,
            lossRatio = lossRatio,
            degraded = degraded,
            healthy = healthy,
            degradeReason = if (degraded) {
                degradeReasonFor(concealDegraded, lossDegraded, concealmentRatio, lossRatio)
            } else {
                ""
            },
        )
    }
}

fun formatRatioPercent(ratio: Double): String =
    String.format(Locale.US, "%.1f%%", ratio.coerceAtLeast(0.0) * 100.0)

private fun degradeReasonFor(
    concealDegraded: Boolean,
    lossDegraded: Boolean,
    concealmentRatio: Double?,
    lossRatio: Double?,
): String {
    val parts = mutableListOf<String>()
    if (concealDegraded && concealmentRatio != null) {
        parts += "concealment ${formatRatioPercent(concealmentRatio)}"
    }
    if (lossDegraded && lossRatio != null) {
        parts += "RTP loss ${formatRatioPercent(lossRatio)}"
    }
    return parts.joinToString(", ")
}

/** User-facing label that always reflects the transport actually in use. */
fun transportLabel(
    active: PlaybackTransport,
    @Suppress("UNUSED_PARAMETER") fallbackFromWebRtc: Boolean,
): String = when (active) {
    PlaybackTransport.WebRtc -> "WebRTC"
    PlaybackTransport.Http -> "HTTP stream"
    PlaybackTransport.None -> "Not active"
}

private fun formatMs(value: Double): String =
    if (value >= 10.0) String.format(Locale.US, "%.0f ms", value)
    else String.format(Locale.US, "%.1f ms", value)

/**
 * Pure Connection details model for Now Playing. It separates the saved
 * preference from the transport actually playing and reports only real
 * measurements, with explicit waiting/stale/paused/HTTP/not-reported states.
 */
fun buildConnectionDetails(ui: AppUiState, nowElapsedMs: Long): ConnectionDetails {
    val preference = ui.transportPreference
    val preferenceLabel = preference.displayLabel()
    val activeLabel = transportLabel(ui.activeTransport, ui.transportFallback)
    val showSwitch = preference == PlaybackTransportPreference.WebRtc &&
        ui.webRtcTrouble && ui.activeTransport != PlaybackTransport.Http
    val switchReason = ui.webRtcTroubleReason.takeIf { it.isNotBlank() }
    val fallbackReason = ui.transportFallbackReason.takeIf { it.isNotBlank() }
    val metricLabels = listOf("Loss", "Jitter", "Buffer", "Concealment")
    fun fixedMetrics(value: String) = metricLabels.map { ConnectionMetric(it, value) }

    if (ui.activeTransport == PlaybackTransport.Http) {
        val status = buildString {
            if (preference == PlaybackTransportPreference.WebRtc) {
                append("HTTP stream is active. Saved preference is WebRTC and applies on the next playback start. ")
                append("WebRTC metrics are not measured on HTTP.")
            } else {
                append("HTTP stream is active. WebRTC metrics are not measured on HTTP.")
            }
            if (preference == PlaybackTransportPreference.Auto && ui.transportFallback && fallbackReason != null) {
                append(" Auto fallback: ").append(fallbackReason).append('.')
            }
        }
        return ConnectionDetails(
            preferenceLabel = preferenceLabel,
            activeTransportLabel = activeLabel,
            status = status,
            metrics = fixedMetrics("Not measured on HTTP"),
            fallbackReason = fallbackReason,
            showSwitchToHttp = showSwitch,
            switchReason = switchReason,
        )
    }

    if (ui.activeTransport == PlaybackTransport.None) {
        val status = if (showSwitch) {
            "WebRTC is unavailable right now. Switch to HTTP to resume playback."
        } else {
            "No active playback transport."
        }
        val value = if (showSwitch) "Unavailable" else "Not available"
        return ConnectionDetails(
            preferenceLabel = preferenceLabel,
            activeTransportLabel = activeLabel,
            status = status,
            metrics = fixedMetrics(value),
            fallbackReason = fallbackReason,
            showSwitchToHttp = showSwitch,
            switchReason = switchReason,
        )
    }

    // Active transport is WebRTC from here.
    if (ui.webRtcStatsPaused) {
        return ConnectionDetails(
            preferenceLabel = preferenceLabel,
            activeTransportLabel = activeLabel,
            status = "Playback paused \u2014 WebRTC statistics are paused.",
            metrics = fixedMetrics("Paused"),
            fallbackReason = fallbackReason,
            showSwitchToHttp = showSwitch,
            switchReason = switchReason,
        )
    }

    val stats = ui.webRtcStats
    if (stats == null) {
        val status = when {
            showSwitch -> {
                val reason = switchReason ?: "WebRTC trouble"
                "$reason. Switch to HTTP if this continues."
            }
            ui.autoRecoveryVerifying -> "Testing WebRTC after fallback \u2014 waiting for healthy statistics."
            else -> "WebRTC is selected \u2014 waiting for statistics."
        }
        return ConnectionDetails(
            preferenceLabel = preferenceLabel,
            activeTransportLabel = activeLabel,
            status = status,
            metrics = fixedMetrics(if (showSwitch) "Unavailable" else "Waiting\u2026"),
            fallbackReason = fallbackReason,
            showSwitchToHttp = showSwitch,
            switchReason = switchReason,
        )
    }

    val ageMs = nowElapsedMs - stats.observedAtElapsedMs
    if (ageMs > WEBRTC_STATS_FRESH_MS || ageMs < 0L) {
        val ageText = String.format(Locale.US, "%.1f", ageMs.coerceAtLeast(0L) / 1000.0)
        val status = if (ui.autoRecoveryVerifying) {
            "WebRTC recovery is not confirmed \u2014 statistics are stale ($ageText s old)."
        } else {
            "WebRTC statistics are stale ($ageText s old)."
        }
        return ConnectionDetails(
            preferenceLabel = preferenceLabel,
            activeTransportLabel = activeLabel,
            status = status,
            metrics = fixedMetrics("Stale"),
            fallbackReason = fallbackReason,
            showSwitchToHttp = showSwitch,
            switchReason = switchReason,
        )
    }

    val window = stats.window
    val sample = stats.sample
    val lossValue = when {
        sample.packetsLost == null || sample.packetsReceived == null -> "Not reported"
        window.hasWindow && window.lossRatio != null -> "${formatRatioPercent(window.lossRatio)} (last 10s)"
        else -> "Collecting\u2026"
    }
    val concealmentValue = when {
        sample.concealedSamples == null || sample.totalSamplesReceived == null -> "Not reported"
        window.hasWindow && window.concealmentRatio != null -> {
            "${formatRatioPercent(window.concealmentRatio)} (last 10s)"
        }
        else -> "Collecting\u2026"
    }
    val jitterValue = sample.jitterMs?.let(::formatMs) ?: "Not reported"
    val bufferValue = sample.bufferDelayMs?.let(::formatMs) ?: "Not reported"
    val status = when {
        showSwitch -> {
            val reason = switchReason ?: "WebRTC trouble"
            "$reason. Switch to HTTP if this continues."
        }
        ui.autoRecoveryVerifying -> {
            "Testing WebRTC after fallback \u2014 recovery is confirmed only after a healthy 10s window."
        }
        !stats.live -> "Waiting for live WebRTC audio. Metrics are shown once reported."
        else -> "WebRTC is active. Metrics use interval deltas over the last 10s."
    }
    return ConnectionDetails(
        preferenceLabel = preferenceLabel,
        activeTransportLabel = activeLabel,
        status = status,
        metrics = listOf(
            ConnectionMetric("Loss", lossValue),
            ConnectionMetric("Jitter", jitterValue),
            ConnectionMetric("Buffer", bufferValue),
            ConnectionMetric("Concealment", concealmentValue),
        ),
        fallbackReason = fallbackReason,
        showSwitchToHttp = showSwitch,
        switchReason = switchReason,
    )
}

data class WebRtcStatus(val enabled: Boolean)
data class WebRtcAnswer(val sdp: String)

/** Guard matching the server's narrow offer contract before POSTing it. */
fun isReceiveOnlyAudioOffer(sdp: String): Boolean {
    if (sdp.isBlank() || sdp.length > 64 * 1024) return false
    val lines = sdp.lines().map { it.trim() }
    if (lines.count { it.startsWith("m=") } != 1) return false
    if (lines.none { it.startsWith("m=audio ") }) return false
    if (lines.any { it.startsWith("m=video ") }) return false
    if (lines.none { it == "a=recvonly" }) return false
    if (lines.none { it.equals("a=rtcp-mux", ignoreCase = true) }) return false
    return lines.any { it.lowercase().contains(" opus/48000/2") }
}

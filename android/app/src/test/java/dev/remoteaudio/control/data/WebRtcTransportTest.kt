package dev.remoteaudio.control.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebRtcTransportTest {
    @Test
    fun labelsClearlyIndicateActiveTransportWithoutExperimentalOrFallbackTag() {
        assertEquals("WebRTC", transportLabel(PlaybackTransport.WebRtc, false))
        assertEquals("WebRTC", transportLabel(PlaybackTransport.WebRtc, true))
        assertEquals("HTTP stream", transportLabel(PlaybackTransport.Http, false))
        assertEquals("HTTP stream", transportLabel(PlaybackTransport.Http, true))
        assertEquals("Not active", transportLabel(PlaybackTransport.None, false))
        assertFalse(transportLabel(PlaybackTransport.WebRtc, false).contains("experimental", ignoreCase = true))
        assertFalse(transportLabel(PlaybackTransport.Http, true).contains("fallback", ignoreCase = true))
    }

    @Test
    fun transportPreferenceDistinguishesAutoHttpAndWebRtcAndMigratesLegacyOptIn() {
        assertEquals(PlaybackTransportPreference.Auto, parsePlaybackTransportPreference(null, null))
        assertEquals(PlaybackTransportPreference.Auto, parsePlaybackTransportPreference(null, "false"))
        assertEquals(
            PlaybackTransportPreference.WebRtc,
            parsePlaybackTransportPreference(null, "true"),
        )
        assertEquals(
            PlaybackTransportPreference.Auto,
            parsePlaybackTransportPreference("auto", "true"),
        )
        assertEquals(
            PlaybackTransportPreference.Http,
            parsePlaybackTransportPreference("http", "true"),
        )
        assertEquals(
            PlaybackTransportPreference.WebRtc,
            parsePlaybackTransportPreference("webrtc", null),
        )
        assertEquals(
            PlaybackTransportPreference.WebRtc,
            parsePlaybackTransportPreference("unexpected", "true"),
        )
        assertEquals(
            PlaybackTransportPreference.Auto,
            parsePlaybackTransportPreference("unexpected", null),
        )

        assertEquals("auto", PlaybackTransportPreference.Auto.storageValue())
        assertEquals("http", PlaybackTransportPreference.Http.storageValue())
        assertEquals("webrtc", PlaybackTransportPreference.WebRtc.storageValue())
        assertEquals(
            setOf("auto", "http", "webrtc"),
            PlaybackTransportPreference.entries.map { it.storageValue() }.toSet(),
        )
        assertFalse(PlaybackTransportPreference.Http.usesWebRtc())
        assertTrue(PlaybackTransportPreference.Auto.usesWebRtc())
        assertTrue(PlaybackTransportPreference.WebRtc.usesWebRtc())
        assertEquals("Auto (default)", PlaybackTransportPreference.Auto.chipLabel())
        assertEquals("HTTP only", PlaybackTransportPreference.Http.chipLabel())
        assertEquals("WebRTC", PlaybackTransportPreference.WebRtc.chipLabel())
        assertEquals("Auto (WebRTC first)", PlaybackTransportPreference.Auto.displayLabel())
    }

    @Test
    fun fallbackBudgetIsBoundedByAttemptsWindowAndCooldown() {
        val budget = WebRtcFallbackBudget(
            maxAttempts = 2,
            windowMs = 300_000L,
            failureCooldownMs = 60_000L,
        )
        assertTrue(budget.canAttempt(0L))
        budget.recordAttempt(0L)
        assertTrue(budget.canAttempt(1_000L))
        budget.recordAttempt(1_000L)
        assertFalse(budget.canAttempt(2_000L))

        budget.recordFailure(1_000L)
        assertFalse(budget.canAttempt(30_000L))
        assertFalse(budget.canAttempt(61_000L)) // attempts still fill window
        assertTrue(budget.canAttempt(301_000L)) // window slid past both attempts

        budget.recordSuccess()
        assertTrue(budget.canAttempt(301_001L))
        budget.recordAttempt(301_001L)
        budget.recordFailure(301_001L)
        assertFalse(budget.canAttempt(302_000L))
        assertTrue(budget.canAttempt(361_001L))

        budget.recordAttempt(361_001L)
        budget.recordAttempt(362_001L)
        assertFalse(budget.canAttempt(363_001L))
        budget.reset()
        assertTrue(budget.canAttempt(363_001L))
    }

    @Test
    fun inboundStatsParserSumsAudioPacketsAndIgnoresOtherStats() {
        val counters = parseWebRtcInboundAudioCounters(
            listOf(
                WebRtcStat(
                    type = "inbound-rtp",
                    members = mapOf(
                        "kind" to "audio",
                        "packetsReceived" to 12,
                        "bytesReceived" to 2048L,
                    ),
                ),
                WebRtcStat(
                    type = "inbound-rtp",
                    members = mapOf(
                        "mediaType" to "video",
                        "packetsReceived" to 999,
                        "bytesReceived" to 999999,
                    ),
                ),
                WebRtcStat(
                    type = "candidate-pair",
                    members = mapOf("packetsReceived" to 500),
                ),
            ),
        )
        assertEquals(WebRtcInboundCounters(12L, 2048L), counters)
        assertNull(
            parseWebRtcInboundAudioCounters(
                listOf(WebRtcStat("inbound-rtp", mapOf("kind" to "video", "packetsReceived" to 1))),
            ),
        )
        assertNull(parseWebRtcInboundAudioCounters(emptyList()))
    }

    @Test
    fun inboundStatsParserProjectsLossJitterBufferAndConcealmentFields() {
        val parsed = parseWebRtcInboundAudioStats(
            listOf(
                WebRtcStat(
                    type = "inbound-rtp",
                    members = mapOf(
                        "kind" to "audio",
                        "packetsReceived" to 970,
                        "bytesReceived" to 97000L,
                        "packetsLost" to 30,
                        "jitter" to 0.0045,
                        "concealedSamples" to 44,
                        "totalSamplesReceived" to 1000,
                        "jitterBufferDelay" to 0.512,
                        "jitterBufferEmittedCount" to 32,
                    ),
                ),
                WebRtcStat(
                    type = "inbound-rtp",
                    members = mapOf(
                        "kind" to "video",
                        "packetsLost" to 999,
                        "jitter" to 9.0,
                        "concealedSamples" to 99999,
                    ),
                ),
                WebRtcStat(
                    type = "inbound-rtp",
                    members = mapOf("kind" to "audio", "jitter" to 0.008),
                ),
            ),
        )!!
        assertEquals(970L, parsed.packetsReceived)
        assertEquals(97000L, parsed.bytesReceived)
        assertEquals(30L, parsed.packetsLost)
        assertEquals(8.0, parsed.jitterMs!!, 0.0001)
        assertEquals(44L, parsed.concealedSamples)
        assertEquals(1000L, parsed.totalSamplesReceived)
        assertEquals(16.0, parsed.bufferDelayMs!!, 0.0001)

        val missing = parseWebRtcInboundAudioStats(
            listOf(WebRtcStat("inbound-rtp", mapOf("kind" to "audio", "jitterBufferDelay" to 1.0))),
        )!!
        assertNull(missing.packetsReceived)
        assertNull(missing.packetsLost)
        assertNull(missing.jitterMs)
        assertNull(missing.concealedSamples)
        assertNull(missing.bufferDelayMs)
        assertNull(parseWebRtcInboundAudioStats(emptyList()))
    }

    @Test
    fun liveRequiresAdvancingInboundPacketsAndFrozenCountersStall() {
        var now = 1_000L
        val tracker = WebRtcMediaProgressTracker(stallTimeoutMs = 4_000L, nowMs = { now })
        tracker.onConnectionChanged(true)
        tracker.onTrackAttached()
        assertFalse(tracker.hasPendingLive())
        assertFalse(tracker.consumeLiveNotification())

        // Zero counters are a baseline, not live.
        tracker.onInboundCounters(0L, 0L, now)
        assertFalse(tracker.hasPendingLive())
        now = 1_500L
        tracker.onInboundCounters(10L, 2_000L, now)
        assertFalse(tracker.isStalled(now))
        assertTrue(tracker.hasPendingLive())
        assertTrue(tracker.consumeLiveNotification())
        assertFalse(tracker.consumeLiveNotification())

        // Stalled transport with repeating sink/PLC-like callbacks: only RTP
        // counters are fed to the tracker and they never advance.
        var repeatedCallbacks = 0
        repeat(9) {
            now += 500L
            repeatedCallbacks += 1
            tracker.onInboundCounters(10L, 2_000L, now)
        }
        assertEquals(9, repeatedCallbacks)
        assertTrue(tracker.isStalled(now))

        // A later counter advance recovers the progress timestamp.
        tracker.onInboundCounters(11L, 2_200L, now)
        assertFalse(tracker.isStalled(now))
        assertTrue(tracker.isStalled(10_001L))
    }

    @Test
    fun pausedPlayoutDoesNotStallAndResumeNeedsFreshAdvance() {
        var now = 1_000L
        val tracker = WebRtcMediaProgressTracker(stallTimeoutMs = 4_000L, nowMs = { now })
        tracker.onConnectionChanged(true)
        tracker.onTrackAttached()
        tracker.onInboundCounters(5L, 1_000L, now)
        assertTrue(tracker.consumeLiveNotification())

        tracker.onPlayout(false)
        now = 20_000L
        assertFalse(tracker.isStalled(now))
        // Continuing inbound packets while paused update the paused baseline
        // but never mark playback live or trigger a stall.
        tracker.onInboundCounters(50L, 10_000L, now)
        assertFalse(tracker.hasPendingLive())
        assertFalse(tracker.isStalled(now))

        tracker.onPlayout(true)
        assertFalse(tracker.hasPendingLive())
        // First post-resume snapshot establishes the fresh baseline.
        now = 20_500L
        tracker.onInboundCounters(52L, 10_400L, now)
        assertFalse(tracker.hasPendingLive())
        // Only a subsequent advance counts as fresh post-resume media.
        now = 21_000L
        tracker.onInboundCounters(53L, 10_600L, now)
        assertTrue(tracker.hasPendingLive())
        assertTrue(tracker.consumeLiveNotification())

        now = 25_001L
        tracker.onInboundCounters(53L, 10_600L, now)
        assertTrue(tracker.isStalled(now))
    }

    @Test
    fun stalledTransportWithContinuingSyntheticCallbacksStillFails() {
        var now = 1_000L
        val tracker = WebRtcMediaProgressTracker(stallTimeoutMs = 4_000L, nowMs = { now })
        tracker.onConnectionChanged(true)
        tracker.onTrackAttached()
        tracker.onInboundCounters(3L, 600L, now)
        assertTrue(tracker.consumeLiveNotification())

        // Simulate PLC/synthesized activity occurring outside the counter path:
        // stale/unchanged RTP snapshots keep arriving but never advance.
        var sinkLikeCallbacks = 0
        repeat(12) {
            now += 500L
            sinkLikeCallbacks += 1
            tracker.onInboundCounters(3L, 600L, now)
        }
        assertEquals(12, sinkLikeCallbacks)
        assertTrue(tracker.isStalled(now))
    }

    @Test
    fun disposedTrackerIgnoresStaleCallbacksAndCounters() {
        var now = 1_000L
        val tracker = WebRtcMediaProgressTracker(stallTimeoutMs = 4_000L, nowMs = { now })
        tracker.onConnectionChanged(true)
        tracker.onTrackAttached()
        tracker.onInboundCounters(5L, 1_000L, now)
        tracker.markDisposed()
        tracker.onInboundCounters(99L, 99_000L, now)
        now = 99_000L
        assertFalse(tracker.hasPendingLive())
        assertFalse(tracker.consumeLiveNotification())
        assertFalse(tracker.isStalled(now))
    }

    @Test
    fun offerGuardRequiresServerCompatibleRecvonlyOpusRtcpMuxOffer() {
        val valid = "v=0\r\n" +
            "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
            "a=rtpmap:111 opus/48000/2\r\n" +
            "a=rtcp-mux\r\n" +
            "a=recvonly\r\n" +
            "a=candidate:1 1 udp 1 100.64.0.2 50000 typ host\r\n"
        assertTrue(isReceiveOnlyAudioOffer(valid))
        assertFalse(isReceiveOnlyAudioOffer(""))
        assertFalse(isReceiveOnlyAudioOffer("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n"))
        assertFalse(
            isReceiveOnlyAudioOffer(
                "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=recvonly\r\n",
            ),
        )
        assertFalse(
            isReceiveOnlyAudioOffer(
                "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtcp-mux\r\na=recvonly\r\n",
            ),
        )
        assertFalse(
            isReceiveOnlyAudioOffer(
                "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=rtcp-mux\r\na=sendrecv\r\n",
            ),
        )
        assertFalse(
            isReceiveOnlyAudioOffer(
                valid.replace("m=audio 9", "m=audio 9\r\nm=video 9").replace("a=recvonly", "a=recvonly"),
            ),
        )
        assertFalse(isReceiveOnlyAudioOffer("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n"))
    }

    @Test
    fun qualityMonitorUsesIntervalDeltasNotLifetimeTotals() {
        var now = 0L
        val monitor = WebRtcQualityMonitor(windowMs = 10_000L)
        // Huge lifetime concealment/loss history must not trigger a fallback.
        monitor.add(
            WebRtcRtpStats(
                packetsReceived = 1_000_000L,
                bytesReceived = 50_000_000L,
                packetsLost = 100_000L,
                concealedSamples = 50_000L,
                totalSamplesReceived = 500_000L,
            ),
            now,
        )
        repeat(19) {
            now += 500L
            monitor.add(
                WebRtcRtpStats(
                    packetsReceived = 1_000_000L + (now / 500L) * 50L,
                    bytesReceived = 50_000_000L + (now / 500L) * 2500L,
                    packetsLost = 100_000L,
                    concealedSamples = 50_000L + (now / 500L),
                    totalSamplesReceived = 500_000L + (now / 500L) * 50L,
                ),
                now,
            )
        }
        val healthy = monitor.add(
            WebRtcRtpStats(
                packetsReceived = 1_001_000L,
                bytesReceived = 50_050_000L,
                packetsLost = 100_000L,
                concealedSamples = 50_020L,
                totalSamplesReceived = 501_000L,
            ),
            10_000L,
        )
        assertTrue(healthy.hasWindow)
        assertEquals(10_000L, healthy.spanMs)
        assertTrue(healthy.mediaAdvancing)
        assertEquals(0.02, healthy.concealmentRatio!!, 0.0001)
        assertEquals(0.0, healthy.lossRatio!!, 0.0001)
        assertFalse(healthy.degraded)
        assertTrue(healthy.healthy)

        val conceal = WebRtcQualityMonitor(windowMs = 10_000L)
        conceal.add(
            WebRtcRtpStats(
                packetsReceived = 1000L,
                bytesReceived = 100_000L,
                packetsLost = 0L,
                concealedSamples = 1000L,
                totalSamplesReceived = 100_000L,
            ),
            0L,
        )
        val concealDegraded = conceal.add(
            WebRtcRtpStats(
                packetsReceived = 2000L,
                bytesReceived = 200_000L,
                packetsLost = 0L,
                concealedSamples = 1030L,
                totalSamplesReceived = 101_000L,
            ),
            10_000L,
        )
        assertTrue(concealDegraded.degraded)
        assertFalse(concealDegraded.healthy)
        assertEquals("concealment 3.0%", concealDegraded.degradeReason)

        val loss = WebRtcQualityMonitor(windowMs = 10_000L)
        loss.add(
            WebRtcRtpStats(
                packetsReceived = 1000L,
                bytesReceived = 100_000L,
                packetsLost = 10L,
                concealedSamples = 0L,
                totalSamplesReceived = 10_000L,
            ),
            0L,
        )
        val lossDegraded = loss.add(
            WebRtcRtpStats(
                packetsReceived = 1970L,
                bytesReceived = 200_000L,
                packetsLost = 40L,
                concealedSamples = 0L,
                totalSamplesReceived = 20_000L,
            ),
            10_000L,
        )
        assertTrue(lossDegraded.degraded)
        assertEquals("RTP loss 3.0%", lossDegraded.degradeReason)
    }

    @Test
    fun qualityMonitorRequiresSustainedWindowAdvancingMediaAndReset() {
        val partial = WebRtcQualityMonitor(windowMs = 10_000L)
        partial.add(
            WebRtcRtpStats(
                packetsReceived = 1000L,
                bytesReceived = 100_000L,
                packetsLost = 0L,
                concealedSamples = 0L,
                totalSamplesReceived = 100_000L,
            ),
            0L,
        )
        val notSustained = partial.add(
            WebRtcRtpStats(
                packetsReceived = 1100L,
                bytesReceived = 110_000L,
                packetsLost = 0L,
                concealedSamples = 50L,
                totalSamplesReceived = 100_100L,
            ),
            5_000L,
        )
        assertFalse(notSustained.hasWindow)
        assertFalse(notSustained.degraded)
        val sustained = partial.add(
            WebRtcRtpStats(
                packetsReceived = 1200L,
                bytesReceived = 120_000L,
                packetsLost = 0L,
                concealedSamples = 100L,
                totalSamplesReceived = 100_200L,
            ),
            10_000L,
        )
        assertTrue(sustained.hasWindow)
        assertTrue(sustained.degraded)

        // Reset (pause/takeover/preference change) discards the old baseline.
        val resetMonitor = WebRtcQualityMonitor(windowMs = 10_000L)
        resetMonitor.add(
            WebRtcRtpStats(
                packetsReceived = 1L,
                bytesReceived = 1L,
                packetsLost = 1L,
                concealedSamples = 1000L,
                totalSamplesReceived = 1000L,
            ),
            0L,
        )
        resetMonitor.reset()
        resetMonitor.add(
            WebRtcRtpStats(
                packetsReceived = 10L,
                bytesReceived = 10_000L,
                packetsLost = 10L,
                concealedSamples = 10_000L,
                totalSamplesReceived = 1_000_000L,
            ),
            5_000L,
        )
        val afterReset = resetMonitor.add(
            WebRtcRtpStats(
                packetsReceived = 1010L,
                bytesReceived = 1_010_000L,
                packetsLost = 10L,
                concealedSamples = 10_005L,
                totalSamplesReceived = 1_001_000L,
            ),
            15_000L,
        )
        assertTrue(afterReset.hasWindow)
        assertFalse(afterReset.degraded)
        assertTrue(afterReset.healthy)

        // Frozen packet/byte counters cannot be called healthy even with clean deltas.
        val frozen = WebRtcQualityMonitor(windowMs = 10_000L)
        frozen.add(
            WebRtcRtpStats(
                packetsReceived = 100L,
                bytesReceived = 10_000L,
                packetsLost = 0L,
                concealedSamples = 0L,
                totalSamplesReceived = 10_000L,
            ),
            0L,
        )
        val frozenWindow = frozen.add(
            WebRtcRtpStats(
                packetsReceived = 100L,
                bytesReceived = 10_000L,
                packetsLost = 0L,
                concealedSamples = 0L,
                totalSamplesReceived = 10_000L,
            ),
            10_000L,
        )
        assertTrue(frozenWindow.hasWindow)
        assertFalse(frozenWindow.mediaAdvancing)
        assertFalse(frozenWindow.degraded)
        assertFalse(frozenWindow.healthy)

        // Counter reset restarts the window instead of producing a negative/huge delta.
        val counterReset = WebRtcQualityMonitor(windowMs = 10_000L)
        counterReset.add(
            WebRtcRtpStats(
                packetsReceived = 5000L,
                bytesReceived = 50_000L,
                packetsLost = 10L,
                concealedSamples = 500L,
                totalSamplesReceived = 50_000L,
            ),
            0L,
        )
        counterReset.add(
            WebRtcRtpStats(
                packetsReceived = 1L,
                bytesReceived = 10L,
                packetsLost = 0L,
                concealedSamples = 0L,
                totalSamplesReceived = 10L,
            ),
            1_000L,
        )
        val afterCounterReset = counterReset.add(
            WebRtcRtpStats(
                packetsReceived = 501L,
                bytesReceived = 5_010L,
                packetsLost = 5L,
                concealedSamples = 5L,
                totalSamplesReceived = 510L,
            ),
            5_000L,
        )
        assertFalse(afterCounterReset.hasWindow)
        assertFalse(afterCounterReset.degraded)
    }

    @Test
    fun connectionDetailsReportsHttpAsNotMeasuredAndHonestFallback() {
        val stats = WebRtcStatsUi(
            sample = WebRtcRtpStats(packetsReceived = 100L, bytesReceived = 5000L),
            window = WebRtcQualityWindow(spanMs = 2000L),
            observedAtElapsedMs = 1_000L,
            live = true,
        )
        val ui = AppUiState(
            auth = AuthState.Main,
            transportPreference = PlaybackTransportPreference.Auto,
            activeTransport = PlaybackTransport.Http,
            transportFallback = true,
            transportFallbackReason = "WebRTC audio degraded (concealment 4.0%)",
            webRtcStats = stats,
        )
        val details = buildConnectionDetails(ui, nowElapsedMs = 1_500L)
        assertEquals("Auto (WebRTC first)", details.preferenceLabel)
        assertEquals("HTTP stream", details.activeTransportLabel)
        assertFalse(details.showSwitchToHttp)
        assertTrue(details.status.contains("WebRTC metrics are not measured on HTTP"))
        assertTrue(details.status.contains("Auto fallback: WebRTC audio degraded (concealment 4.0%)"))
        // Stale WebRTC statistics are cleared on HTTP; never shown as live/current.
        assertFalse(details.status.contains("stale"))
        assertEquals(listOf("Loss", "Jitter", "Buffer", "Concealment"), details.metrics.map { it.label })
        assertTrue(details.metrics.all { it.value == "Not measured on HTTP" })

        val httpOnly = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Http,
                activeTransport = PlaybackTransport.Http,
            ),
            nowElapsedMs = 1_000L,
        )
        assertEquals("HTTP only", httpOnly.preferenceLabel)
        assertTrue(httpOnly.status.contains("not measured on HTTP"))
        assertFalse(httpOnly.status.contains("Auto fallback"))
        assertFalse(httpOnly.status.contains("stale"))
        assertTrue(httpOnly.metrics.all { it.value == "Not measured on HTTP" })
    }

    @Test
    fun connectionDetailsShowsFreshMetricsAndHonestWaitingMissingStalePausedStates() {
        val freshStats = WebRtcRtpStats(
            packetsReceived = 970L,
            bytesReceived = 97000L,
            packetsLost = 30L,
            jitterMs = 4.5,
            concealedSamples = 40L,
            totalSamplesReceived = 1000L,
            jitterBufferDelaySeconds = 0.512,
            jitterBufferEmittedCount = 32L,
        )
        val fresh = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
                webRtcStats = WebRtcStatsUi(
                    sample = freshStats,
                    window = WebRtcQualityWindow(
                        spanMs = 10_000L,
                        hasWindow = true,
                        mediaAdvancing = true,
                        concealmentRatio = 0.04,
                        lossRatio = 0.03,
                        degraded = true,
                        degradeReason = "concealment 4.0%, RTP loss 3.0%",
                    ),
                    observedAtElapsedMs = 1_000L,
                    live = true,
                ),
            ),
            nowElapsedMs = 2_000L,
        )
        assertEquals("WebRTC", fresh.activeTransportLabel)
        assertEquals("3.0% (last 10s)", fresh.metrics.first { it.label == "Loss" }.value)
        assertEquals("4.5 ms", fresh.metrics.first { it.label == "Jitter" }.value)
        assertEquals("16 ms", fresh.metrics.first { it.label == "Buffer" }.value)
        assertEquals("4.0% (last 10s)", fresh.metrics.first { it.label == "Concealment" }.value)
        assertTrue(fresh.status.contains("WebRTC is active"))

        val waiting = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
            ),
            nowElapsedMs = 1_000L,
        )
        assertTrue(waiting.status.contains("waiting for statistics"))
        assertTrue(waiting.metrics.all { it.value == "Waiting\u2026" })

        val missingFields = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
                webRtcStats = WebRtcStatsUi(
                    sample = WebRtcRtpStats(),
                    window = WebRtcQualityWindow(),
                    observedAtElapsedMs = 1_000L,
                    live = false,
                ),
            ),
            nowElapsedMs = 1_500L,
        )
        assertTrue(missingFields.metrics.all { it.value == "Not reported" })
        assertTrue(missingFields.status.contains("Waiting for live WebRTC audio"))

        val collecting = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
                webRtcStats = WebRtcStatsUi(
                    sample = freshStats,
                    window = WebRtcQualityWindow(spanMs = 5_000L, hasWindow = false),
                    observedAtElapsedMs = 1_000L,
                    live = true,
                ),
            ),
            nowElapsedMs = 1_500L,
        )
        assertEquals("Collecting\u2026", collecting.metrics.first { it.label == "Loss" }.value)
        assertEquals("Collecting\u2026", collecting.metrics.first { it.label == "Concealment" }.value)
        assertEquals("4.5 ms", collecting.metrics.first { it.label == "Jitter" }.value)

        val staleStats = WebRtcStatsUi(
            sample = freshStats,
            window = WebRtcQualityWindow(10_000L, true, true, 0.0, 0.0, false, true),
            observedAtElapsedMs = 1_000L,
            live = true,
        )
        val stale = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
                autoRecoveryVerifying = true,
                webRtcStats = staleStats,
            ),
            nowElapsedMs = 5_000L,
        )
        assertTrue(stale.status.contains("recovery is not confirmed"))
        assertTrue(stale.status.contains("stale"))
        assertTrue(stale.metrics.all { it.value == "Stale" })

        val paused = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
                webRtcStats = staleStats,
                webRtcStatsPaused = true,
            ),
            nowElapsedMs = 1_500L,
        )
        assertTrue(paused.status.contains("paused"))
        assertTrue(paused.metrics.all { it.value == "Paused" })
    }

    @Test
    fun connectionDetailsOffersSwitchToHttpOnlyForExplicitWebRtcTrouble() {
        val explicitTrouble = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.WebRtc,
                activeTransport = PlaybackTransport.WebRtc,
                webRtcTrouble = true,
                webRtcTroubleReason = "WebRTC audio degraded (RTP loss 4.0%)",
            ),
            nowElapsedMs = 1_000L,
        )
        assertEquals("WebRTC", explicitTrouble.preferenceLabel)
        assertTrue(explicitTrouble.showSwitchToHttp)
        assertTrue(explicitTrouble.status.contains("Switch to HTTP"))
        assertTrue(explicitTrouble.status.contains("RTP loss 4.0%"))

        val explicitFailed = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.WebRtc,
                activeTransport = PlaybackTransport.None,
                webRtcTrouble = true,
                webRtcTroubleReason = "WebRTC couldn't start",
            ),
            nowElapsedMs = 1_000L,
        )
        assertEquals("Not active", explicitFailed.activeTransportLabel)
        assertTrue(explicitFailed.showSwitchToHttp)
        assertTrue(explicitFailed.status.contains("Switch to HTTP"))
        assertTrue(explicitFailed.metrics.all { it.value == "Unavailable" })

        val autoTroubleCannotSwitch = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.Http,
                transportFallback = true,
                transportFallbackReason = "WebRTC audio degraded (concealment 8.0%)",
            ),
            nowElapsedMs = 1_000L,
        )
        assertFalse(autoTroubleCannotSwitch.showSwitchToHttp)

        val explicitTroubleWhileAlreadyHttp = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.WebRtc,
                activeTransport = PlaybackTransport.Http,
                webRtcTrouble = true,
                webRtcTroubleReason = "WebRTC connection lost",
            ),
            nowElapsedMs = 1_000L,
        )
        assertFalse(explicitTroubleWhileAlreadyHttp.showSwitchToHttp)
        assertFalse(explicitTroubleWhileAlreadyHttp.status.contains("Switch to HTTP"))
        assertTrue(explicitTroubleWhileAlreadyHttp.status.contains("Saved preference is WebRTC"))
        assertTrue(explicitTroubleWhileAlreadyHttp.status.contains("applies on the next playback start"))

        val verifying = buildConnectionDetails(
            AppUiState(
                auth = AuthState.Main,
                transportPreference = PlaybackTransportPreference.Auto,
                activeTransport = PlaybackTransport.WebRtc,
                autoRecoveryVerifying = true,
                transportFallbackReason = "WebRTC audio degraded (concealment 8.0%)",
                webRtcStats = WebRtcStatsUi(
                    sample = WebRtcRtpStats(packetsReceived = 10L, bytesReceived = 100L),
                    window = WebRtcQualityWindow(spanMs = 4_000L),
                    observedAtElapsedMs = 1_000L,
                    live = true,
                ),
            ),
            nowElapsedMs = 1_500L,
        )
        assertTrue(verifying.status.contains("Testing WebRTC"))
        assertTrue(verifying.status.contains("recovery"))
        assertFalse(verifying.status.contains("recovered"))
        assertFalse(verifying.showSwitchToHttp)
    }
}

// Minimal receive-only WebRTC playback transport. The web client is always the
// offerer and never captures local media: it negotiates one recvonly audio
// transceiver with no ICE servers, gathers host candidates once, and sends a
// single non-trickle offer. Signaling/SDP is kept inside this module and the
// store's offer callback; it is never logged, rendered or persisted.

export const WEBRTC_STATUS_PATH = "/api/webrtc/status";
export const WEBRTC_OFFER_PATH = "/api/webrtc/offer";
export const WEBRTC_ICE_GATHER_TIMEOUT_MS = 3500;
export const WEBRTC_CONNECT_TIMEOUT_MS = 10000;
export const WEBRTC_DISCONNECT_TIMEOUT_MS = 3000;
export const WEBRTC_STATS_INTERVAL_MS = 1000;
export const WEBRTC_STATS_STALE_MS = 3000;
export const WEBRTC_SILENCE_TIMEOUT_MS = 5000;
export const WEBRTC_DEGRADE_WINDOW_MS = 10000;
/** Allow small timer jitter but never let a sparse/stale window stretch far past 10 s. */
export const WEBRTC_DEGRADE_WINDOW_SLACK_MS = 2000;
/** Minimum interval evidence before a loss/concealment percentage is actionable. */
export const WEBRTC_DEGRADE_MIN_PACKETS = 50;
export const WEBRTC_DEGRADE_MIN_SAMPLES = 4800;
export const WEBRTC_DEGRADE_THRESHOLD_PERCENT = 3;
export const WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS = 30000;
export const WEBRTC_AUTO_RETRY_MAX_COOLDOWN_MS = 300000;
export const WEBRTC_AUTO_RETRY_STABLE_MS = 60000;
export const WEBRTC_MAX_SDP_LENGTH = 65536;

export interface RtcOffer {
  type: "offer";
  sdp: string;
}

export interface RtcAnswer {
  type: "answer";
  sdp: string;
}

export type WebRtcFailureReason =
  | "unsupported"
  | "offer-failed"
  | "ice-timeout"
  | "offer-request-failed"
  | "invalid-answer"
  | "remote-description-failed"
  | "track-unavailable"
  | "connection-failed"
  | "connection-timeout"
  | "track-ended"
  | "media-stalled";

export interface WebRtcStatsSummary {
  jitterBufferMs: number | null;
  jitterMs: number | null;
  packetsReceived: number;
  packetsLost: number | null;
  bytesReceived: number;
  audioLevel: number | null;
  concealedSamples: number | null;
  totalSamplesReceived: number | null;
}

export interface WebRtcStatsSample {
  at: number;
  packetsReceived: number;
  packetsLost: number | null;
  concealedSamples: number | null;
  totalSamplesReceived: number | null;
}

export interface WebRtcWindowMetrics {
  /** Time between the rolling baseline and the latest sample. */
  windowMs: number;
  packetsReceivedDelta: number;
  packetsLostDelta: number | null;
  totalSamplesReceivedDelta: number | null;
  concealedSamplesDelta: number | null;
  lossPercent: number | null;
  concealmentPercent: number | null;
}

export interface WebRtcPlaybackSessionOptions {
  postOffer: (offer: RtcOffer, signal: AbortSignal) => Promise<unknown>;
  onTrack: (stream: MediaStream, track: MediaStreamTrack | null) => void;
  onFailure: (reason: WebRtcFailureReason) => void;
  onStats?: (stats: WebRtcStatsSummary | null) => void;
  onConnected?: () => void;
  isCurrent?: () => boolean;
  iceGatherTimeoutMs?: number;
  connectTimeoutMs?: number;
  disconnectTimeoutMs?: number;
  statsIntervalMs?: number;
}

export class WebRtcStaleError extends Error {
  constructor() {
    super("stale WebRTC session");
    this.name = "WebRtcStaleError";
  }
}

export function isWebRtcStaleError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "WebRtcStaleError");
}

export function readWebRtcStatus(payload: unknown): boolean | null {
  if (!payload || typeof payload !== "object") return null;
  const enabled = (payload as { enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : null;
}

export function readWebRtcAnswer(payload: unknown): RtcAnswer | null {
  if (!payload || typeof payload !== "object") return null;
  const { type, sdp } = payload as { type?: unknown; sdp?: unknown };
  if (type !== "answer") return null;
  if (typeof sdp !== "string") return null;
  const trimmed = sdp.trim();
  if (!trimmed || trimmed.length > WEBRTC_MAX_SDP_LENGTH) return null;
  return { type: "answer", sdp };
}

function isUsableOfferSdp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= WEBRTC_MAX_SDP_LENGTH;
}

/** Keep audio codec preference on Opus when the browser exposes capabilities. */
function preferOpus(transceiver: RTCRtpTransceiver | null): void {
  if (!transceiver || typeof transceiver.setCodecPreferences !== "function") return;
  try {
    if (typeof RTCRtpReceiver === "undefined" || typeof RTCRtpReceiver.getCapabilities !== "function") {
      return;
    }
    const capabilities = RTCRtpReceiver.getCapabilities("audio");
    const opus = (capabilities?.codecs || []).filter(
      (codec) => typeof codec.mimeType === "string" && codec.mimeType.toLowerCase() === "audio/opus",
    );
    if (opus.length) transceiver.setCodecPreferences(opus);
  } catch {
    // Codec preference is an optimization; the browser default is still valid.
  }
}

function optionalNonNegative(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * Extract inbound audio latency/liveness/quality fields without retaining raw
 * stats. WebRTC-specific measurements are nullable so the UI can distinguish a
 * missing metric from a genuine zero.
 */
export function summarizeWebRtcStats(report: unknown): WebRtcStatsSummary | null {
  if (!report || typeof report !== "object") return null;
  const parent = report as { forEach?: (callback: (value: unknown) => void) => void };
  if (typeof parent.forEach !== "function") return null;
  let found: WebRtcStatsSummary | null = null;
  parent.forEach((raw) => {
    if (!raw || typeof raw !== "object") return;
    const stat = raw as Record<string, unknown>;
    if (stat.type !== "inbound-rtp") return;
    if (stat.kind !== "audio" && stat.mediaType !== "audio") return;
    if (found) return;
    const delay = optionalNonNegative(stat.jitterBufferDelay);
    const emitted = optionalNonNegative(stat.jitterBufferEmittedCount);
    const jitter = optionalNonNegative(stat.jitter);
    const packets = optionalNonNegative(stat.packetsReceived);
    const lost = optionalNonNegative(stat.packetsLost);
    const bytes = optionalNonNegative(stat.bytesReceived);
    const concealed = optionalNonNegative(stat.concealedSamples);
    const totalSamples = optionalNonNegative(stat.totalSamplesReceived);
    const audioLevel = Number(stat.audioLevel);
    found = {
      jitterBufferMs: delay !== null && emitted !== null && emitted > 0 ? (delay / emitted) * 1000 : null,
      jitterMs: jitter !== null ? jitter * 1000 : null,
      packetsReceived: packets ?? 0,
      packetsLost: lost,
      bytesReceived: bytes ?? 0,
      audioLevel: stat.audioLevel !== undefined && Number.isFinite(audioLevel) ? audioLevel : null,
      concealedSamples: concealed,
      totalSamplesReceived: totalSamples,
    };
  });
  return found;
}

/**
 * Evaluate quality from interval deltas over a rolling window. Lifetime totals
 * are deliberately never used: a poor connection hours ago must not trigger a
 * fallback now, and a counter reset starts a fresh observation window.
 */
export function evaluateWebRtcWindow(
  samples: readonly WebRtcStatsSample[],
  windowMs = WEBRTC_DEGRADE_WINDOW_MS,
): WebRtcWindowMetrics | null {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const latest = samples[samples.length - 1];
  if (!latest || !Number.isFinite(latest.at)) return null;
  const cutoff = latest.at - windowMs;
  // Pick the newest baseline that is at least one full window old, keeping the
  // measured interval close to windowMs instead of stretching to an old sample.
  let baseline: WebRtcStatsSample | null = null;
  for (const sample of samples) {
    if (!sample || !Number.isFinite(sample.at)) continue;
    if (sample.at <= cutoff) baseline = sample;
    else break;
  }
  if (!baseline) return null;
  const span = latest.at - baseline.at;
  if (span < windowMs || span > windowMs + WEBRTC_DEGRADE_WINDOW_SLACK_MS) return null;

  if (latest.packetsReceived < baseline.packetsReceived) return null;
  const packetsReceivedDelta = latest.packetsReceived - baseline.packetsReceived;

  let packetsLostDelta: number | null = null;
  let lossPercent: number | null = null;
  if (
    latest.packetsLost !== null &&
    baseline.packetsLost !== null &&
    latest.packetsLost >= baseline.packetsLost
  ) {
    packetsLostDelta = latest.packetsLost - baseline.packetsLost;
    const total = packetsLostDelta + packetsReceivedDelta;
    if (total >= WEBRTC_DEGRADE_MIN_PACKETS) {
      lossPercent = (packetsLostDelta / total) * 100;
    }
  }

  let totalSamplesReceivedDelta: number | null = null;
  let concealedSamplesDelta: number | null = null;
  let concealmentPercent: number | null = null;
  if (
    latest.concealedSamples !== null &&
    baseline.concealedSamples !== null &&
    latest.totalSamplesReceived !== null &&
    baseline.totalSamplesReceived !== null &&
    latest.totalSamplesReceived >= baseline.totalSamplesReceived &&
    latest.concealedSamples >= baseline.concealedSamples
  ) {
    totalSamplesReceivedDelta = latest.totalSamplesReceived - baseline.totalSamplesReceived;
    concealedSamplesDelta = latest.concealedSamples - baseline.concealedSamples;
    // totalSamplesReceived includes concealed samples, so this is the share of
    // received audio samples that the decoder had to conceal. Require enough
    // samples first so a single glitch in a tiny interval cannot look like 100%.
    if (totalSamplesReceivedDelta >= WEBRTC_DEGRADE_MIN_SAMPLES) {
      concealmentPercent = (concealedSamplesDelta / totalSamplesReceivedDelta) * 100;
    }
  }

  return {
    windowMs: span,
    packetsReceivedDelta,
    packetsLostDelta,
    totalSamplesReceivedDelta,
    concealedSamplesDelta,
    lossPercent,
    concealmentPercent,
  };
}

export function webRtcDegradationReason(
  metrics: WebRtcWindowMetrics | null,
  thresholdPercent = WEBRTC_DEGRADE_THRESHOLD_PERCENT,
): "packet-loss" | "concealment" | "" {
  if (!metrics) return "";
  const loss = metrics.lossPercent ?? 0;
  const concealment = metrics.concealmentPercent ?? 0;
  const lossBad = loss >= thresholdPercent;
  const concealmentBad = concealment >= thresholdPercent;
  if (lossBad && concealmentBad) return concealment > loss ? "concealment" : "packet-loss";
  if (lossBad) return "packet-loss";
  if (concealmentBad) return "concealment";
  return "";
}

function peerConnectionConstructor(): typeof RTCPeerConnection | null {
  const scope = globalThis as unknown as { RTCPeerConnection?: typeof RTCPeerConnection };
  return typeof scope.RTCPeerConnection === "function" ? scope.RTCPeerConnection : null;
}

/**
 * One short-lived RTCPeerConnection. Every async continuation and event handler
 * checks `isAlive()`, and store callbacks also check their own token, so a
 * superseded/closed peer can never attach media or fail a newer session.
 */
export class WebRtcPlaybackSession {
  private options: WebRtcPlaybackSessionOptions;
  private pc: RTCPeerConnection | null = null;
  private disposed = false;
  private failed = false;
  private abortController = new AbortController();
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private trackDelivered = false;
  private connected = false;
  private waitingIce: (() => void) | null = null;
  private boundEvents: Array<[string, (event: unknown) => void]> = [];
  private propertyEvents: string[] = [];

  constructor(options: WebRtcPlaybackSessionOptions) {
    this.options = options;
  }

  private isAlive(): boolean {
    if (this.disposed || this.failed) return false;
    try {
      return this.options.isCurrent ? this.options.isCurrent() : true;
    } catch {
      return false;
    }
  }

  private fail(reason: WebRtcFailureReason): void {
    if (this.disposed || this.failed) return;
    this.failed = true;
    this.disposeInternal();
    try {
      this.options.onFailure(reason);
    } catch {
      // Store callbacks handle their own failures.
    }
  }

  private disposeInternal(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.waitingIce = null;
    try {
      this.abortController.abort();
    } catch {
      // Ignore abort errors.
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      for (const [name, handler] of this.boundEvents.splice(0)) {
        try {
          pc.removeEventListener?.(name, handler as EventListener);
        } catch {
          // Ignore unsupported event targets.
        }
      }
      for (const name of this.propertyEvents.splice(0)) {
        try {
          (pc as unknown as Record<string, unknown>)[`on${name}`] = null;
        } catch {
          // Ignore read-only properties.
        }
      }
      try {
        pc.close();
      } catch {
        // Best effort.
      }
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposeInternal();
  }

  private clearConnectTimer(): void {
    if (!this.connectTimer) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private clearDisconnectTimer(): void {
    if (!this.disconnectTimer) return;
    clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }

  private clearStatsTimer(): void {
    if (!this.statsTimer) return;
    clearInterval(this.statsTimer);
    this.statsTimer = null;
  }

  private bindEvent(name: string, handler: (event: unknown) => void): void {
    const pc = this.pc;
    if (!pc) return;
    // Register once: prefer EventTarget listeners (MDN-recommended), and only
    // fall back to the on* property when addEventListener is unavailable.
    if (typeof pc.addEventListener === "function") {
      try {
        pc.addEventListener(name, handler as EventListener);
        this.boundEvents.push([name, handler]);
        return;
      } catch {
        // Fall through to property binding.
      }
    }
    try {
      (pc as unknown as Record<string, unknown>)[`on${name}`] = handler;
      this.propertyEvents.push(name);
    } catch {
      // Ignore read-only properties.
    }
  }

  async start(): Promise<void> {
    if (!this.isAlive()) return;
    const Ctor = peerConnectionConstructor();
    if (!Ctor) {
      this.fail("unsupported");
      return;
    }
    let pc: RTCPeerConnection;
    try {
      // Empty ICE server list: host candidates only (local/tailnet UDP). No
      // public STUN/TURN and no local media capture.
      pc = new Ctor({ iceServers: [] });
    } catch {
      this.fail("offer-failed");
      return;
    }
    this.pc = pc;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.isAlive() && !this.trackDelivered) this.fail("connection-timeout");
    }, this.options.connectTimeoutMs ?? WEBRTC_CONNECT_TIMEOUT_MS);

    const onIceGathering = () => {
      if (!this.isAlive() || !this.pc) return;
      if (this.pc.iceGatheringState === "complete") this.waitingIce?.();
    };
    const onIceCandidate = (event: unknown) => {
      if (!this.isAlive()) return;
      const candidate = (event as { candidate?: unknown } | null)?.candidate;
      // A null candidate signals that gathering finished in non-trickle mode.
      if (candidate === null) this.waitingIce?.();
    };
    this.bindEvent("icegatheringstatechange", onIceGathering);
    this.bindEvent("icecandidate", onIceCandidate);

    const onTrack = (event: unknown) => {
      if (!this.isAlive() || this.trackDelivered) return;
      const trackEvent = event as { track?: MediaStreamTrack | null; streams?: MediaStream[] | null } | null;
      const track = trackEvent?.track || null;
      if (track && track.kind && track.kind !== "audio") return;
      let stream = trackEvent?.streams && trackEvent.streams.length ? trackEvent.streams[0] : null;
      if (!stream && track) {
        try {
          if (typeof MediaStream === "function") stream = new MediaStream([track]);
        } catch {
          stream = null;
        }
      }
      if (!stream) {
        this.fail("track-unavailable");
        return;
      }
      this.trackDelivered = true;
      this.clearConnectTimer();
      if (track) {
        const onEnded = () => {
          if (this.isAlive() && this.trackDelivered) this.fail("track-ended");
        };
        try {
          track.addEventListener?.("ended", onEnded);
        } catch {
          // Ignore.
        }
        try {
          track.onended = onEnded;
        } catch {
          // Ignore.
        }
      }
      this.startStats();
      try {
        this.options.onTrack(stream, track);
      } catch {
        this.fail("track-unavailable");
      }
    };
    this.bindEvent("track", onTrack);

    const markConnected = () => {
      this.clearDisconnectTimer();
      if (!this.connected) {
        this.connected = true;
        try {
          this.options.onConnected?.();
        } catch {
          // Ignore callbacks.
        }
      }
      this.startStats();
    };
    const onConnectionState = () => {
      if (!this.isAlive() || !this.pc) return;
      const state = this.pc.connectionState;
      if (state === "connected") {
        markConnected();
      } else if (state === "failed" || state === "closed") {
        this.fail("connection-failed");
      } else if (state === "disconnected") {
        this.scheduleDisconnectFailure();
      }
    };
    const onIceConnectionState = () => {
      if (!this.isAlive() || !this.pc) return;
      const state = this.pc.iceConnectionState;
      if (state === "connected" || state === "completed") {
        markConnected();
      } else if (state === "failed") {
        this.fail("connection-failed");
      } else if (state === "disconnected") {
        this.scheduleDisconnectFailure();
      }
    };
    this.bindEvent("connectionstatechange", onConnectionState);
    this.bindEvent("iceconnectionstatechange", onIceConnectionState);

    try {
      const transceiver = pc.addTransceiver("audio", { direction: "recvonly" });
      preferOpus(transceiver);
      if (!this.isAlive()) return;
      const offer = await pc.createOffer();
      if (!this.isAlive()) return;
      if (!offer || !isUsableOfferSdp(offer.sdp)) {
        this.fail("offer-failed");
        return;
      }
      await pc.setLocalDescription(offer);
      if (!this.isAlive()) return;
      const gathered = await this.waitForIceGathering(pc);
      if (!this.isAlive()) return;
      if (!gathered) {
        this.fail("ice-timeout");
        return;
      }
      const local = pc.localDescription as RTCSessionDescription | null | undefined;
      const sdp =
        local && isUsableOfferSdp(local.sdp) ? local.sdp : (offer.sdp as string);
      if (!isUsableOfferSdp(sdp)) {
        this.fail("offer-failed");
        return;
      }
      let answerPayload: unknown;
      try {
        answerPayload = await this.options.postOffer(
          { type: "offer", sdp },
          this.abortController.signal,
        );
      } catch (error) {
        if (isWebRtcStaleError(error) || !this.isAlive()) {
          this.close();
          return;
        }
        this.fail("offer-request-failed");
        return;
      }
      if (!this.isAlive()) return;
      const answer = readWebRtcAnswer(answerPayload);
      if (!answer) {
        this.fail("invalid-answer");
        return;
      }
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      } catch {
        this.fail("remote-description-failed");
        return;
      }
    } catch {
      if (this.isAlive()) this.fail("offer-failed");
    }
  }

  private waitForIceGathering(pc: RTCPeerConnection): Promise<boolean> {
    if (pc.iceGatheringState === "complete") return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.waitingIce === onDone) this.waitingIce = null;
        resolve(ok);
      };
      const onDone = () => finish(true);
      this.waitingIce = onDone;
      timer = setTimeout(
        () => finish(false),
        this.options.iceGatherTimeoutMs ?? WEBRTC_ICE_GATHER_TIMEOUT_MS,
      );
    });
  }

  private scheduleDisconnectFailure(): void {
    if (this.disconnectTimer || !this.isAlive()) return;
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (!this.isAlive() || !this.pc) return;
      const state = this.pc.connectionState;
      const ice = this.pc.iceConnectionState;
      if (state === "disconnected" || ice === "disconnected") this.fail("connection-failed");
    }, this.options.disconnectTimeoutMs ?? WEBRTC_DISCONNECT_TIMEOUT_MS);
  }

  private startStats(): void {
    if (this.statsTimer || !this.isAlive() || !this.pc) return;
    void this.pollStats();
    this.statsTimer = setInterval(() => {
      void this.pollStats();
    }, this.options.statsIntervalMs ?? WEBRTC_STATS_INTERVAL_MS);
  }

  private async pollStats(): Promise<void> {
    if (!this.isAlive() || !this.pc) return;
    const pc = this.pc;
    if (typeof pc.getStats !== "function") {
      this.options.onStats?.(null);
      return;
    }
    try {
      const report = await pc.getStats();
      if (!this.isAlive() || this.pc !== pc) return;
      this.options.onStats?.(summarizeWebRtcStats(report));
    } catch {
      if (!this.isAlive() || this.pc !== pc) return;
      // A missing/failed report is reported as no inbound activity; the store
      // applies a bounded silence timeout rather than trusting connectionState.
      this.options.onStats?.(null);
    }
  }
}

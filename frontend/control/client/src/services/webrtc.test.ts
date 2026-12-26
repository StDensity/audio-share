import { afterEach, describe, expect, test, vi } from "vitest";
import {
  WEBRTC_DEGRADE_WINDOW_MS,
  WebRtcPlaybackSession,
  WebRtcStaleError,
  evaluateWebRtcWindow,
  readWebRtcAnswer,
  readWebRtcStatus,
  summarizeWebRtcStats,
  webRtcDegradationReason,
  type WebRtcFailureReason,
  type WebRtcStatsSample,
} from "./webrtc";
import { FakePeerConnection, FakeStream, FakeTrack } from "../test/fakeWebRtc";

afterEach(() => {
  FakePeerConnection.instances = [];
  FakePeerConnection.autoGather = true;
  FakePeerConnection.statsReport = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WebRTC contract helpers", () => {
  test("status and answer parsing accept only the documented shapes", () => {
    expect(readWebRtcStatus({ enabled: true })).toBe(true);
    expect(readWebRtcStatus({ enabled: false })).toBe(false);
    expect(readWebRtcStatus({ enabled: "true" })).toBeNull();
    expect(readWebRtcStatus(null)).toBeNull();

    expect(readWebRtcAnswer({ type: "answer", sdp: "v=0\r\n" })).toEqual({
      type: "answer",
      sdp: "v=0\r\n",
    });
    expect(readWebRtcAnswer({ type: "offer", sdp: "v=0\r\n" })).toBeNull();
    expect(readWebRtcAnswer({ type: "answer", sdp: "" })).toBeNull();
    expect(readWebRtcAnswer({ type: "answer", sdp: "x".repeat(70000) })).toBeNull();
    expect(readWebRtcAnswer("not-json")).toBeNull();
  });

  test("stats summary reads inbound audio jitter buffer, loss and concealment", () => {
    const report = new Map<string, unknown>([
      [
        "in-1",
        {
          type: "inbound-rtp",
          kind: "audio",
          jitterBufferDelay: 0.24,
          jitterBufferEmittedCount: 120,
          jitter: 0.012,
          packetsReceived: 400,
          packetsLost: 12,
          bytesReceived: 32000,
          audioLevel: 0.5,
          concealedSamples: 480,
          totalSamplesReceived: 192000,
        },
      ],
    ]);
    expect(summarizeWebRtcStats(report)).toEqual({
      jitterBufferMs: 2,
      jitterMs: 12,
      packetsReceived: 400,
      packetsLost: 12,
      bytesReceived: 32000,
      audioLevel: 0.5,
      concealedSamples: 480,
      totalSamplesReceived: 192000,
    });
    expect(summarizeWebRtcStats(null)).toBeNull();
    expect(summarizeWebRtcStats(new Map())).toBeNull();
  });

  test("stats summary keeps missing WebRTC-only metrics missing instead of zero", () => {
    const report = new Map<string, unknown>([
      [
        "in-1",
        {
          type: "inbound-rtp",
          mediaType: "audio",
          packetsReceived: 100,
          bytesReceived: 8000,
        },
      ],
    ]);
    expect(summarizeWebRtcStats(report)).toEqual({
      jitterBufferMs: null,
      jitterMs: null,
      packetsReceived: 100,
      packetsLost: null,
      bytesReceived: 8000,
      audioLevel: null,
      concealedSamples: null,
      totalSamplesReceived: null,
    });
  });

  test("rolling window uses interval deltas, not lifetime totals, and flags >=3%", () => {
    const sample = (
      at: number,
      packetsReceived: number,
      packetsLost: number | null,
      concealedSamples: number | null,
      totalSamplesReceived: number | null,
    ): WebRtcStatsSample => ({
      at,
      packetsReceived,
      packetsLost,
      concealedSamples,
      totalSamplesReceived,
    });

    // Old lifetime loss is large, but the 10 s interval has no new loss.
    const healthy = [
      sample(0, 500, 500, 100, 48_000),
      sample(5_000, 750, 500, 100, 72_000),
      sample(10_000, 1000, 500, 100, 96_000),
    ];
    const healthyWindow = evaluateWebRtcWindow(healthy);
    expect(healthyWindow).toMatchObject({
      windowMs: 10_000,
      packetsReceivedDelta: 500,
      packetsLostDelta: 0,
      lossPercent: 0,
      concealmentPercent: 0,
    });
    expect(webRtcDegradationReason(healthyWindow)).toBe("");

    // 30 lost of (900 received + 30 lost) = 3.23% in the interval.
    const lossy = evaluateWebRtcWindow([
      sample(0, 100, 10, 0, 48_000),
      sample(10_000, 1000, 40, 0, 96_000),
    ]);
    expect(lossy?.lossPercent).toBeCloseTo((30 / 930) * 100, 5);
    expect(webRtcDegradationReason(lossy)).toBe("packet-loss");

    // 3% concealed samples over the interval.
    const concealed = evaluateWebRtcWindow([
      sample(0, 100, 10, 100, 48_000),
      sample(10_000, 1000, 10, 1540, 96_000),
    ]);
    expect(concealed?.concealmentPercent).toBe(3);
    expect(webRtcDegradationReason(concealed)).toBe("concealment");

    // Below the window span there is not enough evidence yet.
    expect(evaluateWebRtcWindow([sample(0, 0, 0, 0, 0), sample(9_999, 1000, 500, 500, 48_000)])).toBeNull();
    // A full window is chosen near 10 s even with an older history sample.
    expect(evaluateWebRtcWindow([sample(0, 0, 0, 0, 0), sample(5_000, 0, 0, 0, 0), sample(15_000, 500, 0, 0, 48_000)])?.windowMs).toBe(10_000);
    // Sparse history must not stretch the nominal 10 s window across a stale gap.
    expect(evaluateWebRtcWindow([sample(0, 100, 0, 0, 48_000), sample(15_000, 1100, 100, 0, 96_000)])).toBeNull();
    // Tiny intervals cannot trigger a percentage even at 50% loss/concealment.
    const tiny = evaluateWebRtcWindow([
      sample(0, 10, 0, 0, 48_000),
      sample(10_000, 12, 1, 2, 48_002),
    ]);
    expect(tiny?.lossPercent).toBeNull();
    expect(tiny?.concealmentPercent).toBeNull();
    expect(webRtcDegradationReason(tiny)).toBe("");
    expect(WEBRTC_DEGRADE_WINDOW_MS).toBe(10_000);
  });

  test("rolling window ignores counter resets and missing metrics honestly", () => {
    const reset = evaluateWebRtcWindow([
      { at: 0, packetsReceived: 1000, packetsLost: 100, concealedSamples: 500, totalSamplesReceived: 48_000 },
      { at: 10_000, packetsReceived: 100, packetsLost: 0, concealedSamples: 0, totalSamplesReceived: 4_800 },
    ]);
    expect(reset).toBeNull();

    const missing = evaluateWebRtcWindow([
      { at: 0, packetsReceived: 1000, packetsLost: null, concealedSamples: null, totalSamplesReceived: null },
      { at: 10_000, packetsReceived: 2000, packetsLost: null, concealedSamples: null, totalSamplesReceived: null },
    ]);
    expect(missing).toMatchObject({ lossPercent: null, concealmentPercent: null });
    expect(webRtcDegradationReason(missing)).toBe("");
  });
});

function answerPayload(sdp = "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n") {
  return { type: "answer", sdp };
}

describe("WebRtcPlaybackSession", () => {
  test("gathers ICE once, posts one non-trickle recvonly offer and attaches the remote stream", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    FakePeerConnection.autoGather = false;
    const pc = FakePeerConnection;
    const track = new FakeTrack();
    const stream = new FakeStream([track]);
    const offers: Array<{ type: string; sdp: string }> = [];
    const onTrack = vi.fn();
    const onFailure = vi.fn();
    const session = new WebRtcPlaybackSession({
      postOffer: async (offer) => {
        offers.push(offer);
        return answerPayload();
      },
      onTrack,
      onFailure,
    });

    const starting = session.start();
    await vi.waitFor(() => expect(pc.instances[0]?.localDescription?.type).toBe("offer"));
    const peer = pc.instances[0];
    expect(peer).toBeTruthy();
    expect(peer.config.iceServers).toEqual([]);
    expect(peer.transceivers).toEqual([
      expect.objectContaining({ kind: "audio", init: { direction: "recvonly" } }),
    ]);
    expect(offers).toHaveLength(0);
    expect(peer.localDescription?.type).toBe("offer");

    peer.completeIceGathering();
    await starting;
    expect(offers).toEqual([{ type: "offer", sdp: peer.localDescription?.sdp }]);
    expect(peer.remoteDescription).toEqual({
      type: "answer",
      sdp: answerPayload().sdp,
    });
    expect(peer.candidatesAdded).toEqual([]);

    peer.emitTrack(stream, track);
    expect(onTrack).toHaveBeenCalledTimes(1);
    expect(onTrack.mock.calls[0][0]).toBe(stream);
    expect(onFailure).not.toHaveBeenCalled();
    session.close();
    expect(peer.closed).toBe(true);
  });

  test("times out an incomplete gather and closes the peer", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    FakePeerConnection.autoGather = false;
    const reasons: WebRtcFailureReason[] = [];
    const session = new WebRtcPlaybackSession({
      postOffer: vi.fn(async () => answerPayload()),
      onTrack: vi.fn(),
      onFailure: (reason) => reasons.push(reason),
      iceGatherTimeoutMs: 5,
    });
    await session.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reasons).toEqual(["ice-timeout"]);
    expect(FakePeerConnection.instances[0].closed).toBe(true);
  });

  test("rejects malformed answers without exposing SDP text", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const reasons: WebRtcFailureReason[] = [];
    const session = new WebRtcPlaybackSession({
      postOffer: async () => ({ type: "answer", sdp: "" }),
      onTrack: vi.fn(),
      onFailure: (reason) => reasons.push(reason),
    });
    await session.start();
    expect(reasons).toEqual(["invalid-answer"]);
    expect(FakePeerConnection.instances[0].closed).toBe(true);
    expect(FakePeerConnection.instances[0].remoteDescription).toBeNull();
  });

  test("ignores late answers and track events after close", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    let resolveOffer!: (value: unknown) => void;
    const onTrack = vi.fn();
    const onFailure = vi.fn();
    const session = new WebRtcPlaybackSession({
      postOffer: () =>
        new Promise((resolve) => {
          resolveOffer = resolve;
        }),
      onTrack,
      onFailure,
    });
    const starting = session.start();
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(1));
    const peer = FakePeerConnection.instances[0];
    await vi.waitFor(() => expect(resolveOffer).toBeTypeOf("function"));
    session.close();
    resolveOffer(answerPayload());
    await starting;
    peer.emitTrack(new FakeStream());
    expect(onTrack).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(peer.remoteDescription).toBeNull();
    expect(peer.closed).toBe(true);
  });

  test("treats a stale answer error as silent cancellation", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const onFailure = vi.fn();
    const session = new WebRtcPlaybackSession({
      postOffer: async () => {
        throw new WebRtcStaleError();
      },
      onTrack: vi.fn(),
      onFailure,
    });
    await session.start();
    expect(onFailure).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances[0].closed).toBe(true);
  });

  test("fails once when the connection fails or the track ends", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const reasons: WebRtcFailureReason[] = [];
    const session = new WebRtcPlaybackSession({
      postOffer: async () => answerPayload(),
      onTrack: vi.fn(),
      onFailure: (reason) => reasons.push(reason),
    });
    await session.start();
    const peer = FakePeerConnection.instances[0];
    peer.setConnectionState("failed");
    peer.setConnectionState("failed");
    expect(reasons).toEqual(["connection-failed"]);
    expect(peer.closed).toBe(true);
  });

  test("deduplicates connection callbacks and registers event listeners once", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const onConnected = vi.fn();
    const session = new WebRtcPlaybackSession({
      postOffer: async () => answerPayload(),
      onTrack: vi.fn(),
      onFailure: vi.fn(),
      onConnected,
    });
    await session.start();
    const peer = FakePeerConnection.instances[0];
    expect(peer.handlers.get("track")?.size).toBe(1);
    expect(peer.handlers.get("connectionstatechange")?.size).toBe(1);
    expect(peer.ontrack).toBeNull();
    peer.setConnectionState("connected");
    peer.setIceConnectionState("connected");
    peer.setConnectionState("connected");
    expect(onConnected).toHaveBeenCalledTimes(1);
    session.close();
    expect(peer.ontrack).toBeNull();
  });

  test("connected peer without a remote track still hits the bounded connect timeout", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const reasons: WebRtcFailureReason[] = [];
    const session = new WebRtcPlaybackSession({
      postOffer: async () => answerPayload(),
      onTrack: vi.fn(),
      onFailure: (reason) => reasons.push(reason),
      connectTimeoutMs: 10,
    });
    await session.start();
    const peer = FakePeerConnection.instances[0];
    peer.setConnectionState("connected");
    await vi.waitFor(() => expect(reasons).toEqual(["connection-timeout"]));
    expect(peer.closed).toBe(true);
  });

  test("reports missing stats as null so the store can enforce silence timeout", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const stats: Array<unknown> = [];
    const session = new WebRtcPlaybackSession({
      postOffer: async () => answerPayload(),
      onTrack: vi.fn(),
      onFailure: vi.fn(),
      onStats: (summary) => stats.push(summary),
      statsIntervalMs: 10,
    });
    await session.start();
    FakePeerConnection.statsReport = null;
    FakePeerConnection.instances[0].emitTrack(new FakeStream());
    await vi.waitFor(() => expect(stats.length).toBeGreaterThan(0));
    expect(stats[0]).toBeNull();
    session.close();
  });

  test("fails when the remote audio track ends", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const reasons: WebRtcFailureReason[] = [];
    const track = new FakeTrack();
    const stream = new FakeStream([track]);
    const session = new WebRtcPlaybackSession({
      postOffer: async () => answerPayload(),
      onTrack: vi.fn(),
      onFailure: (reason) => reasons.push(reason),
    });
    await session.start();
    FakePeerConnection.instances[0].emitTrack(stream, track);
    track.end();
    expect(reasons).toEqual(["track-ended"]);
    expect(FakePeerConnection.instances[0].closed).toBe(true);
  });
});

import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "../App";
import { ControlContext } from "../ControlContext";
import { PlayerView } from "../views/PlayerView";
import { SettingsView } from "../views/SettingsView";
import { ControlStore } from "./ControlStore";
import {
  TRANSPORT_PREFERENCE_KEY,
  WEBRTC_PREFERENCE_KEY,
  storageGet,
} from "../services/storage";
import {
  WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS,
  WEBRTC_STATS_STALE_MS,
  type WebRtcStatsSummary,
} from "../services/webrtc";
import type { StatePayload, TransportPreference } from "../types";
import { FakePeerConnection, FakeStream, fakeAudioElement } from "../test/fakeWebRtc";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    track: {
      title: "Mock Track One",
      artist: "Mock Artist",
      album: "Mock Album",
      durationMs: 200_000,
      trackId: "mock:track:1",
    },
    positionMs: 42_000,
    volume: 0.8,
    repeat: "none",
    capabilities: caps,
    stream: { container: "ogg", codec: "opus", bitrateKbps: 128, sampleRate: 48_000, channels: 2 },
    reconciled: true,
    lifecycle: { state: "ready", idleTimeoutMs: 1_800_000 },
    ...overrides,
  };
}

function response(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null),
    },
    json: async () => data,
  } as unknown as Response;
}

type Call = { url: string; init?: RequestInit };

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers as Record<string, string>) || {};
}

function stats(overrides: Partial<WebRtcStatsSummary> = {}): WebRtcStatsSummary {
  return {
    jitterBufferMs: 12,
    jitterMs: 4,
    packetsReceived: 1000,
    packetsLost: 0,
    bytesReceived: 8000,
    audioLevel: 0.4,
    concealedSamples: 100,
    totalSamplesReceived: 48_000,
    ...overrides,
  };
}

function installClock(start = 10_000) {
  let current = start;
  vi.spyOn(performance, "now").mockImplementation(() => current);
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
      return current;
    },
  };
}

interface StoreInternals {
  listenerId: string;
  listenerDevicePrefix: string;
  lease: { leaseId: string; generation: number; streamPath: string; state: string; recovery: null };
  listenerState: string;
  phase3: boolean;
  leaseCheckedOnLoad: boolean;
  webrtcToken: number;
  webrtcProgressAt: number;
  onWebRtcStats: (token: number, stats: WebRtcStatsSummary | null) => void;
  audioWatchdog: () => void;
  onVisibilityChange: () => void;
  onNetworkChange: () => void;
  onOnline: () => void;
  attemptRecovery: () => Promise<void>;
  applyClaimResult: (data: unknown) => void;
  takeOverAndListen: (options?: { sendPlay?: boolean }) => Promise<void>;
  startAudio: (options?: { recovery?: boolean; forceHttp?: boolean }) => void;
  pendingTrackBoundary: { previousKey: string; nextKey: string } | null;
  maybeAutoRetryAtTrackBoundary: () => void;
}

const stores: ControlStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  FakePeerConnection.instances = [];
  FakePeerConnection.autoGather = true;
  FakePeerConnection.statsReport = null;
  document.cookie = "ra_control_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeStore(
  options: { preference?: TransportPreference; legacy?: string } = {},
): { store: ControlStore; fake: ReturnType<typeof fakeAudioElement>; internals: StoreInternals } {
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
  if (options.preference) localStorage.setItem(TRANSPORT_PREFERENCE_KEY, options.preference);
  if (options.legacy !== undefined) localStorage.setItem(WEBRTC_PREFERENCE_KEY, options.legacy);
  const store = new ControlStore();
  stores.push(store);
  const internals = store as unknown as StoreInternals;
  internals.listenerId = "listener-abcdefghijklmnop-1234";
  internals.listenerDevicePrefix = "listener-abcdefghijklmnop";
  internals.lease = {
    leaseId: "lease-1",
    generation: 3,
    streamPath: "/stream?lease=lease-1&generation=3",
    state: "active",
    recovery: null,
  };
  internals.listenerState = "active";
  internals.phase3 = true;
  internals.leaseCheckedOnLoad = true;
  store.activeView = "search";
  const fake = fakeAudioElement();
  store.attachAudio(fake.audio);
  store.applyState(fixture());
  return { store, fake, internals };
}

function installFetch(
  overrides: {
    enabled?: boolean;
    offer?: (body: unknown, call: number) => Promise<Response> | Response;
    claim?: () => Promise<Response> | Response;
  } = {},
) {
  const calls: Call[] = [];
  let offers = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const method = init?.method || "GET";
    if (url === "/api/webrtc/status") return response({ enabled: overrides.enabled ?? true });
    if (url === "/api/webrtc/offer") {
      offers += 1;
      const body = JSON.parse(String(init?.body || "{}"));
      if (overrides.offer) return overrides.offer(body, offers);
      return response({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" });
    }
    if (url === "/api/play") return response(fixture({ playing: true, playback: "playing" }));
    if (url === "/api/state") return response(fixture({ playing: true, playback: "playing" }));
    if (url === "/api/pause") {
      const body = JSON.parse(String(init?.body || "{}"));
      return response(fixture({ playing: false, playback: "idle", intent: body.intent }));
    }
    if (url === "/api/seek") {
      const body = JSON.parse(String(init?.body || "{}"));
      return response(fixture({ playing: true, playback: "playing", positionMs: body.positionMs }));
    }
    if (url === "/api/volume") {
      const body = JSON.parse(String(init?.body || "{}"));
      return response(fixture({ playing: true, playback: "playing", volume: body.volume }));
    }
    if (url === "/api/listener/claim") {
      if (overrides.claim) return overrides.claim();
      return response({
        leaseId: "lease-2",
        generation: 4,
        streamPath: "/stream?lease=lease-2&generation=4",
        state: "active",
        recovery: { windowMs: 30_000 },
        resumable: true,
        playing: true,
      });
    }
    if (url === "/api/track/liked") return response({ uri: "", liked: false });
    if (url === "/healthz") return response({ status: "ok", version: "1.2.3" });
    return response(fixture({ playing: true, playback: method === "POST" ? "playing" : "idle" }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls, offerCount: () => calls.filter((call) => call.url === "/api/webrtc/offer").length };
}

async function startAutoWebRtc(
  store: ControlStore,
  internals: StoreInternals,
  calls: Call[],
  expectedOffers = 1,
) {
  await store.loadWebRtcStatus();
  await store.togglePlay();
  await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(expectedOffers));
  const peer = FakePeerConnection.instances[expectedOffers - 1];
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.url === "/api/webrtc/offer")).toHaveLength(expectedOffers),
  );
  const stream = new FakeStream();
  peer.emitTrack(stream);
  await vi.waitFor(() => expect(store.playingLocally).toBe(true));
  // Let the session's initial missing-stats poll settle before manual samples.
  await Promise.resolve();
  await Promise.resolve();
  return { peer, stream, token: internals.webrtcToken };
}

async function startExplicitWebRtc(
  store: ControlStore,
  internals: StoreInternals,
  calls: Call[],
  expectedOffers = 1,
) {
  if (store.transportPreference === "webrtc") await store.loadWebRtcStatus();
  else await store.setTransportPreference("webrtc");
  await store.togglePlay();
  await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(expectedOffers));
  const peer = FakePeerConnection.instances[expectedOffers - 1];
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.url === "/api/webrtc/offer")).toHaveLength(expectedOffers),
  );
  const stream = new FakeStream();
  peer.emitTrack(stream);
  await vi.waitFor(() => expect(store.playingLocally).toBe(true));
  await Promise.resolve();
  await Promise.resolve();
  return { peer, stream, token: internals.webrtcToken };
}

async function pauseAndPlay(store: ControlStore) {
  await store.togglePlay(); // pause
  await store.togglePlay(); // play/resume
}

describe("transport preference and WebRTC startup", () => {
  test("Auto is the default, starts with WebRTC, and keeps one peer through track change and seek", async () => {
    document.cookie = "ra_control_csrf=csrf-test; path=/";
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    await store.loadWebRtcStatus();
    expect(store.transportPreference).toBe("auto");
    expect(store.webrtcAvailable).toBe(true);
    expect(store.webrtcPreferred).toBe(false);
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBeNull();

    const { peer, stream } = await startAutoWebRtc(store, internals, calls);
    const offerCall = calls.find((call) => call.url === "/api/webrtc/offer")!;
    expect(offerCall.init?.method).toBe("POST");
    expect(offerCall.init?.credentials).toBe("same-origin");
    expect(offerCall.init?.cache).toBe("no-store");
    expect(JSON.parse(String(offerCall.init?.body))).toEqual({ type: "offer", sdp: expect.any(String) });
    const headers = headersOf(offerCall.init);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Control-CSRF"]).toBe("csrf-test");
    expect(headers["X-Listener-Lease"]).toBe("lease-1");
    expect(headers["X-Listener-Generation"]).toBe("3");
    expect(headers["Origin"]).toBeUndefined();
    expect(peer.config.iceServers).toEqual([]);
    expect(peer.transceivers[0]).toMatchObject({ kind: "audio", init: { direction: "recvonly" } });
    expect(peer.remoteDescription?.type).toBe("answer");
    expect(fake.audio.srcObject).toBe(stream);
    expect(fake.audio.src).toBe("");
    expect(store.activeTransport).toBe("webrtc");
    expect(store.activeTransportLabel).toBe("WebRTC");
    expect(store.webrtcFallback).toBe(false);
    expect(JSON.stringify(store.diagSnapshot())).not.toMatch(/v=0|sdp|offer/i);

    // Track change keeps the same peer/remote stream.
    store.applyState(
      fixture({
        playing: true,
        playback: "playing",
        track: { title: "Next Track", trackId: "mock:track:2", durationMs: 180_000 },
        positionMs: 0,
      }),
    );
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(offerCount()).toBe(1);
    expect(peer.closed).toBe(false);
    expect(fake.audio.srcObject).toBe(stream);

    await store.seekTo(90_000);
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(offerCount()).toBe(1);
    expect(peer.closed).toBe(false);
    expect(store.state?.positionMs).toBe(90_000);

    await store.setVolume(0.35);
    expect(store.volumePercent).toBe(35);
    expect(store.applyLocalVolume(40)).toBe(true);
    expect(fake.audio.volume).toBeCloseTo(0.4);
    expect(peer.closed).toBe(false);

    // Pause releases the peer and removes the remote stream from the one player.
    await store.togglePlay();
    expect(peer.closed).toBe(true);
    expect(fake.audio.srcObject).toBeNull();
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(offerCount()).toBe(1);
    expect(store.activeTransport).toBe("http");
  });

  test("HTTP only stays HTTP even when WebRTC is available and persists the distinct choice", async () => {
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    await store.setTransportPreference("http");
    expect(store.transportPreference).toBe("http");
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(store.webrtcPreferred).toBe(false);

    await store.togglePlay();
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(FakePeerConnection.instances).toHaveLength(0);
    expect(offerCount()).toBe(0);
    expect(fake.audio.src).toContain("/stream?lease=lease-1");
    expect(store.activeTransportLabel).toBe("HTTP");
    expect(store.webrtcStats).toBeNull();
    expect(internals.webrtcToken).toBe(1);
  });

  test("a stale HTTP play rejection cannot clobber a newer stream or gesture state", async () => {
    const { store, fake, internals } = makeStore();
    installFetch();
    await store.setTransportPreference("http");
    let rejectStale!: (error: unknown) => void;
    const originalPlay = fake.audio.play;
    fake.audio.play = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectStale = reject;
          }),
      )
      .mockImplementation(originalPlay);
    await store.togglePlay();
    expect(fake.audio.play).toHaveBeenCalledTimes(1);

    // A fresh stream supersedes the pending play() from the old source.
    internals.startAudio({ recovery: true });
    expect(fake.audio.play).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    const src = fake.audio.src;
    const error = new Error("blocked") as DOMException;
    Object.defineProperty(error, "name", { value: "NotAllowedError" });
    rejectStale(error);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.explicitPlayRequired).toBe(false);
    expect(store.audioStateText).toBe("Audio live");
    expect(fake.audio.src).toBe(src);
    expect(store.playingLocally).toBe(true);
    expect(store.diagSnapshot().audioWanted).toBe(true);
  });

  test("legacy boolean true maps to explicit WebRTC while absent storage maps to Auto", async () => {
    const legacy = makeStore({ legacy: "1" });
    expect(legacy.store.transportPreference).toBe("webrtc");
    expect(legacy.store.webrtcPreferred).toBe(true);

    const legacyTrue = makeStore({ legacy: "true" });
    expect(legacyTrue.store.transportPreference).toBe("webrtc");

    localStorage.clear();
    const fresh = makeStore();
    expect(fresh.store.transportPreference).toBe("auto");
    expect(fresh.store.webrtcPreferred).toBe(false);
  });

  test("autoplay rejection keeps the peer/lease and the next gesture plays synchronously", async () => {
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const originalPlay = fake.audio.play;
    let attempts = 0;
    fake.audio.play = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("blocked") as DOMException;
        Object.defineProperty(error, "name", { value: "NotAllowedError" });
        throw error;
      }
      return originalPlay();
    });
    await store.setTransportPreference("webrtc");
    await store.togglePlay();
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(1));
    await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/webrtc/offer")).toBe(true));
    const peer = FakePeerConnection.instances[0];
    const stream = new FakeStream();
    peer.emitTrack(stream);
    await vi.waitFor(() => expect(store.audioStateText).toBe("Tap play to start audio"));
    expect(peer.closed).toBe(false);
    expect(fake.audio.srcObject).toBe(stream);
    expect(store.playingLocally).toBe(false);
    expect(store.explicitPlayRequired).toBe(true);
    internals.webrtcProgressAt = performance.now() - 10_000;
    internals.audioWatchdog();
    expect(peer.closed).toBe(false);
    expect(offerCount()).toBe(1);

    await store.togglePlay();
    expect(attempts).toBe(2);
    expect(store.playingLocally).toBe(true);
    expect(store.explicitPlayRequired).toBe(false);
    expect(store.activeTransportLabel).toBe("WebRTC");
    expect(peer.closed).toBe(false);
    expect(offerCount()).toBe(1);
    expect(calls.filter((call) => call.url === "/api/play")).toHaveLength(1);
    expect(calls.filter((call) => call.url === "/api/listener/release")).toHaveLength(0);
  });

  test("stale peer answer after supersession is ignored and cannot attach media", async () => {
    const { store, fake } = makeStore();
    let releaseOffer!: (value: Response) => void;
    const { calls, offerCount } = installFetch({
      offer: () =>
        new Promise<Response>((resolve) => {
          releaseOffer = resolve;
        }),
    });
    await store.setTransportPreference("webrtc");
    const play = store.togglePlay();
    await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/webrtc/offer")).toBe(true));
    const peer = FakePeerConnection.instances[0];

    store.applyState(
      fixture({
        playing: false,
        listener: { state: "active", listenerId: "other-listener-zzzzzzzz-9999" },
      }),
    );
    expect(peer.closed).toBe(true);
    expect(store.diagSnapshot().audioWanted).toBe(false);
    releaseOffer(response({ type: "answer", sdp: "v=0\r\n" }));
    await play;
    peer.emitTrack(new FakeStream());
    expect(fake.audio.srcObject).toBeNull();
    expect(store.activeTransport).toBe("http");
    expect(store.webrtcFallback).toBe(false);
    expect(offerCount()).toBe(1);
  });
});

describe("Auto degradation, fallback and recovery", () => {
  test("Auto falls back on sustained RTP loss interval deltas, retries after cooldown at a safe boundary, and reports recovery only after playing", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer, stream, token } = await startAutoWebRtc(store, internals, calls);

    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(10_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 2000, packetsLost: 40, bytesReceived: 16_000 }));
    expect(peer.closed).toBe(true);
    expect(store.activeTransport).toBe("http");
    expect(store.transportPreference).toBe("auto");
    expect(store.webrtcFallback).toBe(true);
    expect(store.banner?.text).toContain("WebRTC packet loss");
    expect(store.banner?.text).toContain("switched to HTTP");
    expect(offerCount()).toBe(1);
    expect(fake.audio.src).toContain("/stream?lease=lease-1");
    expect(fake.audio.srcObject).toBeNull();
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(calls.filter((call) => call.url === "/api/listener/claim")).toHaveLength(0);
    expect(localStorage.getItem(TRANSPORT_PREFERENCE_KEY)).toBeNull();

    // Before cooldown a pause/play safe boundary keeps HTTP (no extra interruption).
    await pauseAndPlay(store);
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(store.webrtcFallback).toBe(true);

    // After cooldown the next safe boundary retries WebRTC. The fallback flag
    // stays set (and no return banner appears) until real WebRTC audio plays.
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    await pauseAndPlay(store);
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    const retryPeer = FakePeerConnection.instances[1];
    expect(store.activeTransport).toBe("webrtc");
    expect(store.webrtcFallback).toBe(true);
    expect(store.banner?.text).not.toContain("reconnected");
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    expect(store.playingLocally).toBe(false);

    const retryStream = new FakeStream();
    retryPeer.emitTrack(retryStream);
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.webrtcFallback).toBe(false);
    expect(store.activeTransportLabel).toBe("WebRTC");
    expect(store.banner?.text).toContain("WebRTC reconnected");
    expect(fake.audio.srcObject).toBe(retryStream);
    expect(store.transportPreference).toBe("auto");
  });

  test("Auto falls back on >=3% concealed samples and ignores old lifetime loss or counter resets", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { token } = await startAutoWebRtc(store, internals, calls);

    // Large lifetime loss from long ago, but zero loss in the current 10 s window.
    internals.onWebRtcStats(token, stats({ packetsReceived: 500, packetsLost: 500 }));
    clock.advance(5_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 750, packetsLost: 500 }));
    clock.advance(5_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 500, bytesReceived: 8000 }));
    expect(store.activeTransport).toBe("webrtc");
    expect(store.webrtcFallback).toBe(false);
    expect(store.webrtcWindow?.lossPercent).toBe(0);

    // Counter reset must start a fresh observation window, not look like 100% loss.
    clock.advance(1_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 100, packetsLost: 0, concealedSamples: 0, totalSamplesReceived: 4_800 }));
    expect(store.webrtcWindow).toBeNull();
    expect(store.activeTransport).toBe("webrtc");

    // 3% concealed samples over the new 10 s window.
    clock.advance(10_000);
    internals.onWebRtcStats(
      token,
      stats({
        packetsReceived: 1100,
        packetsLost: 0,
        bytesReceived: 16_000,
        concealedSamples: 1440,
        totalSamplesReceived: 52_800,
      }),
    );
    expect(store.webrtcWindow).toBeNull(); // stats/window reset on switching transport
    expect(store.activeTransport).toBe("http");
    expect(store.webrtcFallback).toBe(true);
    expect(store.transportTroubleKind).toBe("");
    expect(store.banner?.text).toContain("WebRTC audio glitches");
    expect(store.banner?.text).toContain("switched to HTTP");
    expect(offerCount()).toBe(1);
  });

  test("Auto failure falls back once, backs off on failed retries, and never claims recovery before WebRTC plays", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    let offerMode: "fail" | "succeed" = "fail";
    const { calls, offerCount } = installFetch({
      offer: () => {
        if (offerMode === "fail") return response({ error: "webrtc unavailable" }, 503);
        return response({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" });
      },
    });
    await store.loadWebRtcStatus();
    await store.togglePlay();
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);
    expect(store.webrtcFallback).toBe(true);
    expect(store.activeTransport).toBe("http");
    expect(store.banner?.text).toContain("switched to HTTP");
    expect(calls.filter((call) => call.url === "/api/listener/claim")).toHaveLength(0);

    // Seeking during the cooldown never loops offers.
    await store.seekTo(61_000);
    expect(offerCount()).toBe(1);

    // First retry after the base cooldown fails; HTTP continues and cooldown doubles.
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    await pauseAndPlay(store);
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.webrtcFallback).toBe(true);
    expect(store.activeTransport).toBe("http");
    expect(store.banner?.text).not.toContain("reconnected");

    // Backoff is now 60 s: 30 s later nothing is retried.
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    await pauseAndPlay(store);
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(2);
    expect(FakePeerConnection.instances.filter((peer) => !peer.closed)).toHaveLength(0);

    // Once the remaining cooldown passes, a successful retry reports recovery
    // only after the remote track actually plays.
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    offerMode = "succeed";
    await pauseAndPlay(store);
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(3));
    await vi.waitFor(() => expect(offerCount()).toBe(3));
    const retryPeer = FakePeerConnection.instances[2];
    expect(store.webrtcFallback).toBe(true);
    expect(store.banner?.text).not.toContain("reconnected");
    retryPeer.emitTrack(new FakeStream());
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.webrtcFallback).toBe(false);
    expect(store.activeTransport).toBe("webrtc");
    expect(store.banner?.text).toContain("WebRTC reconnected");
    expect(internals.webrtcToken).toBeGreaterThan(0);
  });

  test("a track boundary retries Auto WebRTC only after cooldown and only on actual track changes", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);
    peer.setConnectionState("failed");
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(true));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);

    const track = (index: number) => ({
      title: `Track ${index}`,
      trackId: `mock:track:${index}`,
      durationMs: 180_000,
    });
    // Before cooldown, a track change stays on HTTP without an offer.
    store.applyState(fixture({ playing: true, playback: "playing", track: track(2), positionMs: 0 }));
    expect(offerCount()).toBe(1);
    expect(store.activeTransport).toBe("http");
    expect(store.webrtcFallback).toBe(true);

    // Same-track updates do not retry even after cooldown.
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    store.applyState(fixture({ playing: true, playback: "playing", track: track(2), positionMs: 1000 }));
    expect(offerCount()).toBe(1);

    // A real track change after cooldown is a safe retry boundary.
    store.applyState(fixture({ playing: true, playback: "playing", track: track(3), positionMs: 0 }));
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    const retryPeer = FakePeerConnection.instances[1];
    expect(store.webrtcFallback).toBe(true);
    retryPeer.emitTrack(new FakeStream());
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(false));
    expect(store.activeTransport).toBe("webrtc");
    expect(store.banner?.text).toContain("WebRTC reconnected");
  });

  test("network hints never interrupt working HTTP even after cooldown", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    await store.loadWebRtcStatus();
    await store.togglePlay();
    // Force a fallback through a live failure on the first peer.
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(1));
    await vi.waitFor(() => expect(offerCount()).toBe(1));
    const firstPeer = FakePeerConnection.instances[0];
    firstPeer.emitTrack(new FakeStream());
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    firstPeer.setConnectionState("failed");
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(true));
    expect(offerCount()).toBe(1);
    expect(store.activeTransport).toBe("http");

    // Network change before cooldown: no WebRTC retry or interruption.
    const playCallsBefore = fake.play.mock.calls.length;
    internals.onNetworkChange();
    expect(offerCount()).toBe(1);
    expect(fake.play.mock.calls.length).toBe(playCallsBefore);

    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    internals.onNetworkChange();
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(store.activeTransport).toBe("http");
    expect(store.webrtcFallback).toBe(true);
    expect(fake.play.mock.calls.length).toBe(playCallsBefore);
    expect(calls.filter((call) => call.url === "/api/webrtc/offer")).toHaveLength(1);
  });

  test("online recovery after cooldown retries Auto WebRTC on the fresh lease", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);
    peer.setConnectionState("failed");
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(true));
    expect(offerCount()).toBe(1);
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);

    internals.onOnline();
    await internals.attemptRecovery();
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    const offers = calls.filter((call) => call.url === "/api/webrtc/offer");
    expect(headersOf(offers[1].init)["X-Listener-Lease"]).toBe("lease-2");
    expect(headersOf(offers[1].init)["X-Listener-Generation"]).toBe("4");
    const retryPeer = FakePeerConnection.instances[1];
    expect(store.webrtcFallback).toBe(true);
    retryPeer.emitTrack(new FakeStream());
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(false));
    expect(store.activeTransport).toBe("webrtc");
    expect(store.banner?.text).toContain("WebRTC reconnected");
  });

  test("HTTP autoplay rejection after Auto fallback keeps the source/lease and the next Play gesture plays synchronously", async () => {
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);
    const originalPlay = fake.audio.play;
    let attempts = 0;
    fake.audio.play = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("blocked") as DOMException;
        Object.defineProperty(error, "name", { value: "NotAllowedError" });
        throw error;
      }
      return originalPlay();
    });

    peer.setConnectionState("failed");
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(true));
    await vi.waitFor(() => expect(store.audioStateText).toBe("Tap play to start audio"));
    expect(attempts).toBe(1);
    expect(store.explicitPlayRequired).toBe(true);
    expect(store.isPlaying).toBe(false);
    expect(fake.audio.src).toContain("/stream?lease=lease-1");
    expect(store.diagSnapshot().audioWanted).toBe(true);
    expect(calls.filter((call) => call.url === "/api/listener/release")).toHaveLength(0);
    expect(calls.filter((call) => call.url === "/api/pause")).toHaveLength(0);
    const src = fake.audio.src;
    const playCalls = calls.filter((call) => call.url === "/api/play").length;

    const gesture = store.togglePlay();
    // Synchronous inside the click handler: no await/new /api/play before play().
    expect(attempts).toBe(2);
    await gesture;
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.explicitPlayRequired).toBe(false);
    expect(store.isPlaying).toBe(true);
    expect(fake.audio.src).toBe(src);
    expect(calls.filter((call) => call.url === "/api/play")).toHaveLength(playCalls);
    expect(calls.filter((call) => call.url === "/api/pause")).toHaveLength(0);
    expect(calls.filter((call) => call.url === "/api/listener/release")).toHaveLength(0);
    expect(offerCount()).toBe(1);
  });

  test("a stale pending track boundary is ignored until the current track key matches", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);
    peer.setConnectionState("failed");
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(true));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    internals.pendingTrackBoundary = { previousKey: "mock:track:1", nextKey: "mock:track:stale" };
    internals.maybeAutoRetryAtTrackBoundary();
    expect(offerCount()).toBe(1);
    expect(store.activeTransport).toBe("http");

    store.applyState(
      fixture({
        playing: true,
        playback: "playing",
        track: { title: "Track 2", trackId: "mock:track:2", durationMs: 180_000 },
        positionMs: 0,
      }),
    );
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    expect(FakePeerConnection.instances).toHaveLength(2);
  });

  test("switching from Auto fallback to HTTP only updates preference without restarting HTTP", async () => {
    const { store, fake, internals } = makeStore();
    let failOffer = true;
    const { calls, offerCount } = installFetch({
      offer: () =>
        failOffer
          ? response({ error: "webrtc unavailable" }, 503)
          : response({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" }),
    });
    await store.loadWebRtcStatus();
    await store.togglePlay();
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.webrtcFallback).toBe(true);
    const playCount = fake.play.mock.calls.length;
    const src = fake.audio.src;

    await store.setTransportPreference("http");
    expect(store.transportPreference).toBe("http");
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(store.webrtcFallback).toBe(false);
    expect(fake.audio.src).toBe(src);
    expect(fake.play.mock.calls.length).toBe(playCount);
    expect(offerCount()).toBe(1);
    expect(store.playingLocally).toBe(true);
    expect(calls.filter((call) => call.url === "/api/listener/claim")).toHaveLength(0);
  });

  test("a healthy full window clears an explicit degradation notice without changing transport", async () => {
    const clock = installClock();
    const { store, internals } = makeStore({ preference: "webrtc" });
    const { calls } = installFetch();
    const { token } = await startExplicitWebRtc(store, internals, calls);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(10_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 2000, packetsLost: 40, bytesReceived: 16_000 }));
    expect(store.transportTroubleKind).toBe("degraded");
    expect(store.transportNotice?.actionLabel).toBe("Switch to HTTP");

    // Ten seconds later the rolling interval has no new loss or concealment.
    clock.advance(10_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 3000, packetsLost: 40, bytesReceived: 24_000 }));
    expect(store.transportTroubleKind).toBe("");
    expect(store.transportNotice).toBeNull();
    expect(store.transportPreference).toBe("webrtc");
    expect(store.activeTransport).toBe("webrtc");
    expect(FakePeerConnection.instances[0].closed).toBe(false);
  });
});

describe("Explicit WebRTC trouble and failure policy", () => {
  test("Explicit WebRTC stays selected on sustained degradation and offers an actionable Switch to HTTP", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer, stream, token } = await startExplicitWebRtc(store, internals, calls);

    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(10_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 2000, packetsLost: 40, bytesReceived: 16_000 }));

    // No silent mode change and no interruption: the peer and stream stay live.
    expect(store.transportPreference).toBe("webrtc");
    expect(store.activeTransport).toBe("webrtc");
    expect(store.webrtcFallback).toBe(false);
    expect(peer.closed).toBe(false);
    expect(fake.audio.srcObject).toBe(stream);
    expect(fake.audio.src).toBe("");
    expect(offerCount()).toBe(1);
    expect(store.transportTroubleKind).toBe("degraded");
    expect(store.transportNotice?.actionLabel).toBe("Switch to HTTP");
    expect(store.connectionDetails.canSwitchToHttp).toBe(true);
    expect(store.connectionDetails.transportLabel).toBe("WebRTC");

    store.triggerTransportAction();
    await vi.waitFor(() => expect(store.transportPreference).toBe("http"));
    expect(storageGet("localStorage", TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(store.transportNotice).toBeNull();
    expect(store.transportTroubleKind).toBe("");
    expect(peer.closed).toBe(true);
    expect(store.activeTransport).toBe("http");
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);
  });

  test("Explicit WebRTC failure does not silently use HTTP; Switch to HTTP action is required", async () => {
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch({
      offer: () => response({ error: "webrtc unavailable" }, 503),
    });
    await store.setTransportPreference("webrtc");
    await store.togglePlay();
    await vi.waitFor(() => expect(offerCount()).toBe(1));
    expect(store.transportPreference).toBe("webrtc");
    expect(store.activeTransport).toBe("webrtc"); // selected/attempted, not silently switched
    expect(store.activeTransportLabel).toBe("WebRTC (not connected)");
    expect(fake.audio.src).toBe("");
    expect(fake.audio.srcObject).toBeNull();
    expect(store.playingLocally).toBe(false);
    expect(store.webrtcFallback).toBe(false);
    expect(store.transportTroubleKind).toBe("failed");
    expect(store.transportNotice?.actionLabel).toBe("Switch to HTTP");
    expect(store.connectionDetails.transport).toBe("none");
    expect(store.connectionDetails.transportLabel).toBe("WebRTC (not connected)");
    expect(store.connectionDetails.canSwitchToHttp).toBe(true);
    expect(store.audioStateText).toContain("WebRTC failed");
    expect(calls.filter((call) => call.url === "/stream")).toHaveLength(0);

    // Clicking the offered action switches preference and starts HTTP audio.
    store.triggerTransportAction();
    await vi.waitFor(() => expect(store.transportPreference).toBe("http"));
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);
    expect(store.transportNotice).toBeNull();
    expect(store.transportTroubleKind).toBe("");
    expect(internals.webrtcToken).toBeGreaterThan(0);
  });

  test("Explicit WebRTC failure keeps selected and Play retries WebRTC without touching HTTP", async () => {
    const { store, fake } = makeStore();
    let callsToOffer = 0;
    const { offerCount } = installFetch({
      offer: () => {
        callsToOffer += 1;
        if (callsToOffer === 1) return response({ error: "webrtc unavailable" }, 503);
        return response({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" });
      },
    });
    await store.setTransportPreference("webrtc");
    await store.togglePlay();
    await vi.waitFor(() => expect(store.transportNotice?.actionLabel).toBe("Switch to HTTP"));
    expect(fake.audio.src).toBe("");
    expect(store.transportPreference).toBe("webrtc");

    // Pressing Play is an explicit retry of the still-selected WebRTC transport.
    await store.togglePlay();
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    const peer = FakePeerConnection.instances[1];
    expect(fake.audio.src).toBe("");
    expect(store.transportPreference).toBe("webrtc");
    const stream = new FakeStream();
    peer.emitTrack(stream);
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.activeTransport).toBe("webrtc");
    expect(store.transportNotice).toBeNull();
    expect(store.banner?.text).toContain("WebRTC reconnected");
    expect(fake.audio.srcObject).toBe(stream);
  });

  test("switching explicit WebRTC trouble to Auto when WebRTC is unavailable starts HTTP on the same lease", async () => {
    const { store, fake } = makeStore({ preference: "webrtc" });
    const { calls, offerCount } = installFetch({ enabled: false });
    await store.loadWebRtcStatus();
    await store.togglePlay();
    await vi.waitFor(() => expect(store.transportTroubleKind).toBe("unavailable"));
    expect(store.explicitPlayRequired).toBe(true);
    expect(fake.audio.src).toBe("");

    await store.setTransportPreference("auto");
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream?lease=lease-1"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.transportPreference).toBe("auto");
    expect(store.transportTroubleKind).toBe("");
    expect(store.transportNotice).toBeNull();
    expect(store.explicitPlayRequired).toBe(false);
    expect(store.isPlaying).toBe(true);
    expect(offerCount()).toBe(0);
    expect(calls.filter((call) => call.url === "/api/listener/release")).toHaveLength(0);
  });

  test("Explicit WebRTC with WebRTC disabled on the server stays selected and offers Switch to HTTP", async () => {
    const { store, fake } = makeStore({ legacy: "1" });
    const { offerCount } = installFetch({ enabled: false });
    await store.loadWebRtcStatus();
    expect(store.webrtcAvailable).toBe(false);
    expect(store.transportPreference).toBe("webrtc");
    await store.togglePlay();
    await vi.waitFor(() => expect(store.transportTroubleKind).toBe("unavailable"));
    expect(offerCount()).toBe(0);
    expect(fake.audio.src).toBe("");
    expect(store.transportPreference).toBe("webrtc");
    expect(store.transportNotice?.actionLabel).toBe("Switch to HTTP");
    expect(store.connectionDetails.transportLabel).toBe("WebRTC (not connected)");

    store.triggerTransportAction();
    await vi.waitFor(() => expect(store.transportPreference).toBe("http"));
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(0);
  });
});

describe("WebRTC startup safety, resets, pause and takeover", () => {
  test("negotiated track without a first packet falls back in Auto before playing", async () => {
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const play = fake.audio.play;
    fake.audio.play = vi.fn().mockImplementationOnce(() => new Promise<void>(() => {})).mockImplementation(play);
    await store.loadWebRtcStatus();
    await store.togglePlay();
    await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/webrtc/offer")).toBe(true));
    const peer = FakePeerConnection.instances[0];
    peer.emitTrack(new FakeStream());
    peer.setConnectionState("connected");
    expect(store.playingLocally).toBe(false);
    internals.webrtcProgressAt = performance.now() - 10_000;
    internals.audioWatchdog();
    expect(peer.closed).toBe(true);
    expect(store.webrtcFallback).toBe(true);
    expect(store.activeTransport).toBe("http");
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);
  });

  test("connected RTC with missing or frozen inbound counters falls back after the bound", async () => {
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { token } = await startAutoWebRtc(store, internals, calls);
    const peer = FakePeerConnection.instances[0];
    peer.setConnectionState("connected");
    internals.onWebRtcStats(token, stats({ packetsReceived: 10, bytesReceived: 1000 }));
    internals.onWebRtcStats(token, stats({ packetsReceived: 10, bytesReceived: 1000 }));
    internals.onWebRtcStats(token, null);
    internals.webrtcProgressAt = performance.now() - 10_000;
    internals.audioWatchdog();
    expect(peer.closed).toBe(true);
    expect(store.webrtcFallback).toBe(true);
    expect(store.activeTransport).toBe("http");
    expect(offerCount()).toBe(1);
  });

  test("RTC silence watchdog ignores background and gesture-pending periods", async () => {
    const { store, internals } = makeStore();
    const { calls } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);
    internals.webrtcProgressAt = performance.now() - 10_000;
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    try {
      internals.audioWatchdog();
      expect(peer.closed).toBe(false);
      expect(store.webrtcFallback).toBe(false);
    } finally {
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else Object.defineProperty(document, "hidden", { configurable: true, value: false });
    }
    internals.webrtcProgressAt = performance.now() - 10_000;
    internals.onVisibilityChange();
    internals.audioWatchdog();
    expect(peer.closed).toBe(false);
    expect(store.webrtcFallback).toBe(false);
  });

  test("lease id and generation changes close the stale peer and recover with the new lease", async () => {
    const { store, fake, internals } = makeStore({ preference: "webrtc" });
    const { calls, offerCount } = installFetch();
    const { stream: firstStream } = await startExplicitWebRtc(store, internals, calls);
    const firstPeer = FakePeerConnection.instances[0];

    internals.applyClaimResult({
      leaseId: "lease-2",
      generation: 4,
      streamPath: "/stream?lease=lease-2&generation=4",
      state: "active",
      recovery: { windowMs: 30_000 },
      resumable: true,
      playing: true,
    });
    expect(firstPeer.closed).toBe(true);
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    const offers = calls.filter((call) => call.url === "/api/webrtc/offer");
    expect(headersOf(offers[1].init)["X-Listener-Lease"]).toBe("lease-2");
    expect(headersOf(offers[1].init)["X-Listener-Generation"]).toBe("4");
    const secondPeer = FakePeerConnection.instances[1];
    const secondStream = new FakeStream();
    secondPeer.emitTrack(secondStream);
    await vi.waitFor(() => expect(fake.audio.srcObject).toBe(secondStream));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(firstStream).not.toBe(secondStream);

    store.applyState(
      fixture({
        playing: true,
        playback: "playing",
        listener: { state: "active", listenerId: "listener-abcdefghijklmnop-1234" },
        audio: { leaseId: "lease-2", generation: 5, streamPath: "/stream?lease=lease-2&generation=5" },
      }),
    );
    expect(secondPeer.closed).toBe(true);
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(3));
    await vi.waitFor(() => expect(offerCount()).toBe(3));
    const lastOffer = calls.filter((call) => call.url === "/api/webrtc/offer")[2];
    expect(headersOf(lastOffer.init)["X-Listener-Lease"]).toBe("lease-2");
    expect(headersOf(lastOffer.init)["X-Listener-Generation"]).toBe("5");

    firstPeer.setConnectionState("failed");
    firstPeer.emitTrack(new FakeStream());
    expect(store.webrtcFallback).toBe(false);
    expect(store.activeTransport).toBe("webrtc");
    expect(offerCount()).toBe(3);
  });

  test("visibility resume discards pre-suspension stats so a long gap cannot trigger fallback", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { token } = await startAutoWebRtc(store, internals, calls);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(5_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1500, packetsLost: 0, bytesReceived: 12_000 }));
    expect(store.webrtcWindow).toBeNull();

    clock.advance(60_000);
    internals.onVisibilityChange();
    expect(store.webrtcStats).toBeNull();
    expect(store.webrtcWindow).toBeNull();
    // The first post-resume sample is a fresh baseline, even with huge totals.
    internals.onWebRtcStats(token, stats({ packetsReceived: 9000, packetsLost: 800, bytesReceived: 72_000 }));
    expect(store.webrtcWindow).toBeNull();
    expect(store.webrtcFallback).toBe(false);
    expect(store.activeTransport).toBe("webrtc");
    expect(offerCount()).toBe(1);
  });

  test("a stale stats gap starts a fresh window instead of combining pre-gap loss", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { token } = await startAutoWebRtc(store, internals, calls);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(60_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 9000, packetsLost: 800, bytesReceived: 72_000 }));
    expect(store.webrtcWindow).toBeNull();
    expect(store.webrtcFallback).toBe(false);
    expect(store.activeTransport).toBe("webrtc");
    expect(offerCount()).toBe(1);
  });

  test("tiny stats intervals remain measuring and do not trigger Auto fallback", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { token } = await startAutoWebRtc(store, internals, calls);
    internals.onWebRtcStats(
      token,
      stats({ packetsReceived: 100, packetsLost: 0, concealedSamples: 0, totalSamplesReceived: 48_000 }),
    );
    clock.advance(10_000);
    internals.onWebRtcStats(
      token,
      stats({ packetsReceived: 102, packetsLost: 1, concealedSamples: 2, totalSamplesReceived: 48_002 }),
    );
    expect(store.webrtcWindow).not.toBeNull();
    expect(store.webrtcWindow?.lossPercent).toBeNull();
    expect(store.webrtcWindow?.concealmentPercent).toBeNull();
    expect(store.webrtcFallback).toBe(false);
    expect(store.activeTransport).toBe("webrtc");
    expect(offerCount()).toBe(1);
    expect(store.connectionDetails.loss.state).toBe("measuring");
    expect(store.connectionDetails.concealment.state).toBe("measuring");
  });

  test("pause stops WebRTC, clears stats/window, ignores stale stats, and resume starts a fresh observation window", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer, token } = await startAutoWebRtc(store, internals, calls);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(5_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 1500, packetsLost: 0, bytesReceived: 12_000 }));
    expect(store.webrtcWindow).toBeNull();

    await store.togglePlay(); // pause
    expect(peer.closed).toBe(true);
    expect(store.webrtcStats).toBeNull();
    expect(store.webrtcWindow).toBeNull();
    expect(store.webrtcStatsAt).toBe(0);
    expect(fake.audio.srcObject).toBeNull();
    // Late stats from the closed token cannot recreate a window or trigger fallback.
    internals.onWebRtcStats(token, stats({ packetsReceived: 5000, packetsLost: 500 }));
    expect(store.webrtcStats).toBeNull();

    await store.togglePlay(); // resume with Auto after cooldown not needed (no fallback)
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    const secondPeer = FakePeerConnection.instances[1];
    secondPeer.emitTrack(new FakeStream());
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    await Promise.resolve();
    await Promise.resolve();
    // A fresh baseline is required: a single degraded sample at +10 s is not
    // enough because the window was reset by pause.
    internals.onWebRtcStats(internals.webrtcToken, stats({ packetsReceived: 9000, packetsLost: 500 }));
    expect(store.webrtcWindow).toBeNull();
    expect(store.activeTransport).toBe("webrtc");
    expect(token).not.toBe(internals.webrtcToken);
  });

  test("takeover closes stale peers, clears old trouble, and respects Auto fallback cooldown until retry succeeds", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);

    // A live failure with another listener forces supersession/takeover UI.
    peer.setConnectionState("failed");
    expect(peer.closed).toBe(true);
    await vi.waitFor(() => expect(store.webrtcFallback).toBe(true));
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));

    store.applyState(
      fixture({
        playing: true,
        playback: "playing",
        listener: { state: "active", listenerId: "other-listener-zzzzzzzz-9999" },
      }),
    );
    expect(store.diagSnapshot().audioWanted).toBe(false);
    expect(store.webrtcFallback).toBe(true);

    // Taking over before cooldown completes must not interrupt with an early
    // WebRTC attempt; it starts HTTP on the fresh lease and keeps cooldown.
    await internals.takeOverAndListen({ sendPlay: true });
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(offerCount()).toBe(1);
    expect(store.activeTransport).toBe("http");
    const streamAddress = fake.audio.src;
    expect(streamAddress).toContain("lease-2");
    expect(store.webrtcFallback).toBe(true);

    // After cooldown, a fresh safe boundary retries WebRTC on the new lease.
    clock.advance(WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS);
    await pauseAndPlay(store);
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
    await vi.waitFor(() => expect(offerCount()).toBe(2));
    const offers = calls.filter((call) => call.url === "/api/webrtc/offer");
    expect(headersOf(offers[1].init)["X-Listener-Lease"]).toBe("lease-2");
    expect(headersOf(offers[1].init)["X-Listener-Generation"]).toBe("4");
    const retryPeer = FakePeerConnection.instances[1];
    retryPeer.emitTrack(new FakeStream());
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.webrtcFallback).toBe(false);
    expect(store.banner?.text).toContain("WebRTC reconnected");
  });

  test("a live RTC failure falls back directly to HTTP on the same lease and does not loop offers", async () => {
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer } = await startAutoWebRtc(store, internals, calls);
    peer.setConnectionState("failed");
    expect(peer.closed).toBe(true);
    expect(store.webrtcFallback).toBe(true);
    expect(store.activeTransport).toBe("http");
    expect(store.banner?.text).toContain("WebRTC connection failed");
    expect(store.banner?.text).toContain("switched to HTTP");
    await vi.waitFor(() => expect(fake.audio.src).toContain("/stream?lease=lease-1"));
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    expect(store.transportLatencyText).toContain("ms");
    expect(offerCount()).toBe(1);
    expect(calls.filter((call) => call.url === "/api/listener/claim")).toHaveLength(0);
  });
});

describe("WebRTC settings, connection details and notices", () => {
  test("Settings shows Auto default, three choices, persists each, and disables unavailable WebRTC", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/webrtc/status") return response({ enabled: true });
      if (url === "/healthz") return response({ status: "ok", version: "1.2.3", ffmpeg: "ok" });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "settings";
    store.applyState(fixture());
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    const auto = view.container.querySelector<HTMLButtonElement>("#transport-auto")!;
    const http = view.container.querySelector<HTMLButtonElement>("#transport-http")!;
    const webrtc = view.container.querySelector<HTMLButtonElement>("#transport-webrtc")!;
    expect(view.container.textContent).not.toContain("experimental");
    expect(auto.textContent).toBe("Auto");
    expect(http.textContent).toBe("HTTP only");
    expect(webrtc.textContent).toBe("WebRTC");
    expect(auto.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(webrtc.disabled).toBe(false));
    expect(view.container.querySelector("#settings-transport")?.textContent).toBe("HTTP");

    fireEvent.click(http);
    await waitFor(() => expect(store.transportPreference).toBe("http"));
    expect(localStorage.getItem(TRANSPORT_PREFERENCE_KEY)).toBe("http");
    expect(http.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(webrtc);
    await waitFor(() => expect(store.transportPreference).toBe("webrtc"));
    expect(localStorage.getItem(TRANSPORT_PREFERENCE_KEY)).toBe("webrtc");
    expect(store.webrtcPreferred).toBe(true);
    expect(webrtc.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(auto);
    await waitFor(() => expect(store.transportPreference).toBe("auto"));
    expect(localStorage.getItem(TRANSPORT_PREFERENCE_KEY)).toBe("auto");
    expect(auto.getAttribute("aria-pressed")).toBe("true");
  });

  test("Settings marks WebRTC unavailable honestly while Auto and HTTP only stay usable", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/webrtc/status") return response({ enabled: false });
      if (url === "/healthz") return response({ status: "ok", version: "1.2.3", ffmpeg: "ok" });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "settings";
    store.applyState(fixture());
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    const webrtc = view.container.querySelector<HTMLButtonElement>("#transport-webrtc")!;
    await waitFor(() => expect(view.container.querySelector("#transport-hint")?.textContent).toContain("Auto uses HTTP here"));
    expect(webrtc.disabled).toBe(true);
    expect(view.container.querySelector<HTMLButtonElement>("#transport-auto")?.disabled).toBe(false);
    expect(view.container.querySelector<HTMLButtonElement>("#transport-http")?.disabled).toBe(false);
    expect(view.container.querySelector("#transport-hint")?.textContent).not.toContain("experimental");
  });

  test("transient WebRTC status failures expose Retry in Settings and recover", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    let statusCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/webrtc/status") {
        statusCalls += 1;
        if (statusCalls === 1) return response({ error: "temporarily unavailable" }, 503);
        return response({ enabled: true });
      }
      if (url === "/healthz") return response({ status: "ok", version: "1.2.3", ffmpeg: "ok" });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "settings";
    store.applyState(fixture());
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    await waitFor(() =>
      expect(view.container.querySelector("#transport-hint")?.textContent).toContain("Could not check"),
    );
    expect(store.webrtcStatusRetryable).toBe(true);
    const retry = view.container.querySelector<HTMLButtonElement>("#webrtc-retry");
    expect(retry).not.toBeNull();
    fireEvent.click(retry!);
    await waitFor(() => expect(store.webrtcAvailable).toBe(true));
    expect(store.webrtcStatusRetryable).toBe(false);
    expect(view.container.querySelector("#webrtc-retry")).toBeNull();
    expect(view.container.querySelector<HTMLButtonElement>("#transport-webrtc")?.disabled).toBe(false);
    expect(statusCalls).toBe(2);
  });

  test("expired status session is not treated as a retryable transient error", async () => {
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection as unknown as typeof RTCPeerConnection);
    const replace = vi.fn();
    const locationDescriptor = Object.getOwnPropertyDescriptor(window, "location");
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, replace, assign: vi.fn(), origin: "http://localhost" },
    });
    try {
      vi.stubGlobal("fetch", vi.fn(async () => response({ error: "authentication required" }, 401)));
      const store = new ControlStore();
      stores.push(store);
      expect(await store.loadWebRtcStatus(true)).toBe(false);
      expect(store.webrtcStatusError).toBe("expired");
      expect(store.webrtcStatusRetryable).toBe(false);
      expect(replace).toHaveBeenCalledWith("/login");
      expect(store.webrtcAvailabilityText).toContain("Sign in");
    } finally {
      if (locationDescriptor) Object.defineProperty(window, "location", locationDescriptor);
    }
  });

  test("Player three-dot menu opens Connection details without a permanent transport label or interrupting playback", async () => {
    const clock = installClock();
    const { store, fake, internals } = makeStore();
    const { calls, offerCount } = installFetch();
    const { peer, stream, token } = await startAutoWebRtc(store, internals, calls);
    store.activeView = "player";
    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-connection-details")).not.toBeNull());
    expect(document.querySelector("#transport-info")).toBeNull();
    expect(document.querySelector("#player-menu-panel")?.textContent).not.toContain("transport");
    expect(document.querySelector("#player-menu-panel")?.textContent).not.toContain("experimental");

    const playCount = fake.play.mock.calls.length;
    const tokenBefore = internals.webrtcToken;
    fireEvent.click(document.querySelector("#player-connection-details")!);
    await waitFor(() => expect(document.querySelector("#connection-details-dialog")).not.toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("connection-details-dialog"));
    expect(peer.closed).toBe(false);
    expect(fake.audio.srcObject).toBe(stream);
    expect(store.playingLocally).toBe(true);
    expect(offerCount()).toBe(1);
    expect(fake.play.mock.calls.length).toBe(playCount);
    expect(internals.webrtcToken).toBe(tokenBefore);
    expect(store.diagSnapshot().audioWanted).toBe(true);
    expect(document.querySelector("#connection-preference")?.textContent).toBe("Auto (WebRTC first)");
    expect(document.querySelector("#connection-transport")?.textContent).toBe("WebRTC");
    expect(document.querySelector("#connection-loss")?.textContent).toBe("Unavailable");
    expect(document.querySelector("#connection-jitter")?.textContent).toBe("Unavailable");
    expect(document.querySelector("#connection-buffer")?.textContent).toBe("Unavailable");
    expect(document.querySelector("#connection-concealment")?.textContent).toBe("Unavailable");
    expect(document.querySelector("#connection-stats-status")?.textContent).toContain("Waiting for WebRTC statistics");

    // Live interval metrics appear without touching the transport.
    internals.onWebRtcStats(
      token,
      stats({
        packetsReceived: 1000,
        packetsLost: 0,
        concealedSamples: 100,
        totalSamplesReceived: 48_000,
        jitterMs: 12,
        jitterBufferMs: 24,
      }),
    );
    clock.advance(10_000);
    internals.onWebRtcStats(
      token,
      stats({
        packetsReceived: 2000,
        packetsLost: 10,
        bytesReceived: 16_000,
        concealedSamples: 580,
        totalSamplesReceived: 144_000,
        jitterMs: 12,
        jitterBufferMs: 24,
      }),
    );
    await waitFor(() => expect(document.querySelector("#connection-loss")?.textContent).toBe("1.0%"));
    expect(document.querySelector("#connection-jitter")?.textContent).toBe("12 ms");
    expect(document.querySelector("#connection-buffer")?.textContent).toBe("24 ms");
    expect(document.querySelector("#connection-concealment")?.textContent).toBe("0.5%");
    expect(document.querySelector("#connection-stats-status")?.textContent).toContain("Updated");
    expect(peer.closed).toBe(false);
    expect(fake.audio.srcObject).toBe(stream);
    expect(offerCount()).toBe(1);

    // Stale statistics are marked stale instead of being presented as live.
    clock.advance(WEBRTC_STATS_STALE_MS + 1_000);
    fireEvent.click(document.querySelector("#connection-details-close")!);
    await waitFor(() => expect(document.querySelector("#connection-details-dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("player-menu"));
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-connection-details")).not.toBeNull());
    fireEvent.click(document.querySelector("#player-connection-details")!);
    await waitFor(() => expect(document.querySelector("#connection-details-dialog")).not.toBeNull());
    expect(document.querySelector("#connection-loss")?.textContent).toBe("Stale");
    expect(document.querySelector("#connection-jitter")?.textContent).toBe("Stale");
    expect(document.querySelector("#connection-buffer")?.textContent).toBe("Stale");
    expect(document.querySelector("#connection-concealment")?.textContent).toBe("Stale");
    expect(document.querySelector("#connection-stats-status")?.textContent).toContain("stale");
    expect(peer.closed).toBe(false);
    expect(fake.audio.srcObject).toBe(stream);
    expect(offerCount()).toBe(1);
  });

  test("Connection details marks live stats stale while open without notifying the store", async () => {
    const clock = installClock();
    const { store, internals } = makeStore();
    const { calls } = installFetch();
    const { token, peer } = await startAutoWebRtc(store, internals, calls);
    // Hold the session's own stats polling open so the only live update after
    // the manual samples below is the dialog-local stale timer.
    peer.getStatsImpl = () => new Promise(() => {});
    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(10_000);
    internals.onWebRtcStats(
      token,
      stats({ packetsReceived: 2000, packetsLost: 0, bytesReceived: 16_000 }),
    );
    clock.advance(WEBRTC_STATS_STALE_MS - 300);
    // Let the post-Play poll settle so only the dialog-local stale timer runs.
    await new Promise((resolve) => setTimeout(resolve, 350));
    store.activeView = "player";
    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-connection-details")).not.toBeNull());
    fireEvent.click(document.querySelector("#player-connection-details")!);
    await waitFor(() => expect(document.querySelector("#connection-details-dialog")).not.toBeNull());
    expect(document.querySelector("#connection-loss")?.textContent).toBe("0.0%");
    const notify = vi.spyOn(store, "notify");
    clock.advance(1_000);
    await waitFor(
      () => expect(document.querySelector("#connection-loss")?.textContent).toBe("Stale"),
      { timeout: 3_000 },
    );
    expect(document.querySelector("#connection-stats-status")?.textContent).toContain("stale");
    expect(notify).not.toHaveBeenCalled();
  });

  test("Connection details honestly reports HTTP preference, active transport and unmeasured WebRTC metrics", async () => {
    const { store, fake } = makeStore({ preference: "http" });
    installFetch();
    await store.togglePlay();
    await vi.waitFor(() => expect(store.playingLocally).toBe(true));
    store.activeView = "player";
    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-connection-details")).not.toBeNull());
    fireEvent.click(document.querySelector("#player-connection-details")!);
    await waitFor(() => expect(document.querySelector("#connection-details-dialog")).not.toBeNull());
    expect(document.querySelector("#connection-preference")?.textContent).toBe("HTTP only");
    expect(document.querySelector("#connection-transport")?.textContent).toBe("HTTP");
    for (const id of ["loss", "jitter", "buffer", "concealment"]) {
      expect(document.querySelector(`#connection-${id}`)?.textContent).toBe("Not measured over HTTP");
    }
    expect(document.querySelector("#connection-stats-status")?.textContent).toContain("not measured while HTTP");
    expect(document.querySelector("#connection-switch-http")).toBeNull();
    expect(fake.audio.src).toContain("/stream");
  });

  test("Connection details shows explicit WebRTC trouble and an actionable Switch to HTTP button", async () => {
    const clock = installClock();
    const { store, internals } = makeStore({ preference: "webrtc" });
    const { calls } = installFetch();
    const { token } = await startExplicitWebRtc(store, internals, calls);
    store.activeView = "player";
    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-connection-details")).not.toBeNull());
    fireEvent.click(document.querySelector("#player-connection-details")!);
    await waitFor(() => expect(document.querySelector("#connection-details-dialog")).not.toBeNull());
    // Open with no stats yet: honest unavailable state.
    expect(document.querySelector("#connection-preference")?.textContent).toBe("WebRTC");
    expect(document.querySelector("#connection-loss")?.textContent).toBe("Unavailable");
    expect(document.querySelector("#connection-switch-http")).toBeNull();

    internals.onWebRtcStats(token, stats({ packetsReceived: 1000, packetsLost: 0 }));
    clock.advance(10_000);
    internals.onWebRtcStats(token, stats({ packetsReceived: 2000, packetsLost: 40, bytesReceived: 16_000 }));
    await waitFor(() => expect(document.querySelector("#connection-loss")?.textContent).toBe("3.8%"));
    expect(document.querySelector("#connection-transport")?.textContent).toBe("WebRTC");
    expect(document.querySelector("#connection-summary")?.textContent).toContain("unstable");
    const switchButton = document.querySelector<HTMLButtonElement>("#connection-switch-http");
    expect(switchButton?.textContent).toBe("Switch to HTTP");
    fireEvent.click(switchButton!);
    await waitFor(() => expect(store.transportPreference).toBe("http"));
    expect(localStorage.getItem(TRANSPORT_PREFERENCE_KEY)).toBe("http");
  });

  test("the persistent transport notice renders Switch to HTTP and triggers the preference change", async () => {
    const { store, internals } = makeStore({ preference: "webrtc" });
    let fail = true;
    installFetch({
      offer: () =>
        fail
          ? response({ error: "webrtc unavailable" }, 503)
          : response({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" }),
    });
    await store.setTransportPreference("webrtc");
    await store.togglePlay();
    await vi.waitFor(() => expect(store.transportTroubleKind).toBe("failed"));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    render(<App store={store} autoStart={false} />);
    const notice = document.querySelector<HTMLDivElement>("#transport-notice")!;
    expect(notice.hasAttribute("hidden")).toBe(false);
    expect(notice.textContent).toContain("WebRTC failed");
    const action = document.querySelector<HTMLButtonElement>("#transport-notice-action")!;
    expect(action.textContent).toBe("Switch to HTTP");
    fail = false;
    fireEvent.click(action);
    await waitFor(() => expect(store.transportPreference).toBe("http"));
    expect(localStorage.getItem(TRANSPORT_PREFERENCE_KEY)).toBe("http");
    await vi.waitFor(() => expect(notice.hasAttribute("hidden")).toBe(true));
    expect(internals.webrtcToken).toBeGreaterThan(0);
  });
});

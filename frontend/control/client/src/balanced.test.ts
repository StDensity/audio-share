import { afterEach, expect, test, vi } from "vitest";
import { filterLibrary } from "./services/playback";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";

const playing: StatePayload = {
  available: true, connection: "connected", playback: "playing", playing: true,
  track: { title: "First", trackId: "one", durationMs: 180000 },
  lifecycle: { state: "ready" }, volume: .52,
  capabilities: { play: true, pause: true, next: true, seek: true, volume: true },
};

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

test("history filters recent tracks independently from liked songs", () => {
  const song = { name: "First", artists: ["Test Artist"] };
  const data = { recent: [song, { name: "Second" }], liked: [{ name: "Third" }] };
  expect(filterLibrary("history", data, "artist")).toEqual([song]);
  expect(filterLibrary("history", data, "Third")).toEqual([]);
});

test("navigation and queue edits preserve the playing session", async () => {
  const calls: string[] = [];
  const request = vi.fn(async (path: string, init: RequestInit) => {
    calls.push((init.method || "GET") + " " + path);
    if (path === "/api/queue") return Response.json({ available: true, queue: [] });
    if (path === "/api/seek") return Response.json({ ...playing, positionMs: JSON.parse(String(init.body)).positionMs });
    if (path === "/api/next") return Response.json({ ...playing, track: { title: "Second", trackId: "two" } });
    return Response.json({ ...playing, playback: "idle", playing: false });
  });
  vi.stubGlobal("fetch", request);
  const store = new ControlStore();
  try {
    store.showView("search");
    store.applyState(playing);
    store.openPlayer();
    store.showView("queue");
    store.closeQueue();
    expect(store.activeView).toBe("player");
    store.closePlayer();
    expect(store.activeView).toBe("search");
    expect(store.isPlaying).toBe(true);
    expect(store.volumePercent).toBe(52);
    await store.addToQueue("spotify:track:two");
    await store.removeFromQueue("spotify:track:two");
    await store.seekTo(71000);
    expect(store.state?.positionMs).toBe(71000);
    await store.nextTrack();
    expect(store.state?.track?.title).toBe("Second");
    await store.togglePlay();
    expect(store.isPlaying).toBe(false);
    expect(calls).toEqual(expect.arrayContaining([
      "POST /api/queue", "DELETE /api/queue", "POST /api/seek", "POST /api/next", "POST /api/pause",
    ]));
  } finally {
    store.dispose();
  }
});

test("SSE reconnect resynchronizes playback on the original event stream", () => {
  class Events extends EventTarget {
    readyState = 1;
    onerror?: () => void;
    onopen?: () => void;
    close() {}
    constructor() { super(); streams.push(this); }
  }
  const streams: Events[] = [];
  vi.stubGlobal("EventSource", Events);
  const store = new ControlStore();
  try {
    store.activeView = "search";
    const state = { ...playing, listener: { state: "none" } };
    store.applyState(state);
    const stream = streams[0];
    stream.onopen?.();
    stream.onerror?.();
    store.showView("search");
    stream.onopen?.();
    stream.dispatchEvent(new MessageEvent("state", {
      data: JSON.stringify({ ...state, volume: .71, track: { title: "Second", trackId: "two" } }),
    }));
    expect(streams).toHaveLength(1);
    expect(store.state?.track?.title).toBe("Second");
    expect(store.volumePercent).toBe(71);
    expect(store.liveStatusVisible).toBe(false);
  } finally {
    store.dispose();
  }
});

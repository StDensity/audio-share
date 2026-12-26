import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlStore } from "./ControlStore";
import {
  addRecentSearch,
  formatUptime,
  healthSummary,
  refreshAwareStatus,
  sleepTimerDurationMs,
  sleepTimerSummary,
  trackUriOf,
} from "../services/playback";
import {
  CACHE_HOME_KEY,
  CACHE_LIBRARY_KEY,
  CACHE_QUEUE_KEY,
  writeCachedData,
} from "../services/storage";
import type { StatePayload } from "../types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: true,
    playback: "playing",
    track: {
      title: "Mock Track One",
      artist: "Mock Artist",
      album: "Mock Album",
      artworkUrl: "",
      durationMs: 200_000,
      trackId: "mock:track:1",
      uri: "spotify:track:trackone",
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

const stores: ControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function newStore(): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "search";
  return store;
}

describe("pure helpers", () => {
  test("trackUriOf accepts strict Spotify URIs, trackIds and MPRIS track paths", () => {
    expect(trackUriOf({ uri: "spotify:track:abc123" })).toBe("spotify:track:abc123");
    expect(trackUriOf({ trackId: "spotify:track:xyz789" })).toBe("spotify:track:xyz789");
    expect(trackUriOf({ trackId: "/com/spotify/track/0123456789abcdefghijkl" })).toBe(
      "spotify:track:0123456789abcdefghijkl",
    );
    expect(trackUriOf({ uri: "spotify:album:1", trackId: "mock:track:1" })).toBe("");
    expect(trackUriOf({ uri: "spotify:track:bad/uri" })).toBe("");
    expect(trackUriOf({})).toBe("");
    expect(trackUriOf(null)).toBe("");
  });

  test("refreshAwareStatus hides only transient loading text while refreshing", () => {
    expect(refreshAwareStatus({ text: "Loading your music\u2026", tone: "" }, true)).toBeNull();
    expect(refreshAwareStatus({ text: "Searching\u2026", tone: "" }, true)).toBeNull();
    expect(refreshAwareStatus({ text: "Connecting\u2026", tone: "" }, true)).toBeNull();
    const error = { text: "Loading failed", tone: "error" as const };
    expect(refreshAwareStatus(error, true)).toBe(error);
    const action = { text: "Start Spotify to load your music.", tone: "info" as const };
    expect(refreshAwareStatus(action, true)).toBe(action);
    const loading = { text: "Loading your music\u2026", tone: "" as const };
    expect(refreshAwareStatus(loading, false)).toBe(loading);
  });

  test("formatUptime and healthSummary show server health honestly", () => {
    expect(formatUptime(45)).toBe("45s");
    expect(formatUptime(3661)).toBe("1h 1m");
    expect(formatUptime(90061)).toBe("1d 1h");
    expect(
      healthSummary({ status: "ok", version: "1.2.3", ffmpeg: "ok", uptimeSeconds: 3661 }, "", false),
    ).toBe("Server ok \u00b7 v1.2.3 \u00b7 FFmpeg ok \u00b7 up 1h 1m");
    expect(healthSummary({ status: "degraded", ffmpeg: "unavailable" }, "", false)).toBe(
      "Server degraded \u00b7 FFmpeg unavailable",
    );
    expect(healthSummary(null, "Health check failed.", false)).toBe("Health check failed.");
    expect(healthSummary(null, "", true)).toBe("Checking server\u2026");
  });
});

describe("web library defaults", () => {
  test("a new store opens Library on Playlists", () => {
    const store = newStore();
    expect(store.libraryTab).toBe("playlists");
  });

  test("startSpotifyForHome honors busy guards and reloads Home when ready", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(fixture())));
    const store = newStore();
    const start = vi.spyOn(store, "startSpotify").mockResolvedValue();
    const loadHome = vi.spyOn(store, "loadHome").mockResolvedValue();

    store.applyState(fixture({ playback: "stopped", lifecycle: { state: "stopped", idleTimeoutMs: 1_800_000 } }));
    store.pending = true;
    await store.startSpotifyForHome();
    expect(start).not.toHaveBeenCalled();
    expect(loadHome).not.toHaveBeenCalled();

    store.pending = false;
    store.lifecycleBusy = true;
    await store.startSpotifyForHome();
    expect(start).not.toHaveBeenCalled();
    expect(loadHome).not.toHaveBeenCalled();

    store.lifecycleBusy = false;
    store.applyState(fixture());
    await store.startSpotifyForHome();
    expect(loadHome).toHaveBeenCalledWith(true);
  });
});

describe("Spotify track likes", () => {
  test("loads liked state and sends the explicit desired state on toggle", async () => {
    const uri = "spotify:track:trackone";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith("/api/track/liked")) {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          return response({ uri: body.uri, liked: body.liked });
        }
        return response({ uri, liked: false });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    await vi.waitFor(() =>
      expect(store.trackLike).toEqual({ uri, liked: false, status: "ready" }),
    );
    const get = calls.find((call) => call.url.startsWith("/api/track/liked"));
    expect(get?.init?.method).toBeUndefined();
    expect(get?.url).toBe(`/api/track/liked?uri=${encodeURIComponent(uri)}`);

    await store.toggleTrackLike();
    expect(store.trackLike).toEqual({ uri, liked: true, status: "ready" });
    const post = calls.find((call) => call.init?.method === "POST");
    expect(post?.url).toBe("/api/track/liked");
    expect(JSON.parse(String(post?.init?.body))).toEqual({ uri, liked: true });
    expect(JSON.parse(String(post?.init?.body))).not.toHaveProperty("liked", "toggle");
  });

  test("unconfirmed or failed mutations never flip liked state and retry only re-reads", async () => {
    const uri = "spotify:track:trackone";
    let postMode: "mismatch" | "fail" = "mismatch";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/track/liked")) {
        if (init?.method === "POST") {
          return postMode === "mismatch"
            ? response({ uri, liked: false })
            : response({ error: "bridge unavailable" }, 503);
        }
        return response({ uri, liked: false });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    await vi.waitFor(() => expect(store.trackLike.status).toBe("ready"));

    await store.toggleTrackLike();
    expect(store.trackLike).toEqual({ uri, liked: false, status: "failed" });

    postMode = "fail";
    store.retryTrackLike();
    await vi.waitFor(() => expect(store.trackLike.status).toBe("ready"));
    const getCount = fetchMock.mock.calls.filter(
      ([input, init]) => String(input).startsWith("/api/track/liked") && init?.method !== "POST",
    ).length;
    expect(getCount).toBe(2);

    await store.toggleTrackLike();
    expect(store.trackLike).toEqual({ uri, liked: false, status: "failed" });
    expect(store.trackLike.liked).toBe(false);
  });

  test("stale responses for a previous track are ignored", async () => {
    const uriA = "spotify:track:trackone";
    const uriB = "spotify:track:tracktwo";
    const pending = new Map<string, (value: Response) => void>();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/track/liked")) {
        const uri = decodeURIComponent(url.split("uri=")[1] || "");
        return new Promise<Response>((resolve) => pending.set(uri, resolve));
      }
      return Promise.resolve(response(fixture()));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture({ track: { title: "A", uri: uriA } }));
    expect(store.trackLike).toEqual({ uri: uriA, liked: false, status: "loading" });

    store.applyState(fixture({ track: { title: "B", uri: uriB } }));
    expect(store.trackLike).toEqual({ uri: uriB, liked: false, status: "loading" });
    pending.get(uriB)?.(response({ uri: uriB, liked: true }));
    await vi.waitFor(() =>
      expect(store.trackLike).toEqual({ uri: uriB, liked: true, status: "ready" }),
    );
    pending.get(uriA)?.(response({ uri: uriA, liked: false }));
    await Promise.resolve();
    expect(store.trackLike).toEqual({ uri: uriB, liked: true, status: "ready" });
  });

  test("tracks without a strict Spotify track URI keep the heart unavailable", () => {
    const fetchMock = vi.fn(async () => response(fixture()));
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture({ track: { title: "Advert", trackId: "/com/spotify/ad/123" } }));
    expect(store.trackLike).toEqual({ uri: "", liked: false, status: "unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pull-to-refresh refreshCurrent", () => {
  test("refreshes state and the active home list, keeping pullRefreshing set until both settle", async () => {
    const homeResolvers: Array<(value: Response) => void> = [];
    const requests: string[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/state") return Promise.resolve(response(fixture()));
      if (url === "/api/home") {
        return new Promise<Response>((resolve) => {
          homeResolvers.push(resolve);
        });
      }
      return Promise.resolve(response({ ok: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    // Avoid the automatic initial home load from the test fixture.
    requests.length = 0;
    store.activeView = "home";
    store.homeCache = { available: true, playlists: [], recent: [], liked: [] };
    store.homeStatus = null;
    store.notify();

    const refresh = store.refreshCurrent();
    expect(store.pullRefreshing).toBe(true);
    await vi.waitFor(() => expect(requests).toContain("/api/state"));
    expect(requests).toContain("/api/home");
    expect(refreshAwareStatus(store.homeStatus, store.pullRefreshing)).toBeNull();
    homeResolvers[0](response({ available: true, playlists: [{ uri: "spotify:playlist:1", name: "Fresh" }] }));
    await refresh;
    expect(store.pullRefreshing).toBe(false);
    expect(store.homeCache?.playlists?.[0]?.name).toBe("Fresh");
  });

  test("refreshes the active library section (history uses the history endpoint)", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/state") return response(fixture());
      if (url === "/api/library") return response({ available: true, liked: [], playlists: [] });
      if (url.startsWith("/api/history")) {
        return response({ available: true, items: [], offset: 0, limit: 20, total: 0, hasMore: false });
      }
      if (url === "/api/home") return response({ available: true, recent: [], liked: [], playlists: [] });
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "library";
    store.libraryTab = "history";
    requests.length = 0;

    await store.refreshCurrent();
    expect(requests).toContain("/api/state");
    expect(requests.some((url) => url.startsWith("/api/history"))).toBe(true);
    expect(requests).not.toContain("/api/home");
    expect(requests).not.toContain("/api/library");
  });
});

describe("server health and repeat preference", () => {
  test("checkHealth reads /healthz and records version, FFmpeg and uptime", async () => {
    const fetchMock = vi.fn(async () =>
      response({ status: "ok", version: "1.2.3", ffmpeg: "ok", uptimeSeconds: 3661 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    await store.checkHealth();
    expect(fetchMock).toHaveBeenCalledWith("/healthz", expect.objectContaining({ cache: "no-store" }));
    expect(store.health).toEqual({ status: "ok", version: "1.2.3", ffmpeg: "ok", uptimeSeconds: 3661 });
    expect(store.menuVersion).toBe("v1.2.3");
    expect(store.healthBusy).toBe(false);
    expect(healthSummary(store.health, store.healthError, store.healthBusy)).toContain("up 1h 1m");
  });

  test("degraded health stays visible and never fakes an ok status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ status: "degraded", version: "1.2.3", ffmpeg: "unavailable" }, 503)));
    const store = newStore();
    await store.checkHealth();
    expect(store.health?.status).toBe("degraded");
    expect(healthSummary(store.health, store.healthError, store.healthBusy)).toBe(
      "Server degraded \u00b7 v1.2.3 \u00b7 FFmpeg unavailable",
    );
  });

  test("setRepeat uses the real repeat API and respects capabilities", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/repeat") {
        expect(init?.method).toBe("PUT");
        return response(fixture({ repeat: JSON.parse(String(init?.body)).mode }));
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture({ repeat: "none" }));
    await store.setRepeat("track");
    const call = fetchMock.mock.calls.find(([input]) => String(input) === "/api/repeat");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ mode: "track" });
    expect(store.repeatMode).toBe("track");

    const noRepeat = newStore();
    noRepeat.applyState(fixture({ capabilities: { ...caps, repeat: false } }));
    fetchMock.mockClear();
    await noRepeat.setRepeat("context");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("quick wins: recent searches, sleep timer, queue clear, caches", () => {
  test("recent searches keep the last six unique terms and survive reload", () => {
    expect(addRecentSearch(["alpha", "beta"], "ALPHA")).toEqual(["ALPHA", "beta"]);
    expect(addRecentSearch(["a", "b", "c", "d", "e", "f"], "g")).toEqual(["g", "a", "b", "c", "d", "e"]);
    expect(addRecentSearch(["a"], "   ")).toEqual(["a"]);
  });

  test("submitSearch records searches, recent search replays them, and clear empties the window", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/search")) return response({ query: decodeURIComponent(url.split("q=")[1] || ""), tracks: [] });
      if (url.startsWith("/api/track/liked")) return response({ uri: "spotify:track:trackone", liked: false });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    for (const term of ["one", "two", "three", "four", "five", "six", "seven"]) {
      store.searchQuery = term;
      store.submitSearch();
      await vi.waitFor(() => expect(store.searchStatus).toBeNull());
    }
    expect(store.recentSearches).toEqual(["seven", "six", "five", "four", "three", "two"]);
    const stored = JSON.parse(localStorage.getItem("ra_recent_searches") || "[]");
    expect(stored).toHaveLength(6);

    store.searchQuery = "five";
    store.submitSearch();
    await vi.waitFor(() => expect(store.searchStatus).toBeNull());
    expect(store.recentSearches[0]).toBe("five");
    expect(store.recentSearches).toHaveLength(6);

    const callsBefore = fetchMock.mock.calls.length;
    store.submitRecentSearch("three");
    await vi.waitFor(() => expect(store.searchQuery).toBe("three"));
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore));
    expect(store.recentSearches[0]).toBe("three");

    store.clearRecentSearches();
    expect(store.recentSearches).toEqual([]);
    expect(JSON.parse(localStorage.getItem("ra_recent_searches") || "[]")).toEqual([]);
  });

  test("sleep timer pauses playback at expiry and reports remaining time", async () => {
    expect(sleepTimerDurationMs("off", 0)).toBe(0);
    expect(sleepTimerDurationMs("15", 0)).toBe(15 * 60_000);
    expect(sleepTimerDurationMs("end", 4200)).toBe(4200);
    expect(sleepTimerSummary("off", null, 1000)).toBe("Sleep timer off.");
    expect(sleepTimerSummary("30", 1000 + 90_000, 1000)).toBe("Pausing in 1:30.");
    expect(sleepTimerSummary("end", 1000 + 42_000, 1000)).toBe(
      "Pausing at the end of this track (0:42).",
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pause") return response(fixture({ playing: false, playback: "idle" }));
      if (url.startsWith("/api/track/liked")) return response({ uri: "spotify:track:trackone", liked: false });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture({ playing: true, playback: "playing" }));
    store.setSleepTimer("15");
    expect(store.sleepTimerMode).toBe("15");
    expect(store.sleepTimerEndsAt).toBeGreaterThan(Date.now());
    store.setSleepTimer("end");
    expect(store.sleepTimerMode).toBe("end");

    store.sleepTimerEndsAt = Date.now() - 1;
    store.tickProgress();
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.some(([input]) => String(input) === "/api/pause")).toBe(true),
    );
    expect(store.sleepTimerMode).toBe("off");
    expect(store.sleepTimerEndsAt).toBeNull();
    expect(store.banner?.text).toContain("Sleep timer");
    const pause = fetchMock.mock.calls.find(([input]) => String(input) === "/api/pause");
    expect(pause?.[1]?.method).toBe("POST");

    store.setSleepTimer("off");
    expect(store.sleepTimerMode).toBe("off");
  });

  test("clearQueue deletes every queued URI and reloads the queue", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const queueData = {
      available: true,
      current: null,
      nextUp: [{ uri: "spotify:track:next", name: "Next" }],
      queue: [
        { uri: "spotify:track:a", name: "A", queueUid: "queue-item-a" },
        { uri: "spotify:track:b", name: "B", queueUid: "queue-item-b" },
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "/api/queue") {
        if (init?.method === "DELETE") return response({ ok: true });
        return response({ available: true, current: null, nextUp: queueData.nextUp, queue: [] });
      }
      if (url.startsWith("/api/track/liked")) return response({ uri: "spotify:track:trackone", liked: false });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "queue";
    store.queueCache = { ...queueData };
    await store.clearQueue();

    const deletes = calls.filter((call) => call.url === "/api/queue" && call.init?.method === "DELETE");
    expect(deletes.map((call) => JSON.parse(String(call.init?.body)))).toEqual([
      { uri: "spotify:track:a", queueUid: "queue-item-a" },
      { uri: "spotify:track:b", queueUid: "queue-item-b" },
    ]);
    expect(calls.some((call) => call.url === "/api/queue" && call.init?.method !== "DELETE")).toBe(true);
    expect(store.queueClearing).toBe(false);
    expect(store.queueCache?.queue).toEqual([]);
    expect(store.banner?.text).toContain("Cleared 2 queued tracks");
  });

  test("persisted discovery caches open instantly and refresh in the background", async () => {
    const cachedHome = {
      available: true,
      playlists: [{ uri: "spotify:playlist:cached", name: "Cached Playlist", owner: "You", tracks: 2 }],
      recent: [],
      liked: [],
    };
    writeCachedData(CACHE_HOME_KEY, cachedHome);
    writeCachedData(CACHE_LIBRARY_KEY, { available: true, liked: [], playlists: [] });
    writeCachedData(CACHE_QUEUE_KEY, { available: true, current: null, nextUp: [], queue: [] });

    const homeResolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/home") {
        return new Promise<Response>((resolve) => homeResolvers.push(resolve));
      }
      if (url.startsWith("/api/track/liked")) return Promise.resolve(response({ uri: "spotify:track:trackone", liked: false }));
      return Promise.resolve(response(fixture()));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    expect(store.homeCache?.playlists?.[0]?.name).toBe("Cached Playlist");
    expect(store.libraryCache?.available).toBe(true);
    expect(store.queueCache?.available).toBe(true);

    store.applyState(fixture());
    store.activeView = "home";
    store.loadHome(false);
    // Cached content is shown immediately while the background refresh runs.
    expect(store.homeCache?.playlists?.[0]?.name).toBe("Cached Playlist");
    expect(homeResolvers.length).toBe(1);
    homeResolvers[0](response({
      available: true,
      playlists: [{ uri: "spotify:playlist:fresh", name: "Fresh Playlist", owner: "You", tracks: 3 }],
      recent: [],
      liked: [],
    }));
    await vi.waitFor(() => expect(store.homeCache?.playlists?.[0]?.name).toBe("Fresh Playlist"));
    expect(JSON.parse(localStorage.getItem(CACHE_HOME_KEY) || "{}").playlists[0].name).toBe("Fresh Playlist");

    const reloaded = newStore();
    expect(reloaded.homeCache?.playlists?.[0]?.name).toBe("Fresh Playlist");
  });
});

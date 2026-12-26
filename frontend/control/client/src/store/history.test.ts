import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlStore } from "./ControlStore";
import { CACHE_HISTORY_KEY, clearDiscoveryCaches, writeCachedData } from "../services/storage";
import type { DiscoveryTrack, StatePayload } from "../types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: true,
    playback: "playing",
    track: {
      title: "Track",
      artist: "Artist",
      album: "Album",
      durationMs: 180_000,
      trackId: "spotify:track:one",
      uri: "spotify:track:one",
    },
    positionMs: 1000,
    volume: 0.5,
    repeat: "none",
    capabilities: caps,
    stream: { container: "ogg", codec: "opus", bitrateKbps: 128, sampleRate: 48_000, channels: 2 },
    reconciled: true,
    lifecycle: { state: "ready" },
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

function track(uri: string, name: string): DiscoveryTrack {
  return { uri: `spotify:track:${uri}`, name, artists: ["Artist"], album: "Album" };
}

function historyResponse(
  items: DiscoveryTrack[],
  offset: number,
  limit: number,
  total: number,
  hasMore: boolean,
) {
  return response({
    available: true,
    source: "client",
    items,
    offset,
    limit,
    total,
    hasMore,
  });
}

const repeat = track("repeat", "Repeat");
const third = track("three", "Third");

describe("web listening history", () => {
  test("loads a growing prefix, preserves repeats and stops at the actual end", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/history?offset=0&limit=20") {
        return historyResponse([repeat, repeat], 0, 20, 21, true);
      }
      if (url === "/api/history?offset=0&limit=40") {
        return historyResponse([repeat, repeat, third], 0, 40, 21, false);
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(true);
    expect(requests.filter((url) => url.startsWith("/api/history"))).toEqual([
      "/api/history?offset=0&limit=20",
    ]);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual([
      "spotify:track:repeat",
      "spotify:track:repeat",
    ]);
    expect(store.historyCache?.hasMore).toBe(true);
    expect(store.historyStatus).toBeNull();
    expect(JSON.parse(localStorage.getItem(CACHE_HISTORY_KEY) || "{}").items).toHaveLength(2);

    await store.loadMoreHistory();
    expect(requests.filter((url) => url.startsWith("/api/history"))).toEqual([
      "/api/history?offset=0&limit=20",
      "/api/history?offset=0&limit=40",
    ]);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual([
      "spotify:track:repeat",
      "spotify:track:repeat",
      "spotify:track:three",
    ]);
    expect(store.historyCache?.hasMore).toBe(false);
    expect(store.historyLoadingMore).toBe(false);
    expect(JSON.parse(localStorage.getItem(CACHE_HISTORY_KEY) || "{}").items).toHaveLength(3);

    await store.loadMoreHistory();
    expect(requests.filter((url) => url.startsWith("/api/history"))).toHaveLength(2);
  });

  test("initial failure surfaces an error with Retry and recovers", async () => {
    let fail = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/history")) {
        return fail
          ? response({ error: "discovery unavailable" }, 503)
          : historyResponse([repeat], 0, 20, 1, false);
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(true);
    expect(store.historyCache?.available).toBe(false);
    expect(store.historyStatus?.tone).toBe("error");
    expect(store.historyStatus?.text).toContain("Discovery is unavailable");
    expect(store.historyStatus?.actions?.[0]?.label).toBe("Retry");

    fail = false;
    await store.loadHistory(true);
    expect(store.historyCache?.available).toBe(true);
    expect(store.historyCache?.items).toHaveLength(1);
    expect(store.historyStatus).toBeNull();
  });

  test("load-more failure keeps loaded pages and retries the same growing prefix", async () => {
    let fail = false;
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/history?offset=0&limit=20") {
        return historyResponse([repeat, repeat], 0, 20, 21, true);
      }
      if (url === "/api/history?offset=0&limit=40") {
        if (fail) return response({ error: "timeout" }, 504);
        return historyResponse([repeat, repeat, third], 0, 40, 21, false);
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    await store.loadHistory(true);

    fail = true;
    await store.loadMoreHistory();
    expect(store.historyCache?.items).toHaveLength(2);
    expect(store.historyLoadingMore).toBe(false);
    expect(store.historyStatus?.tone).toBe("error");
    expect(store.historyStatus?.text).toContain("Discovery timed out");
    expect(store.historyStatus?.actions?.[0]?.label).toBe("Retry");

    fail = false;
    await store.loadMoreHistory();
    expect(requests.filter((url) => url === "/api/history?offset=0&limit=40")).toHaveLength(2);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual([
      "spotify:track:repeat",
      "spotify:track:repeat",
      "spotify:track:three",
    ]);
    expect(store.historyStatus).toBeNull();
  });

  test("shifting plays replace the loaded prefix without offset drift or deduping repeats", async () => {
    let snapshot = Array.from({ length: 25 }, (_, index) =>
      track(index === 0 ? "repeat" : `old-${index}`, index === 0 ? "Repeat" : `Old ${index}`),
    );
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (!url.startsWith("/api/history")) return response({ available: true });
      const parsed = new URL(url, "https://test.local");
      if (requests.filter((item) => item.startsWith("/api/history")).length === 2) {
        // Two new plays arrive after the first page was loaded.
        snapshot = [
          track("new-one", "New One"),
          track("new-two", "New Two"),
          track("repeat-again", "Repeat"),
          ...snapshot,
        ];
      }
      const offset = Number(parsed.searchParams.get("offset") || 0);
      const limit = Number(parsed.searchParams.get("limit") || 20);
      return historyResponse(
        snapshot.slice(offset, offset + limit),
        offset,
        limit,
        snapshot.length,
        offset + limit < snapshot.length,
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(true);
    expect(store.historyCache?.items).toHaveLength(20);
    await store.loadMoreHistory();
    expect(requests.filter((url) => url.startsWith("/api/history"))).toEqual([
      "/api/history?offset=0&limit=20",
      "/api/history?offset=0&limit=40",
    ]);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual(
      snapshot.slice(0, 40).map((item) => item.uri),
    );
    expect(store.historyCache?.items?.filter((item) => item.uri === "spotify:track:repeat")).toHaveLength(1);
    expect(
      store.historyCache?.items?.filter((item) => item.uri === "spotify:track:new-one"),
    ).toHaveLength(1);
    expect(store.historyCache?.total).toBe(28);
  });

  test("constant-size rotation replaces the prefix even when total is unchanged", async () => {
    let snapshot = Array.from({ length: 25 }, (_, index) =>
      track(index === 0 ? "repeat" : `old-${index}`, index === 0 ? "Repeat" : `Old ${index}`),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.startsWith("/api/history")) return response({ available: true });
      const parsed = new URL(url, "https://test.local");
      if (parsed.searchParams.get("limit") === "40") {
        // Newest-first rotation keeps 25 items by dropping the oldest.
        snapshot = [track("new-one", "New One"), ...snapshot.slice(0, 24)];
      }
      const offset = Number(parsed.searchParams.get("offset") || 0);
      const limit = Number(parsed.searchParams.get("limit") || 20);
      return historyResponse(
        snapshot.slice(offset, offset + limit),
        offset,
        limit,
        snapshot.length,
        offset + limit < snapshot.length,
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(true);
    await store.loadMoreHistory();
    expect(store.historyCache?.total).toBe(25);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual(
      snapshot.map((item) => item.uri),
    );
    expect(store.historyCache?.items?.filter((item) => item.uri === "spotify:track:repeat")).toHaveLength(1);
  });

  test("transient refresh failure keeps loaded pages and stale retry does not loop", async () => {
    writeCachedData(CACHE_HISTORY_KEY, {
      available: true,
      items: [repeat, repeat],
      offset: 0,
      limit: 20,
      total: 21,
      hasMore: true,
    });
    let fail = true;
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.startsWith("/api/history")) {
        return fail
          ? response({ error: "temporary outage" }, 503)
          : historyResponse([third], 0, 20, 1, false);
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(false);
    expect(requests.filter((url) => url.startsWith("/api/history"))).toHaveLength(1);
    expect(store.historyCache?.available).toBe(true);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual([
      "spotify:track:repeat",
      "spotify:track:repeat",
    ]);
    expect(store.historyStatus?.tone).toBe("error");
    expect(store.historyStatus?.actions?.[0]?.label).toBe("Retry");

    store.activeView = "library";
    store.libraryTab = "history";
    await store.loadHistory(false);
    await store.loadHistory(false);
    store.applyState(fixture());
    store.applyState(fixture());
    await Promise.resolve();
    expect(requests.filter((url) => url.startsWith("/api/history"))).toHaveLength(1);
    expect(store.historyCache?.items).toHaveLength(2);
    expect(store.historyStatus?.tone).toBe("error");

    fail = false;
    await store.loadHistory(true);
    expect(requests.filter((url) => url.startsWith("/api/history"))).toHaveLength(2);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual(["spotify:track:three"]);
    expect(store.historyStatus).toBeNull();
    store.applyState(fixture());
    await Promise.resolve();
    expect(requests.filter((url) => url.startsWith("/api/history"))).toHaveLength(2);
  });

  test("null page metadata falls back safely and empty pages keep backend hasMore", async () => {
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.startsWith("/api/history")) return response({ available: true });
      call += 1;
      if (call === 1) {
        return response({
          available: true,
          items: [repeat, null],
          offset: null,
          limit: null,
          total: null,
          source: null,
          error: null,
          hasMore: true,
        });
      }
      return response({
        available: true,
        items: null,
        offset: null,
        limit: null,
        total: null,
        source: null,
        error: null,
        hasMore: true,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(true);
    expect(store.historyCache?.offset).toBe(0);
    expect(store.historyCache?.limit).toBe(20);
    expect(store.historyCache?.total).toBe(1);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual(["spotify:track:repeat"]);
    expect(store.historyCache?.hasMore).toBe(true);
    expect(store.historyCache?.source).toBeUndefined();
    expect(store.historyCache?.error).toBeUndefined();

    await store.loadMoreHistory();
    expect(store.historyCache?.offset).toBe(0);
    expect(store.historyCache?.limit).toBe(40);
    expect(store.historyCache?.items).toEqual([]);
    expect(store.historyCache?.hasMore).toBe(true);
    expect(store.historyCanLoadMore).toBe(true);
  });

  test("Show more waits for an in-flight refresh and applies against the fresh prefix", async () => {
    const snapshot = Array.from({ length: 60 }, (_, index) =>
      track(`old-${index}`, `Old ${index}`),
    );
    const requests: string[] = [];
    let historyCalls = 0;
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshBlocked = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (!url.startsWith("/api/history")) return response({ available: true });
      historyCalls += 1;
      if (historyCalls === 2) {
        markRefreshStarted();
        await refreshBlocked;
      }
      const parsed = new URL(url, "https://test.local");
      const offset = Number(parsed.searchParams.get("offset") || 0);
      const limit = Number(parsed.searchParams.get("limit") || 20);
      return historyResponse(
        snapshot.slice(offset, offset + limit),
        offset,
        limit,
        snapshot.length,
        offset + limit < snapshot.length,
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());

    await store.loadHistory(true);
    const refresh = store.loadHistory(true);
    await refreshStarted;
    expect(requests.filter((url) => url.startsWith("/api/history"))).toEqual([
      "/api/history?offset=0&limit=20",
      "/api/history?offset=0&limit=20",
    ]);

    const more = store.loadMoreHistory();
    const queuedRefresh = store.loadHistory(false);
    expect(requests.filter((url) => url.startsWith("/api/history"))).toHaveLength(2);
    snapshot.unshift(track("new-0", "New 0"));
    releaseRefresh();
    await refresh;
    await queuedRefresh;
    await more;

    expect(requests.filter((url) => url.startsWith("/api/history"))).toEqual([
      "/api/history?offset=0&limit=20",
      "/api/history?offset=0&limit=20",
      "/api/history?offset=0&limit=40",
    ]);
    expect(store.historyCache?.items?.map((item) => item.uri)).toEqual(
      snapshot.slice(0, 40).map((item) => item.uri),
    );
    expect(store.historyLoadingMore).toBe(false);
    expect(store.historyStatus).toBeNull();
  });

  test("cached history opens independently and is cleared with discovery caches", () => {
    writeCachedData(CACHE_HISTORY_KEY, {
      available: true,
      items: [repeat],
      offset: 0,
      limit: 20,
      total: 1,
      hasMore: false,
    });
    const store = newStore();
    expect(store.historyCache?.items).toHaveLength(1);
    clearDiscoveryCaches();
    expect(localStorage.getItem(CACHE_HISTORY_KEY)).toBeNull();
  });

  test("loading history does not request home or library", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      return historyResponse([repeat], 0, 20, 1, false);
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "library";
    store.libraryTab = "history";
    await store.loadHistory(true);
    expect(requests.filter((url) => url.startsWith("/api/history"))).toEqual([
      "/api/history?offset=0&limit=20",
    ]);
    expect(requests).not.toContain("/api/home");
    expect(requests).not.toContain("/api/library");
  });
});

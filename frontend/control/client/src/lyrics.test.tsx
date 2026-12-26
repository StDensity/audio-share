import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "./App";
import { ControlStore } from "./store/ControlStore";
import {
  activeLyricIndex,
  lyricsFailedMessage,
  lyricsUnavailableMessage,
  parseLyricsResponse,
} from "./services/lyrics";
import type { StatePayload } from "./types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    serverTime: "2026-01-01T00:00:00Z",
    playing: false,
    playback: "idle",
    track: {
      title: "Mock Track One",
      artist: "Mock Artist",
      album: "Mock Album",
      artworkUrl: "",
      durationMs: 200_000,
      trackId: "spotify:track:abc123",
      uri: "spotify:track:abc123",
    },
    positionMs: 5_000,
    volume: 0.8,
    repeat: "none",
    capabilities: caps,
    stream: { container: "ogg", codec: "opus", bitrateKbps: 128, sampleRate: 48_000, channels: 2 },
    reconciled: true,
    lifecycle: { state: "ready", idleTimeoutMs: 1_800_000 },
    ...overrides,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null),
    },
    json: async () => data,
  } as unknown as Response;
}

function syncedLyrics(uri: string, lines: Array<[number, string]>) {
  return {
    uri,
    available: true,
    synced: true,
    lines: lines.map(([startTimeMs, text]) => ({ startTimeMs, text })),
  };
}

function lyricsFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/track/liked")) {
      const uri = decodeURIComponent(url.split("uri=")[1] || "");
      return jsonResponse({ uri, liked: false });
    }
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function lyricsCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/api/lyrics"));
}

function trackState(
  uri: string,
  title: string,
  positionMs: number,
  serverTime: string,
): StatePayload {
  return fixture({
    positionMs,
    serverTime,
    track: {
      title,
      artist: "Synthetic Artist",
      album: "Synthetic Album",
      durationMs: 180_000,
      trackId: uri,
      uri,
    },
  });
}

const stores: ControlStore[] = [];
const originalScrollTo = (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;

function newStore(overrides: StatePayload = {}): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "search";
  store.applyState(fixture(overrides));
  return store;
}

function stubScrollTo() {
  const scrollTo = vi.fn(function (this: HTMLElement, options?: ScrollToOptions) {
    if (options && typeof options === "object" && typeof options.top === "number") {
      this.scrollTop = options.top;
    }
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value: scrollTo,
  });
  return scrollTo;
}

function setSyncedGeometry(scroller: HTMLElement, lines: NodeListOf<Element>) {
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2000 });
  lines.forEach((line, index) => {
    Object.defineProperty(line, "offsetTop", { configurable: true, value: 100 + index * 300 });
    Object.defineProperty(line, "offsetHeight", { configurable: true, value: 40 });
  });
}

function touchEvent(type: string, y: number): TouchEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const point = { clientX: 100, clientY: y };
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [point],
  });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  return event;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalScrollTo === undefined) {
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  } else {
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: originalScrollTo,
    });
  }
});

describe("lyrics helpers", () => {
  test("validates normalized synced, plain and unavailable responses", () => {
    const uri = "spotify:track:abc123";
    expect(
      parseLyricsResponse(
        {
          uri,
          available: true,
          synced: true,
          lines: [
            { startTimeMs: 0, text: "Synthetic line one" },
            { startTimeMs: 4200, text: " Synthetic line two " },
          ],
        },
        uri,
      ),
    ).toEqual({
      available: true,
      synced: true,
      lines: [
        { startTimeMs: 0, text: "Synthetic line one" },
        { startTimeMs: 4200, text: "Synthetic line two" },
      ],
      reason: "",
    });

    expect(
      parseLyricsResponse(
        {
          uri,
          available: true,
          synced: false,
          lines: [
            { startTimeMs: 99, text: "Synthetic verse one" },
            { startTimeMs: 0, text: "" },
            { startTimeMs: 0, text: "Synthetic verse two" },
          ],
        },
        uri,
      ),
    ).toEqual({
      available: true,
      synced: false,
      lines: [
        { startTimeMs: 0, text: "Synthetic verse one" },
        { startTimeMs: 0, text: "" },
        { startTimeMs: 0, text: "Synthetic verse two" },
      ],
      reason: "",
    });

    expect(parseLyricsResponse({ uri, available: false, synced: false, lines: [], reason: "no_lyrics" }, uri)).toEqual({
      available: false,
      synced: false,
      lines: [],
      reason: "no_lyrics",
    });
    expect(
      parseLyricsResponse({ uri, available: false, synced: false, lines: [], reason: "private provider detail" }, uri),
    ).toEqual({ available: false, synced: false, lines: [], reason: "unavailable" });

    const invalid: unknown[] = [
      null,
      [],
      {},
      { uri: "spotify:track:other", available: false, synced: false, lines: [] },
      { uri, available: true, synced: true, lines: [] },
      { uri, available: true, synced: false, lines: [] },
      { uri, available: true, synced: "yes", lines: [{ startTimeMs: 0, text: "x" }] },
      { uri, available: true, synced: true, lines: [{ text: "missing time" }] },
      { uri, available: true, synced: true, lines: [{ startTimeMs: -1, text: "x" }] },
      { uri, available: true, synced: true, lines: [{ startTimeMs: 86_400_001, text: "x" }] },
      {
        uri,
        available: true,
        synced: true,
        lines: [
          { startTimeMs: 500, text: "first" },
          { startTimeMs: 400, text: "backwards" },
        ],
      },
      { uri, available: true, synced: true, lines: [{ startTimeMs: 0, text: "x".repeat(301) }] },
      { uri, available: true, synced: true, lines: [{ startTimeMs: 0, text: "" }] },
      { uri, available: true, synced: false, lines: [{ startTimeMs: 0, text: "" }] },
      { uri, available: false, synced: true, lines: [] },
      { uri, available: false, synced: false, lines: [{ startTimeMs: 0, text: "should not appear" }] },
      {
        uri,
        available: true,
        synced: false,
        lines: Array.from({ length: 501 }, () => ({ startTimeMs: 0, text: "line" })),
      },
    ];
    for (const raw of invalid) {
      expect(parseLyricsResponse(raw, uri), JSON.stringify(raw)).toBeNull();
    }
  });

  test("finds the active line from existing playback position bounds", () => {
    const lines = [
      { startTimeMs: 0, text: "zero" },
      { startTimeMs: 4_000, text: "four" },
      { startTimeMs: 8_000, text: "eight" },
      { startTimeMs: 12_000, text: "twelve" },
    ];
    expect(activeLyricIndex(lines, -1)).toBe(-1);
    expect(activeLyricIndex(lines, 0)).toBe(0);
    expect(activeLyricIndex(lines, 3_999)).toBe(0);
    expect(activeLyricIndex(lines, 4_000)).toBe(1);
    expect(activeLyricIndex(lines, 11_999)).toBe(2);
    expect(activeLyricIndex(lines, 99_000)).toBe(3);
    expect(activeLyricIndex([{ startTimeMs: 500, text: "later" }], 100)).toBe(-1);
    expect(activeLyricIndex([], 100)).toBe(-1);

    expect(lyricsUnavailableMessage("no_lyrics")).toContain("No lyrics");
    expect(lyricsUnavailableMessage("instrumental")).toContain("Instrumental");
    expect(lyricsUnavailableMessage("no_track")).toContain("Nothing is playing");
    expect(lyricsUnavailableMessage("something-else")).toContain("aren't available");
    expect(lyricsFailedMessage("rate_limited")).toContain("temporarily unavailable");
    expect(lyricsFailedMessage("timeout")).toContain("too long");
    expect(lyricsFailedMessage("failed")).toBe("Lyrics couldn't be loaded.");
  });
});

describe("web lyrics overlay", () => {
  test("lyrics button loads synced lines and follows position with highlight, seek and manual-scroll pause", async () => {
    const uri = "spotify:track:abc123";
    const scrollTo = stubScrollTo();
    const fetchMock = lyricsFetch((url) => {
      if (url.startsWith("/api/lyrics")) {
        return jsonResponse(
          syncedLyrics(uri, [
            [0, "Synthetic line one"],
            [4000, "Synthetic line two"],
            [8000, "Synthetic line three"],
            [12000, "Synthetic line four"],
          ]),
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const store = newStore({ positionMs: 5000 });
    const seekSpy = vi.spyOn(store, "seekTo").mockResolvedValue(undefined);
    const view = render(<App store={store} autoStart={false} />);
    const lyricsButton = view.container.querySelector<HTMLButtonElement>("#lyrics")!;
    expect(lyricsButton).not.toBeNull();
    expect(lyricsButton.getAttribute("aria-label")).toBe("Lyrics");
    lyricsButton.focus();
    fireEvent.click(lyricsButton);

    await waitFor(() => expect(view.container.querySelectorAll(".lyrics-line")).toHaveLength(4));
    expect(lyricsCalls(fetchMock)).toHaveLength(1);
    expect(String(lyricsCalls(fetchMock)[0][0])).toBe("/api/lyrics?uri=spotify%3Atrack%3Aabc123");
    expect(view.container.querySelector("#lyrics-overlay")?.getAttribute("aria-modal")).toBe("true");
    expect(view.container.querySelector("#lyrics-track-title")?.textContent).toBe("Mock Track One");
    expect(view.container.querySelector(".lyrics-line.active")?.textContent).toBe("Synthetic line two");
    expect(view.container.querySelector(".lyrics-line.active")?.getAttribute("aria-current")).toBe("true");

    const scroller = view.container.querySelector<HTMLDivElement>("#lyrics-scroll")!;
    setSyncedGeometry(scroller, view.container.querySelectorAll(".lyrics-line"));
    fireEvent.click(view.container.querySelectorAll(".lyrics-line")[3]);
    expect(seekSpy).toHaveBeenCalledWith(12000);
    expect(seekSpy).toHaveBeenCalledTimes(1);

    act(() => {
      store.applyState(fixture({ positionMs: 9000, serverTime: "2026-01-01T00:00:01Z" }));
    });
    await waitFor(() => expect(view.container.querySelector(".lyrics-line.active")?.textContent).toBe("Synthetic line three"));
    await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(1));
    expect(scrollTo.mock.calls[0][0]).toMatchObject({ top: 492, behavior: "auto" });
    expect(scroller.scrollTop).toBe(492);

    // The matching scroll event from the programmatic move is not treated as
    // manual, and a wheel event that does not move the list must not cancel follow.
    fireEvent.scroll(scroller);
    expect(view.container.querySelector("#lyrics-follow")).toBeNull();
    fireEvent.wheel(scroller);
    expect(view.container.querySelector("#lyrics-follow")).toBeNull();

    // Genuine manual scrolling pauses auto-follow until the user resumes it.
    scroller.scrollTop = 120;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(view.container.querySelector("#lyrics-follow")).not.toBeNull());
    const scrollCallsBeforeManual = scrollTo.mock.calls.length;

    act(() => {
      store.applyState(fixture({ positionMs: 15000, serverTime: "2026-01-01T00:00:02Z" }));
    });
    await waitFor(() => expect(view.container.querySelector(".lyrics-line.active")?.textContent).toBe("Synthetic line four"));
    expect(scrollTo.mock.calls.length).toBe(scrollCallsBeforeManual);

    fireEvent.click(view.container.querySelector("#lyrics-follow")!);
    await waitFor(() => expect(view.container.querySelector("#lyrics-follow")).toBeNull());
    await waitFor(() => expect(scrollTo.mock.calls.length).toBeGreaterThan(scrollCallsBeforeManual));
    expect(scroller.scrollTop).toBe(792);
    fireEvent.scroll(scroller);
    expect(view.container.querySelector("#lyrics-follow")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(view.container.querySelector("#lyrics-overlay")).toBeNull());
    expect(store.lyricsOpen).toBe(false);
    expect(document.activeElement).toBe(lyricsButton);
  });

  test("non-seekable synced lines stay accessible text without button semantics", async () => {
    const uri = "spotify:track:abc123";
    lyricsFetch(() =>
      jsonResponse(
        syncedLyrics(uri, [
          [0, "Synthetic line one"],
          [4000, "Synthetic line two"],
        ]),
      ),
    );
    const store = newStore({
      positionMs: 5000,
      capabilities: { ...caps, seek: false },
    });
    const seekSpy = vi.spyOn(store, "seekTo").mockResolvedValue(undefined);
    const view = render(<App store={store} autoStart={false} />);
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() => expect(view.container.querySelectorAll(".lyrics-line")).toHaveLength(2));

    const lines = Array.from(view.container.querySelectorAll(".lyrics-line"));
    for (const line of lines) {
      expect(line.tagName).toBe("SPAN");
      expect(line.hasAttribute("disabled")).toBe(false);
      expect(line.getAttribute("role")).toBeNull();
    }
    expect(lines[1].classList.contains("active")).toBe(true);
    expect(lines[1].getAttribute("aria-current")).toBe("true");
    expect(lines[1].textContent).toBe("Synthetic line two");
    fireEvent.click(lines[1]);
    expect(seekSpy).not.toHaveBeenCalled();
  });

  test("back button and swipe down dismiss, but a scrolled lyrics list does not swipe-dismiss", async () => {
    const uri = "spotify:track:abc123";
    lyricsFetch(() => jsonResponse(syncedLyrics(uri, [[0, "Synthetic line one"], [5000, "Synthetic line two"]])));
    const store = newStore({ positionMs: 1000 });
    const view = render(<App store={store} autoStart={false} />);
    const lyricsButton = view.container.querySelector<HTMLButtonElement>("#lyrics")!;
    lyricsButton.focus();
    fireEvent.click(lyricsButton);
    await waitFor(() => expect(view.container.querySelectorAll(".lyrics-line")).toHaveLength(2));

    const overlay = view.container.querySelector<HTMLElement>("#lyrics-overlay")!;
    const scroller = view.container.querySelector<HTMLDivElement>("#lyrics-scroll")!;
    scroller.scrollTop = 120;
    overlay.dispatchEvent(touchEvent("touchstart", 100));
    overlay.dispatchEvent(touchEvent("touchmove", 220));
    overlay.dispatchEvent(touchEvent("touchend", 220));
    expect(store.lyricsOpen).toBe(true);

    scroller.scrollTop = 0;
    overlay.dispatchEvent(touchEvent("touchstart", 100));
    overlay.dispatchEvent(touchEvent("touchmove", 220));
    overlay.dispatchEvent(touchEvent("touchend", 220));
    await waitFor(() => expect(view.container.querySelector("#lyrics-overlay")).toBeNull());
    expect(store.lyricsOpen).toBe(false);
    expect(document.activeElement).toBe(lyricsButton);

    fireEvent.click(lyricsButton);
    await waitFor(() => expect(view.container.querySelector("#lyrics-back")).not.toBeNull());
    fireEvent.click(view.container.querySelector("#lyrics-back")!);
    await waitFor(() => expect(view.container.querySelector("#lyrics-overlay")).toBeNull());
    expect(store.lyricsOpen).toBe(false);
  });

  test("renders plain unsynced lyrics and honest unavailable/failed states with retry", async () => {
    const uriA = "spotify:track:abc123";
    const uriB = "spotify:track:nolyrics";
    const uriC = "spotify:track:rate";
    let mode: "rate" | "ok" = "rate";
    const fetchMock = lyricsFetch((url) => {
      const requested = decodeURIComponent(url.split("uri=")[1] || "");
      if (requested === uriA) {
        return jsonResponse({
          uri: uriA,
          available: true,
          synced: false,
          lines: [
            { startTimeMs: 0, text: "Synthetic plain line one" },
            { startTimeMs: 0, text: "" },
            { startTimeMs: 0, text: "Synthetic plain line two" },
          ],
        });
      }
      if (requested === uriB) {
        return jsonResponse({ uri: uriB, available: false, synced: false, lines: [], reason: "no_lyrics" });
      }
      if (requested === uriC) {
        return mode === "rate"
          ? jsonResponse({ error: "discovery is rate limited" }, 429)
          : jsonResponse(syncedLyrics(uriC, [[0, "Third track line"]]));
      }
      throw new Error(`unexpected lyrics request ${url}`);
    });
    const store = newStore();
    const view = render(<App store={store} autoStart={false} />);
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() => expect(view.container.querySelector(".lyrics-unsynced")).not.toBeNull());
    expect(view.container.querySelectorAll(".lyrics-line")).toHaveLength(0);
    expect(view.container.querySelectorAll(".lyrics-unsynced p")[0]?.textContent).toBe("Synthetic plain line one");
    expect(view.container.querySelectorAll(".lyrics-unsynced .lyrics-blank")).toHaveLength(1);
    expect(view.container.querySelectorAll(".lyrics-unsynced p")[2]?.textContent).toBe("Synthetic plain line two");
    expect(lyricsCalls(fetchMock)).toHaveLength(1);
    fireEvent.click(view.container.querySelector("#lyrics-back")!);

    // A different track while the overlay is closed resets the lyrics cache.
    act(() => {
      store.applyState(trackState(uriB, "No Lyrics Track", 0, "2026-01-01T00:00:03Z"));
    });
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() =>
      expect(view.container.querySelector("#lyrics-status")?.textContent).toContain("No lyrics available"),
    );
    expect(view.container.querySelector("#lyrics-retry")).toBeNull();
    expect(lyricsCalls(fetchMock)).toHaveLength(2);
    fireEvent.click(view.container.querySelector("#lyrics-back")!);

    // A new track reset loads once; fail once with 429, then Retry succeeds.
    act(() => {
      store.applyState(trackState(uriC, "Third Track", 0, "2026-01-01T00:00:04Z"));
    });
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() => expect(view.container.querySelector("#lyrics-retry")).not.toBeNull());
    expect(view.container.querySelector("#lyrics-status")?.textContent).toContain("temporarily unavailable");
    expect(view.container.querySelector("#lyrics-track-title")?.textContent).toBe("Third Track");
    expect(lyricsCalls(fetchMock)).toHaveLength(3);

    mode = "ok";
    fireEvent.click(view.container.querySelector("#lyrics-retry")!);
    await waitFor(() => expect(view.container.querySelector(".lyrics-line")?.textContent).toBe("Third track line"));
    expect(lyricsCalls(fetchMock)).toHaveLength(4);
    expect(String(lyricsCalls(fetchMock)[3][0])).toBe("/api/lyrics?uri=spotify%3Atrack%3Arate");
  });

  test("track switch notifies new state and loading lyrics together instead of stale lyrics", async () => {
    const uriA = "spotify:track:abc123";
    const uriB = "spotify:track:second";
    const pendingB: { resolve: ((response: Response) => void) | null } = { resolve: null };
    lyricsFetch((url) => {
      const requested = decodeURIComponent(url.split("uri=")[1] || "");
      if (requested === uriA) {
        return jsonResponse(syncedLyrics(uriA, [[0, "First track line"]]));
      }
      if (requested === uriB) {
        return new Promise<Response>((resolve) => {
          pendingB.resolve = resolve;
        });
      }
      throw new Error(`unexpected lyrics request ${url}`);
    });
    const store = newStore();
    const view = render(<App store={store} autoStart={false} />);
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() => expect(view.container.querySelector(".lyrics-line")?.textContent).toBe("First track line"));

    const snapshots: Array<{ title: string; uri: string; status: string }> = [];
    const unsubscribe = store.subscribe(() => {
      snapshots.push({
        title: store.displayedTrack?.title || "",
        uri: store.lyrics.uri,
        status: store.lyrics.status,
      });
    });
    try {
      act(() => {
        store.applyState(trackState(uriB, "Second Track", 0, "2026-01-01T00:00:06Z"));
      });
    } finally {
      unsubscribe();
    }
    const secondTrackSnapshots = snapshots.filter((entry) => entry.title === "Second Track");
    expect(secondTrackSnapshots.length).toBeGreaterThan(0);
    for (const snapshot of secondTrackSnapshots) {
      expect(snapshot.uri).toBe(uriB);
      expect(snapshot.status).toBe("loading");
    }
    expect(view.container.querySelector("#lyrics-status p")?.textContent).toBe("Looking for lyrics…");

    pendingB.resolve?.(
      jsonResponse(
        syncedLyrics(uriB, [[0, "Second track line"]]),
      ),
    );
    await waitFor(() => expect(view.container.querySelector(".lyrics-line")?.textContent).toBe("Second track line"));
  });

  test("track switch discards stale responses and updates the open overlay", async () => {
    const uriA = "spotify:track:abc123";
    const uriB = "spotify:track:second";
    const pending = new Map<string, (response: Response) => void>();
    const fetchMock = lyricsFetch((url) => {
      if (!url.startsWith("/api/lyrics")) throw new Error(`unexpected fetch ${url}`);
      return new Promise<Response>((resolve) => {
        pending.set(url, resolve);
      });
    });
    const store = newStore();
    const view = render(<App store={store} autoStart={false} />);
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() => expect(lyricsCalls(fetchMock)).toHaveLength(1));
    expect(view.container.querySelector("#lyrics-status p")?.textContent).toBe("Looking for lyrics…");

    act(() => {
      store.applyState(trackState(uriB, "Second Track", 1000, "2026-01-01T00:00:04Z"));
    });
    await waitFor(() => expect(lyricsCalls(fetchMock)).toHaveLength(2));
    expect(String(lyricsCalls(fetchMock)[1][0])).toBe("/api/lyrics?uri=spotify%3Atrack%3Asecond");
    expect(view.container.querySelector("#lyrics-track-title")?.textContent).toBe("Second Track");

    // The old track's response arrives late and must be ignored.
    await act(async () => {
      pending.get(`/api/lyrics?uri=${encodeURIComponent(uriA)}`)?.(
        jsonResponse(syncedLyrics(uriA, [[0, "Stale first track line"]])),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.container.textContent).not.toContain("Stale first track line");
    expect(view.container.querySelector("#lyrics-status p")?.textContent).toBe("Looking for lyrics…");

    await act(async () => {
      pending.get(`/api/lyrics?uri=${encodeURIComponent(uriB)}`)?.(
        jsonResponse(syncedLyrics(uriB, [[0, "Fresh second track line"]])),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(view.container.querySelector(".lyrics-line")?.textContent).toBe("Fresh second track line"));
    expect(view.container.textContent).not.toContain("Stale first track line");
  });

  test("missing track URI and malformed responses fail honestly without third-party fallback", async () => {
    const fetchMock = lyricsFetch(() =>
      jsonResponse({ available: true, uri: "spotify:track:abc123", synced: true, lines: [] }),
    );
    const store = newStore({
      track: {
        title: "Ad or local item",
        artist: "Unknown",
        durationMs: 30_000,
        trackId: "/com/spotify/track/not-a-valid-id",
      },
    });
    const view = render(<App store={store} autoStart={false} />);
    fireEvent.click(view.container.querySelector("#lyrics")!);
    await waitFor(() =>
      expect(view.container.querySelector("#lyrics-status")?.textContent).toContain("no Spotify track ID"),
    );
    expect(lyricsCalls(fetchMock)).toHaveLength(0);
    expect(view.container.querySelector("#lyrics-retry")).toBeNull();

    act(() => {
      store.applyState(
        trackState("spotify:track:abc123", "Broken response track", 0, "2026-01-01T00:00:05Z"),
      );
    });
    await waitFor(() => expect(lyricsCalls(fetchMock)).toHaveLength(1));
    await waitFor(() => expect(view.container.querySelector("#lyrics-status")?.textContent).toContain("couldn't be loaded"));
    expect(view.container.querySelector("#lyrics-retry")).not.toBeNull();
    expect(view.container.textContent?.toLowerCase()).not.toContain("genius");
    expect(view.container.textContent?.toLowerCase()).not.toContain("lrclib");
  });

  test("401 closes and resets the open overlay while redirecting to login", async () => {
    const replace = vi.fn();
    const locationDescriptor = Object.getOwnPropertyDescriptor(window, "location");
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, replace, assign: vi.fn(), origin: "http://localhost" },
    });
    try {
      const fetchMock = lyricsFetch(() => jsonResponse({ error: "authentication required" }, 401));
      const store = newStore();
      const view = render(<App store={store} autoStart={false} />);
      fireEvent.click(view.container.querySelector("#lyrics")!);
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
      await waitFor(() => expect(view.container.querySelector("#lyrics-overlay")).toBeNull());
      expect(lyricsCalls(fetchMock)).toHaveLength(1);
      expect(store.lyricsOpen).toBe(false);
      expect(store.lyrics.status).toBe("idle");
      expect(store.lyrics.lines).toEqual([]);
    } finally {
      if (locationDescriptor) Object.defineProperty(window, "location", locationDescriptor);
    }
  });
});

import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "./App";
import {
  albumReleaseMeta,
  detailHashFor,
  detailUnavailableCanRetry,
  formatMonthlyListeners,
  parseDetailHash,
  unavailableDetailMessage,
} from "./services/details";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";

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
      artworkUrl: "",
      durationMs: 200_000,
      trackId: "mock:track:1",
    },
    positionMs: 0,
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
  history.replaceState(null, "", "/");
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function baseStore(activeView: "home" | "search" = "home"): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "search";
  store.applyState(fixture());
  store.activeView = activeView;
  return store;
}

function albumPayload(overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    uri: "spotify:album:album1",
    name: "Fixture Album",
    image: "https://i.scdn.co/image/albumArt",
    artists: [{ uri: "spotify:artist:artist1", name: "Fixture Artist" }],
    releaseDate: "2024-05-10",
    year: 2024,
    albumType: "ALBUM",
    copyrights: ["\u2117 2024 Fixture Records"],
    tracks: [
      {
        uri: "spotify:track:t1",
        name: "Track One",
        artists: ["Fixture Artist"],
        album: "Fixture Album",
        durationMs: 180_000,
        image: "https://i.scdn.co/image/albumArt",
      },
      {
        uri: "spotify:track:t2",
        name: "Track Two",
        artists: ["Fixture Artist"],
        album: "Fixture Album",
        durationMs: 200_000,
        image: "https://i.scdn.co/image/albumArt",
        playable: false,
      },
    ],
    offset: 0,
    limit: 50,
    total: 2,
    hasMore: false,
    ...overrides,
  };
}

function artistPayload(overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    uri: "spotify:artist:artist1",
    name: "Fixture Artist",
    image: "https://i.scdn.co/image/artistArt",
    monthlyListeners: 1234567,
    topTracks: [
      {
        uri: "spotify:track:top1",
        name: "Popular One",
        artists: ["Fixture Artist"],
        album: "Fixture Album",
        durationMs: 210_000,
        image: "https://i.scdn.co/image/albumArt",
      },
    ],
    albums: [
      {
        uri: "spotify:album:album1",
        name: "Fixture Album",
        artists: ["Fixture Artist"],
        image: "https://i.scdn.co/image/albumArt",
        year: 2024,
        albumType: "ALBUM",
      },
    ],
    relatedArtists: [
      {
        uri: "spotify:artist:related1",
        name: "Related Fixture",
        image: "https://i.scdn.co/image/relatedArt",
      },
    ],
    ...overrides,
  };
}

describe("artist and album exploration pages", () => {
  test("recommendation album card opens an album page with metadata, playable tracks and direct play", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.startsWith("/api/album?")) return response(albumPayload());
      if (url.startsWith("/api/artist?")) return response(artistPayload());
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("home");
    store.homeCache = { available: true, playlists: [], recent: [], liked: [] };
    store.recommendations = [
      {
        title: "Recommended Albums",
        items: [
          {
            kind: "album",
            uri: "spotify:album:album1",
            name: "Fixture Album",
            artists: ["Fixture Artist"],
            image: "https://i.scdn.co/image/albumArt",
          },
        ],
      },
    ];
    store.notify();
    const playSpy = vi.spyOn(store, "playURI").mockResolvedValue();
    const scrollSpy = vi.spyOn(window, "scrollTo");
    Object.defineProperty(window, "scrollY", { value: 260, configurable: true });
    render(<App store={store} autoStart={false} />);

    const card = document.querySelector<HTMLElement>("#home-recommendations .media-card")!;
    const openButton = card.querySelector<HTMLButtonElement>("button.card-open")!;
    const directPlay = card.querySelector<HTMLButtonElement>('button[aria-label="Play Fixture Album"]')!;
    expect(openButton.parentElement).toBe(card);
    expect(directPlay.parentElement).toBe(card);
    expect(openButton.getAttribute("role")).toBeNull();
    expect(directPlay.getAttribute("role")).toBeNull();
    openButton.focus();
    fireEvent.click(directPlay);
    expect(playSpy).toHaveBeenCalledWith("spotify:album:album1");
    expect(store.activeDetail).toBeNull();

    playSpy.mockClear();
    fireEvent.click(openButton);
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(requests.some((url) => url === "/api/album?uri=spotify%3Aalbum%3Aalbum1&offset=0&limit=50")).toBe(true);
    expect(playSpy).not.toHaveBeenCalled();
    expect(location.hash).toBe("#album/album1");
    expect(history.state.raDetail).toBeTruthy();
    expect(document.title).toBe("Fixture Album \u00b7 Remote Audio");

    const overlay = document.querySelector("#detail-overlay")!;
    expect(overlay).not.toBeNull();
    expect(overlay.querySelector("#detail-title")?.textContent).toBe("Fixture Album");
    expect(overlay.querySelector("#album-meta")?.textContent).toContain("Album");
    expect(overlay.querySelector("#album-meta")?.textContent).toContain("2024-05-10");
    expect(overlay.querySelector("#album-meta")?.textContent).toContain("2 tracks");
    expect(overlay.querySelector("#album-copyright")?.textContent).toContain("Fixture Records");
    expect(albumArtists(overlay).textContent).toContain("Fixture Artist");

    const rows = overlay.querySelectorAll("#album-tracks .track-row");
    expect(rows).toHaveLength(2);
    expect(Array.from(overlay.querySelectorAll("#album-tracks .row-title")).map((n) => n.textContent)).toEqual([
      "Track One",
      "Track Two",
    ]);
    expect(overlay.querySelectorAll("#album-tracks .row-index")[0]?.textContent).toBe("01");
    const secondRow = rows[1]!;
    expect(secondRow.textContent).toContain("Unavailable");
    expect(secondRow.querySelector<HTMLButtonElement>(".row-play")?.disabled).toBe(true);
    fireEvent.click(secondRow);
    expect(playSpy).not.toHaveBeenCalled();

    fireEvent.click(rows[0]!.querySelector<HTMLButtonElement>(".row-play")!);
    expect(playSpy).toHaveBeenCalledWith("spotify:track:t1");

    const albumPlay = overlay.querySelector<HTMLButtonElement>("#album-play")!;
    fireEvent.click(albumPlay);
    expect(playSpy).toHaveBeenCalledWith("spotify:album:album1");

    // Artist links on the album page navigate to the artist page.
    playSpy.mockClear();
    fireEvent.click(albumArtists(overlay).querySelector("button")!);
    await waitFor(() => expect(store.activeDetail?.kind).toBe("artist"));
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(store.detailStack.map((page) => page.kind)).toEqual(["album", "artist"]);
    expect(playSpy).not.toHaveBeenCalled();
    expect(document.querySelector("#detail-title")?.textContent).toBe("Fixture Artist");

    // Back returns to the album page without losing its loaded content.
    fireEvent.click(document.querySelector<HTMLButtonElement>("#detail-back")!);
    expect(store.activeDetail?.kind).toBe("album");
    expect(store.activeDetail?.status).toBe("ready");
    expect(document.querySelector("#detail-title")?.textContent).toBe("Fixture Album");
    await waitFor(() => expect(location.hash).toBe("#album/album1"));

    // Back from the album page restores the Home scroll position and focus.
    fireEvent.click(document.querySelector<HTMLButtonElement>("#detail-back")!);
    await waitFor(() => expect(store.activeDetail).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(openButton));
    expect(scrollSpy).toHaveBeenCalledWith({ top: 260 });
    expect(document.title).toBe("Home \u00b7 Remote Audio");
  });

  test("search artist card opens an artist page and its album card opens a nested album; back restores detail scroll", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.startsWith("/api/artist?")) return response(artistPayload());
      if (url.startsWith("/api/album?")) return response(albumPayload({ total: 1, tracks: [albumPayload().tracks[0]] }));
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("search");
    store.searchQuery = "fixture";
    store.searchResults = {
      query: "fixture",
      artists: [{ uri: "spotify:artist:artist1", name: "Fixture Artist", image: "https://i.scdn.co/image/artistArt" }],
    };
    store.notify();
    const playSpy = vi.spyOn(store, "playURI").mockResolvedValue();
    render(<App store={store} autoStart={false} />);

    const artistCard = Array.from(document.querySelectorAll("#search-results .media-card")).find((node) =>
      node.textContent?.includes("Fixture Artist"),
    ) as HTMLElement;
    expect(artistCard).toBeTruthy();
    const artistOpen = artistCard.querySelector<HTMLButtonElement>("button.card-open")!;
    const directPlay = artistCard.querySelector<HTMLButtonElement>('button[aria-label="Play Fixture Artist"]')!;
    expect(artistOpen.parentElement).toBe(artistCard);
    expect(directPlay.parentElement).toBe(artistCard);
    fireEvent.click(directPlay);
    expect(playSpy).toHaveBeenCalledWith("spotify:artist:artist1");
    expect(store.activeDetail).toBeNull();

    playSpy.mockClear();
    fireEvent.click(artistOpen);
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(playSpy).not.toHaveBeenCalled();
    expect(document.querySelector("#detail-title")?.textContent).toBe("Fixture Artist");
    expect(document.querySelector("#artist-listeners")?.textContent).toBe("1,234,567 monthly listeners");
    expect(document.querySelector("#artist-tracks .row-title")?.textContent).toBe("Popular One");
    expect(document.querySelector("#artist-albums .media-card")?.textContent).toContain("Fixture Album");
    expect(document.querySelector("#artist-related .media-card")?.textContent).toContain("Related Fixture");

    fireEvent.click(document.querySelector<HTMLButtonElement>("#artist-play")!);
    expect(playSpy).toHaveBeenCalledWith("spotify:artist:artist1");

    const scroll = document.querySelector<HTMLElement>("#detail-scroll")!;
    scroll.scrollTop = 140;
    fireEvent.scroll(scroll);
    expect(store.activeDetail?.scrollTop).toBe(140);

    const albumCard = document.querySelector<HTMLElement>("#artist-albums .media-card")!;
    fireEvent.click(albumCard.querySelector<HTMLButtonElement>("button.card-open")!);
    await waitFor(() => expect(store.activeDetail?.kind).toBe("album"));
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(store.detailStack.map((page) => page.kind)).toEqual(["artist", "album"]);
    expect(requests.filter((url) => url.startsWith("/api/artist?"))).toHaveLength(1);

    fireEvent.click(document.querySelector<HTMLButtonElement>("#detail-back")!);
    await waitFor(() => expect(store.activeDetail?.kind).toBe("artist"));
    await waitFor(() => expect(document.querySelector<HTMLElement>("#detail-scroll")?.scrollTop).toBe(140));
    expect(document.querySelector("#detail-title")?.textContent).toBe("Fixture Artist");
    expect(requests.filter((url) => url.startsWith("/api/artist?"))).toHaveLength(1);
  });

  test("album paging appends ordered tracks and keeps existing tracks when a page fails", async () => {
    const calls: string[] = [];
    let pageTwoAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("offset=0")) {
        return response(
          albumPayload({
            tracks: [albumPayload().tracks[0]],
            total: 2,
            hasMore: true,
          }),
        );
      }
      if (url.includes("offset=50")) {
        pageTwoAttempts += 1;
        if (pageTwoAttempts === 1) return response({ error: "discovery is unavailable" }, 503);
        return response(
          albumPayload({
            tracks: [
              {
                uri: "spotify:track:t2",
                name: "Track Two",
                artists: ["Fixture Artist"],
                album: "Fixture Album",
                durationMs: 200_000,
                image: "https://i.scdn.co/image/albumArt",
              },
            ],
            offset: 50,
            limit: 50,
            total: 2,
            hasMore: false,
          }),
        );
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("home");
    render(<App store={store} autoStart={false} />);

    store.openAlbum({ uri: "spotify:album:album1", name: "Fixture Album" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(document.querySelectorAll("#album-tracks .track-row")).toHaveLength(1);
    const more = document.querySelector<HTMLButtonElement>("#album-more")!;
    expect(more).not.toBeNull();

    fireEvent.click(more);
    await waitFor(() => expect(pageTwoAttempts).toBe(1));
    await waitFor(() => expect(document.querySelector("#detail-status")?.textContent).toContain("unavailable"));
    expect(document.querySelectorAll("#album-tracks .track-row")).toHaveLength(1);
    expect(document.querySelector("#detail-status button")?.textContent).toBe("Retry");

    fireEvent.click(document.querySelector("#detail-status button")!);
    await waitFor(() => expect(pageTwoAttempts).toBe(2));
    await waitFor(() => expect(document.querySelectorAll("#album-tracks .track-row")).toHaveLength(2));
    expect(Array.from(document.querySelectorAll("#album-tracks .row-title")).map((n) => n.textContent)).toEqual([
      "Track One",
      "Track Two",
    ]);
    expect(calls.filter((url) => url.includes("offset=50"))).toHaveLength(2);
    expect(document.querySelector("#album-more")).toBeNull();
    expect(document.querySelector("#detail-status")).toBeNull();
  });

  test("loading, unavailable and failed detail states are honest and retryable when appropriate", async () => {
    const pending: Array<(value: Response) => void> = [];
    let notFound = true;
    let failOnce = true;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/artist?uri=spotify%3Aartist%3Amissing")) {
        return Promise.resolve(
          response({
            available: false,
            reason: "not_found",
            error: "This artist is not available on Spotify.",
          }),
        );
      }
      if (url.startsWith("/api/album?")) {
        if (notFound) {
          return Promise.resolve(
            response({
              available: false,
              reason: "not_found",
              error: "This album is not available on Spotify.",
            }),
          );
        }
        if (failOnce) {
          failOnce = false;
          return Promise.resolve(response({ error: "discovery operation failed" }, 502));
        }
        if (pending.length === 0) {
          return new Promise<Response>((resolve) => pending.push(resolve));
        }
        return Promise.resolve(response(albumPayload()));
      }
      return Promise.resolve(response({ available: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("home");
    render(<App store={store} autoStart={false} />);

    store.openArtist({ uri: "spotify:artist:missing", name: "Missing Artist" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("unavailable"));
    expect(document.querySelector("#detail-status")?.textContent).toContain("not available on Spotify");
    expect(document.querySelector("#detail-status button")).toBeNull();

    store.backDetail();
    notFound = false;
    store.openAlbum({ uri: "spotify:album:album1", name: "Fixture Album" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("failed"));
    expect(document.querySelector("#detail-status")?.textContent).toContain("failed");
    expect(document.querySelector("#detail-status button")?.textContent).toBe("Retry");

    fireEvent.click(document.querySelector("#detail-status button")!);
    expect(store.activeDetail?.status).toBe("loading");
    expect(document.querySelector("#detail-loading")?.textContent).toContain("Loading album");
    await waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!(response(albumPayload()));
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(document.querySelector("#detail-title")?.textContent).toBe("Fixture Album");
  });

  test("browser back closes the detail page, restores scroll and does not lose the origin view", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/album?")) return response(albumPayload());
        return response({ available: true });
      }),
    );
    const store = baseStore("search");
    const scrollSpy = vi.spyOn(window, "scrollTo");
    render(<App store={store} autoStart={false} />);
    history.replaceState(null, "", "#search");
    const onHashChange = (store as unknown as { onHashChange: () => void }).onHashChange;
    window.addEventListener("hashchange", onHashChange);
    try {
      Object.defineProperty(window, "scrollY", { value: 320, configurable: true });
      store.openAlbum({ uri: "spotify:album:album1", name: "Fixture Album" });
      await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
      expect(location.hash).toBe("#album/album1");

      history.back();
      await waitFor(() => expect(store.activeDetail).toBeNull());
      await waitFor(() => expect(location.hash).toBe("#search"));
      expect(store.activeView).toBe("search");
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ top: 320 }));
    } finally {
      window.removeEventListener("hashchange", onHashChange);
    }
  });

  test("degraded popular tracks are indicated honestly and retry reloads the artist", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/artist?")) {
        attempts += 1;
        return response(
          artistPayload({
            topTracks: [],
            topTracksDegraded: true,
          }),
        );
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("home");
    render(<App store={store} autoStart={false} />);
    store.openArtist({ uri: "spotify:artist:artist1", name: "Fixture Artist" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    const degraded = document.querySelector("#artist-tracks-degraded");
    expect(degraded).not.toBeNull();
    expect(degraded?.textContent).toContain("Popular tracks could not be loaded");
    expect(document.querySelector("#artist-tracks-empty")).toBeNull();
    expect(document.querySelector("#artist-albums .media-card")).not.toBeNull();
    fireEvent.click(degraded!.querySelector("button")!);
    await waitFor(() => expect(attempts).toBe(2));
    await waitFor(() => expect(document.querySelector("#detail-loading")).toBeNull());
    expect(document.querySelector("#artist-tracks-degraded")).not.toBeNull();
  });

  test("non-retryable album load-more responses do not offer Retry or Load more", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("offset=0")) {
        return response(
          albumPayload({
            tracks: [albumPayload().tracks[0]],
            total: 2,
            hasMore: true,
          }),
        );
      }
      return response({
        available: false,
        reason: "not_found",
        error: "This album is not available on Spotify.",
        tracks: [],
        offset: 50,
        limit: 50,
        total: 0,
        hasMore: false,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("home");
    render(<App store={store} autoStart={false} />);
    store.openAlbum({ uri: "spotify:album:album1", name: "Fixture Album" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    fireEvent.click(document.querySelector<HTMLButtonElement>("#album-more")!);
    await waitFor(() => expect(document.querySelector("#detail-status")?.textContent).toContain("not available"));
    expect(document.querySelector("#detail-status button")).toBeNull();
    expect(document.querySelector("#album-more")).toBeNull();
    const detailCallsBefore = calls.length;
    store.retryDetail();
    await Promise.resolve();
    expect(calls.length).toBe(detailCallsBefore);
    expect(document.querySelectorAll("#album-tracks .track-row")).toHaveLength(1);
  });

  test("detail modal makes background, queue and banner controls inert and closes on Escape", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/album?")) return response(albumPayload());
      if (url === "/api/queue") {
        return response({ available: true, current: null, nextUp: [], queue: [] });
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = baseStore("home");
    store.banner = { text: "Fixture banner", kind: "info" };
    store.listenerNotice = { text: "Listener notice", actionLabel: "Act", action: () => {}, tone: "info" };
    store.transportNotice = { text: "Transport notice", actionLabel: "Act", action: () => {}, tone: "info" };
    store.showView("queue");
    render(<App store={store} autoStart={false} />);

    store.openAlbum({ uri: "spotify:album:album1", name: "Fixture Album" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(store.activeView).toBe("home");
    expect(document.querySelector("#view-queue")).toBeNull();

    for (const selector of [
      ".topbar",
      "#views",
      ".tabbar",
      "#mini-player",
      "#banner",
      "#listener-notice",
      "#transport-notice",
    ]) {
      const node = document.querySelector(selector);
      if (selector === "#mini-player" && !node) continue;
      expect(node?.hasAttribute("inert")).toBe(true);
    }
    await waitFor(() => expect(document.activeElement?.id).toBe("detail-back"));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(store.activeDetail).toBeNull());
    for (const selector of [".topbar", "#views", ".tabbar", "#banner", "#listener-notice", "#transport-notice"]) {
      expect(document.querySelector(selector)?.hasAttribute("inert")).toBe(false);
    }
  });

  test("session reset clears stale detail hash, title and return origin", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/album?")) return response(albumPayload());
        return response({ available: true });
      }),
    );
    const store = baseStore("search");
    render(<App store={store} autoStart={false} />);
    store.openAlbum({ uri: "spotify:album:album1", name: "Fixture Album" });
    await waitFor(() => expect(store.activeDetail?.status).toBe("ready"));
    expect(location.hash).toBe("#album/album1");
    expect(document.title).toBe("Fixture Album \u00b7 Remote Audio");

    (store as unknown as { stopForExit: () => void }).stopForExit();
    expect(store.detailStack).toEqual([]);
    expect(location.hash).not.toContain("#album/");
    expect(document.title).not.toContain("Fixture Album");
    expect((store as unknown as { detailOriginView: string }).detailOriginView).toBe("home");
  });
});

function albumArtists(overlay: Element): Element {
  return overlay.querySelector("#album-artists")!;
}

describe("detail helpers", () => {
  test("builds and parses detail hashes safely", () => {
    expect(detailHashFor("artist", "spotify:artist:abc123")).toBe("#artist/abc123");
    expect(detailHashFor("album", "spotify:album:def456")).toBe("#album/def456");
    expect(parseDetailHash("#artist/abc123")).toEqual({ kind: "artist", uri: "spotify:artist:abc123" });
    expect(parseDetailHash("#album/def456")).toEqual({ kind: "album", uri: "spotify:album:def456" });
    expect(parseDetailHash("#playlist/abc123")).toBeNull();
    expect(parseDetailHash("#artist/../evil")).toBeNull();
    expect(parseDetailHash("")).toBeNull();
  });

  test("formats release info and unavailable states honestly", () => {
    expect(formatMonthlyListeners(1)).toBe("1 monthly listener");
    expect(formatMonthlyListeners(1234567)).toBe("1,234,567 monthly listeners");
    expect(formatMonthlyListeners(0)).toBe("");
    expect(
      albumReleaseMeta(
        { albumType: "EP", releaseDate: "2024-05-10", year: 2024 },
        3,
      ),
    ).toBe("EP \u00b7 2024-05-10 \u00b7 3 tracks");
    expect(albumReleaseMeta({ albumType: "ALBUM", year: 2020 }, 1)).toBe("Album \u00b7 2020 \u00b7 1 track");
    expect(unavailableDetailMessage("artist", "not_found")).toBe("This artist is not available on Spotify.");
    expect(unavailableDetailMessage("album", "unsupported")).toContain("unavailable");
    expect(detailUnavailableCanRetry("unavailable")).toBe(true);
    expect(detailUnavailableCanRetry("not_found")).toBe(false);
    expect(detailUnavailableCanRetry("unsupported")).toBe(false);
  });
});

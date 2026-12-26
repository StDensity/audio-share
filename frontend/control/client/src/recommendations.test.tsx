import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "./App";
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

describe("Spotify Home recommendation shelves", () => {
  test("loads shelves after /api/home without blocking or delaying Home", async () => {
    const requests: string[] = [];
    const homeResolvers: Array<(value: Response) => void> = [];
    const shelfResolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/home") {
        return new Promise<Response>((resolve) => homeResolvers.push(resolve));
      }
      if (url === "/api/recommendations") {
        return new Promise<Response>((resolve) => shelfResolvers.push(resolve));
      }
      return Promise.resolve(response({ available: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    store.activeView = "home";
    store.notify();

    const load = store.loadHome(true);
    await waitFor(() => expect(requests).toEqual(["/api/home"]));
    homeResolvers[0](response({
      available: true,
      playlists: [],
      recent: [],
      liked: [],
    }));
    await load;
    expect(store.homeCache?.available).toBe(true);
    expect(store.homeStatus).toBeNull();
    await waitFor(() => expect(requests).toContain("/api/recommendations"));
    expect(store.recommendations).toEqual([]);

    shelfResolvers[0](response({
      available: true,
      sections: [
        {
          title: "Made for You",
          items: [
            {
              kind: "playlist",
              uri: "spotify:playlist:fixturemix",
              name: "Fixture Daily Mix",
              owner: "Listener",
              tracks: 30,
            },
          ],
        },
      ],
    }));
    await waitFor(() => expect(store.recommendations).toHaveLength(1));
    expect(store.recommendations[0].title).toBe("Made for You");
    expect(store.homeStatus).toBeNull();
  });

  test("shelf failures degrade silently and keep Home usable", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/home") {
        return response({ available: true, playlists: [], recent: [], liked: [] });
      }
      if (url === "/api/recommendations") {
        return response({ error: "recommendations are unavailable" }, 503);
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    store.activeView = "home";
    store.notify();

    await store.loadHome(true);
    await waitFor(() => expect(requests).toContain("/api/recommendations"));
    await waitFor(() => expect(store.recommendationsBusy).toBe(false));
    expect(store.homeCache?.available).toBe(true);
    expect(store.homeStatus).toBeNull();
    expect(store.recommendations).toEqual([]);
  });

  test("unavailable or failed shelves retry on later Home visits without hot loops", async () => {
    const requests: string[] = [];
    const responses = [
      response({ available: false, error: "shelves temporarily unavailable" }),
      response({ error: "recommendations are unavailable" }, 503),
      response({
        available: true,
        sections: [
          {
            title: "Made for You",
            items: [
              {
                kind: "playlist",
                uri: "spotify:playlist:fixturemix",
                name: "Fixture Daily Mix",
                owner: "Listener",
                tracks: 30,
              },
            ],
          },
        ],
      }),
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/home") {
        return response({ available: true, playlists: [], recent: [], liked: [] });
      }
      if (url === "/api/recommendations") {
        return responses.shift() ?? response({ error: "unexpected extra request" }, 500);
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    store.activeView = "home";
    store.notify();

    await store.loadHome(true);
    await waitFor(() =>
      expect(requests.filter((url) => url === "/api/recommendations")).toHaveLength(1),
    );
    await waitFor(() => expect(store.recommendationsBusy).toBe(false));
    expect(store.recommendations).toEqual([]);

    // State updates on Home must not hot-loop the failed shelf request.
    store.applyState(fixture());
    await Promise.resolve();
    expect(requests.filter((url) => url === "/api/recommendations")).toHaveLength(1);
    expect(requests.filter((url) => url === "/api/home")).toHaveLength(1);

    // A later Home visit retries after an explicit unavailable response.
    store.showView("search");
    store.showView("home");
    await waitFor(() =>
      expect(requests.filter((url) => url === "/api/recommendations")).toHaveLength(2),
    );
    await waitFor(() => expect(store.recommendationsBusy).toBe(false));
    expect(store.recommendations).toEqual([]);
    expect(requests.filter((url) => url === "/api/home")).toHaveLength(1);

    store.applyState(fixture());
    await Promise.resolve();
    expect(requests.filter((url) => url === "/api/recommendations")).toHaveLength(2);

    // A later visit retries after a thrown error and then latches success.
    store.showView("search");
    store.showView("home");
    await waitFor(() => expect(store.recommendations).toHaveLength(1));
    expect(store.recommendations[0].title).toBe("Made for You");
    expect(requests.filter((url) => url === "/api/recommendations")).toHaveLength(3);

    store.showView("search");
    store.showView("home");
    await Promise.resolve();
    expect(requests.filter((url) => url === "/api/recommendations")).toHaveLength(3);
  });

  test("renders supplied shelves and makes cards playable", () => {
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    store.activeView = "home";
    store.homeCache = { available: true, playlists: [], recent: [], liked: [] };
    store.recommendations = [
      {
        title: "Made for You",
        items: [
          {
            kind: "playlist",
            uri: "spotify:playlist:fixturemix",
            name: "Fixture Daily Mix",
            owner: "Listener",
            tracks: 30,
            image: "",
          },
        ],
      },
      {
        title: "Recommended Albums",
        items: [
          {
            kind: "album",
            uri: "spotify:album:fixturealbum",
            name: "Fixture Album",
            artists: ["Fixture Artist"],
            image: "",
          },
        ],
      },
      {
        title: "Unsupported shelf",
        items: [{ kind: "show", uri: "spotify:show:fixtureshow", name: "Fixture Show" }],
      },
    ];
    store.notify();
    render(<App store={store} autoStart={false} />);

    const shelves = document.querySelectorAll("#home-recommendations .home-shelf");
    expect(shelves).toHaveLength(2);
    expect(document.querySelector("#home-recommendations")?.textContent).toContain("Made for You");
    expect(document.querySelector("#home-recommendations")?.textContent).toContain("Fixture Daily Mix");
    expect(document.querySelector("#home-recommendations")?.textContent).toContain("Recommended Albums");
    expect(document.querySelector("#home-recommendations")?.textContent).not.toContain("Unsupported shelf");

    const playSpy = vi.spyOn(store, "playURI").mockResolvedValue();
    const playButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Fixture Daily Mix"]',
    )!;
    fireEvent.click(playButton);
    expect(playSpy).toHaveBeenCalledWith("spotify:playlist:fixturemix");

    playSpy.mockClear();
    const openAlbumSpy = vi.spyOn(store, "openAlbum").mockImplementation(() => {});
    const albumCard = Array.from(document.querySelectorAll(".home-shelf .media-card")).find((node) =>
      node.textContent?.includes("Fixture Album"),
    )!;
    const albumPlay = albumCard.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Fixture Album"]',
    )!;
    const albumOpen = albumCard.querySelector<HTMLButtonElement>("button.card-open")!;
    expect(albumPlay.parentElement).toBe(albumCard);
    expect(albumOpen.parentElement).toBe(albumCard);
    expect(albumOpen.contains(albumPlay)).toBe(false);
    expect(albumPlay.contains(albumOpen)).toBe(false);
    fireEvent.click(albumPlay);
    expect(playSpy).toHaveBeenCalledWith("spotify:album:fixturealbum");
    expect(openAlbumSpy).not.toHaveBeenCalled();
    fireEvent.click(albumOpen);
    expect(openAlbumSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        uri: "spotify:album:fixturealbum",
        name: "Fixture Album",
      }),
    );
  });
});

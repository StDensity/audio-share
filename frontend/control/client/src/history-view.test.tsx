import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "./App";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    track: { title: "Track", artist: "Artist", album: "Album", trackId: "spotify:track:one", uri: "spotify:track:one" },
    positionMs: 0,
    volume: 0.5,
    repeat: "none",
    capabilities: caps,
    lifecycle: { state: "ready" },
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

function setupStore(): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "search";
  store.applyState(fixture());
  store.activeView = "library";
  store.libraryTab = "history";
  return store;
}

describe("web History view", () => {
  test("renders history independently from Home, preserves repeats and loads Show more", async () => {
    const repeat = { uri: "spotify:track:repeat", name: "Repeat Song", artists: ["Artist"], album: "Album" };
    const third = { uri: "spotify:track:three", name: "Third Song", artists: ["Artist"], album: "Album" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/history?offset=0&limit=40") {
        return response({
          available: true,
          items: [repeat, repeat, third],
          offset: 0,
          limit: 40,
          total: 21,
          hasMore: false,
        });
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = setupStore();
    store.homeCache = {
      available: true,
      recent: [{ uri: "spotify:track:home", name: "Home Recent Song" }],
      liked: [{ uri: "spotify:track:liked", name: "Liked Song" }],
      playlists: [],
    };
    store.historyCache = {
      available: true,
      items: [repeat, repeat],
      offset: 0,
      limit: 20,
      total: 21,
      hasMore: true,
    };
    store.historyStatus = null;
    store.notify();
    render(<App store={store} autoStart={false} />);

    expect(document.querySelector("#library-history")?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector("#library-list")?.textContent).not.toContain("Home Recent Song");
    expect(document.querySelector("#library-list")?.textContent).not.toContain("Liked Song");
    expect(
      Array.from(document.querySelectorAll("#library-list .row-title")).map((node) => node.textContent),
    ).toEqual(["Repeat Song", "Repeat Song"]);

    const more = document.querySelector<HTMLButtonElement>("#history-show-more")!;
    expect(more.textContent).toBe("Show more");
    fireEvent.click(more);
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll("#library-list .row-title")).map((node) => node.textContent),
      ).toEqual(["Repeat Song", "Repeat Song", "Third Song"]),
    );
    expect(document.querySelector("#history-show-more")).toBeNull();
    expect(store.historyLoadingMore).toBe(false);
  });

  test("Show more is absent when the returned history has no next page", () => {
    const store = setupStore();
    store.historyCache = {
      available: true,
      items: [{ uri: "spotify:track:only", name: "Only Song" }],
      offset: 0,
      limit: 20,
      total: 1,
      hasMore: false,
    };
    store.notify();
    render(<App store={store} autoStart={false} />);
    expect(document.querySelectorAll("#library-list .row-title")).toHaveLength(1);
    expect(document.querySelector("#history-show-more")).toBeNull();
  });

  test("an active filter with no matches still offers Show more", async () => {
    const repeat = { uri: "spotify:track:repeat", name: "Repeat Song", artists: ["Artist"], album: "Album" };
    const third = { uri: "spotify:track:three", name: "Third Song", artists: ["Artist"], album: "Album" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/history?offset=0&limit=40") {
        return response({
          available: true,
          items: [repeat, repeat, third],
          offset: 0,
          limit: 40,
          total: 3,
          hasMore: false,
        });
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = setupStore();
    store.historyCache = {
      available: true,
      items: [repeat, repeat],
      offset: 0,
      limit: 20,
      total: 3,
      hasMore: true,
    };
    store.libraryFilter = "Third";
    store.notify();
    render(<App store={store} autoStart={false} />);

    expect(document.querySelector("#library-empty")?.textContent).toBe("No matches in history.");
    expect(document.querySelector("#library-empty")?.hasAttribute("hidden")).toBe(false);
    const more = document.querySelector<HTMLButtonElement>("#history-show-more");
    expect(more).not.toBeNull();
    fireEvent.click(more!);
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll("#library-list .row-title")).map((node) => node.textContent),
      ).toEqual(["Third Song"]),
    );
    expect(store.libraryFilter).toBe("Third");
    expect(store.historyCache?.items).toHaveLength(3);
    expect(document.querySelector("#history-show-more")).toBeNull();
  });
});

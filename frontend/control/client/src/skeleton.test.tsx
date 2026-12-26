import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ControlContext } from "./ControlContext";
import { HomeView } from "./views/HomeView";
import { LibraryView } from "./views/LibraryView";
import { QueueView } from "./views/QueueView";
import { SearchView } from "./views/SearchView";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";

const URI = "spotify:track:trackone";
const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

function fixture(): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: true,
    playback: "playing",
    track: { title: "Track", artist: "Artist", album: "Album", trackId: URI, uri: URI },
    positionMs: 1_000,
    volume: 0.8,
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
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function newStore(activeView: "home" | "library" | "search" | "queue"): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "search";
  store.applyState(fixture());
  store.activeView = activeView;
  store.notify();
  return store;
}

function provider(store: ControlStore, children: React.ReactNode) {
  return <ControlContext.Provider value={store}>{children}</ControlContext.Provider>;
}

function mockFetch(pending: Array<(value: Response) => void>) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/track/liked" || url.startsWith("/api/track/liked?")) {
      return Promise.resolve(response({ uri: URI, liked: false }));
    }
    if (url === "/api/home" || url === "/api/library" || url === "/api/queue" || url.startsWith("/api/search?")) {
      return new Promise<Response>((resolve) => pending.push(resolve));
    }
    return Promise.resolve(response({ available: true }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("initial-load skeletons", () => {
  test("Home shows skeletons only while the first payload is missing, not on refresh", async () => {
    const pending: Array<(value: Response) => void> = [];
    mockFetch(pending);
    const store = newStore("home");
    render(provider(store, <HomeView />));
    expect(document.querySelector("#home-skeleton")).toBeNull();

    let load!: Promise<void>;
    act(() => {
      load = store.loadHome();
    });
    await waitFor(() => expect(document.querySelector("#home-skeleton")).not.toBeNull());
    expect(document.querySelectorAll("#home-skeleton .skeleton-row")).toHaveLength(5);
    expect(document.querySelector("#home-empty")).toBeNull();

    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending.shift()!(response({
        available: true,
        recent: [{ uri: URI, name: "Fresh Track", artists: ["Artist"] }],
        liked: [],
        playlists: [],
      }));
      await load;
    });
    await waitFor(() => expect(document.querySelector("#home-skeleton")).toBeNull());
    expect(document.querySelector("#home-recent .row-title")?.textContent).toBe("Fresh Track");

    let refresh!: Promise<void>;
    act(() => {
      refresh = store.loadHome(true);
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(document.querySelector("#home-skeleton")).toBeNull();
    expect(document.querySelector("#home-recent .row-title")?.textContent).toBe("Fresh Track");
    await act(async () => {
      pending.shift()!(response({
        available: true,
        recent: [{ uri: URI, name: "Fresh Track", artists: ["Artist"] }],
        liked: [],
        playlists: [],
      }));
      await refresh;
    });
  });

  test("Library shows card skeletons initially, then keeps content during refresh", async () => {
    const pending: Array<(value: Response) => void> = [];
    mockFetch(pending);
    const store = newStore("library");
    render(provider(store, <LibraryView />));

    let load!: Promise<void>;
    act(() => {
      load = store.loadLibrary();
    });
    await waitFor(() => expect(document.querySelector("#library-skeleton")).not.toBeNull());
    expect(document.querySelectorAll("#library-skeleton .skeleton-card")).toHaveLength(6);
    expect(document.querySelector("#library-list")).toBeNull();

    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending.shift()!(response({
        available: true,
        liked: [],
        playlists: [{ uri: "spotify:playlist:1", name: "Fixture Playlist", owner: "You", tracks: 4 }],
      }));
      await load;
    });
    await waitFor(() => expect(document.querySelector("#library-skeleton")).toBeNull());
    expect(document.querySelectorAll("#library-list .media-card")).toHaveLength(1);

    let refresh!: Promise<void>;
    act(() => {
      refresh = store.loadLibrary(true);
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(document.querySelector("#library-skeleton")).toBeNull();
    expect(document.querySelectorAll("#library-list .media-card")).toHaveLength(1);
    await act(async () => {
      pending.shift()!(response({
        available: true,
        liked: [],
        playlists: [{ uri: "spotify:playlist:1", name: "Fixture Playlist", owner: "You", tracks: 4 }],
      }));
      await refresh;
    });
  });

  test("Search shows a skeleton only before the first results and keeps prior results on a new query", async () => {
    const pending: Array<(value: Response) => void> = [];
    mockFetch(pending);
    const store = newStore("search");
    render(provider(store, <SearchView />));

    store.searchQuery = "alpha";
    act(() => {
      store.submitSearch();
    });
    await waitFor(() => expect(document.querySelector("#search-skeleton")).not.toBeNull());
    // Skeleton visibility follows the in-flight flag, not the status copy.
    store.searchStatus = { text: "Searching something else", tone: "" };
    store.notify();
    expect(document.querySelector("#search-skeleton")).not.toBeNull();
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending.shift()!(response({
        query: "alpha",
        tracks: [{ uri: URI, name: "Alpha Song", artists: ["Artist"] }],
        artists: [],
        albums: [],
        playlists: [],
      }));
      await Promise.resolve();
    });
    await waitFor(() => expect(document.querySelector("#search-skeleton")).toBeNull());
    expect(document.querySelector("#search-results .row-title")?.textContent).toBe("Alpha Song");

    store.searchQuery = "beta";
    act(() => {
      store.submitSearch();
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(document.querySelector("#search-skeleton")).toBeNull();
    expect(document.querySelector("#search-results .row-title")?.textContent).toBe("Alpha Song");
    await act(async () => {
      pending.shift()!(response({
        query: "beta",
        tracks: [{ uri: URI, name: "Beta Song", artists: ["Artist"] }],
        artists: [],
        albums: [],
        playlists: [],
      }));
      await Promise.resolve();
    });
    await waitFor(() => expect(document.querySelector("#search-results .row-title")?.textContent).toBe("Beta Song"));
  });

  test("Queue shows skeletons only for its first missing payload", async () => {
    const pending: Array<(value: Response) => void> = [];
    mockFetch(pending);
    const store = newStore("queue");
    render(provider(store, <QueueView />));

    let load!: Promise<void>;
    act(() => {
      load = store.loadQueue();
    });
    await waitFor(() => expect(document.querySelector("#queue-skeleton")).not.toBeNull());
    expect(document.querySelector("#view-queue")?.textContent).toContain("Play queue");
    expect(document.querySelector("#view-queue")?.textContent).not.toContain("Now playing");
    expect(document.querySelector("#view-queue")?.textContent).not.toContain("Next up");
    expect(document.querySelector("#view-queue")?.textContent).not.toContain("Queued");
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending.shift()!(response({
        available: true,
        current: null,
        nextUp: [{ uri: URI, name: "Queued Song", artists: ["Artist"] }],
        queue: [],
      }));
      await load;
    });
    await waitFor(() => expect(document.querySelector("#queue-skeleton")).toBeNull());
    expect(document.querySelector("#queue-next .row-title")?.textContent).toBe("Queued Song");
    expect(document.querySelector("#view-queue")?.textContent).toContain("Next up");

    let refresh!: Promise<void>;
    act(() => {
      refresh = store.loadQueue(true);
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(document.querySelector("#queue-skeleton")).toBeNull();
    await act(async () => {
      pending.shift()!(response({
        available: true,
        current: null,
        nextUp: [],
        queue: [],
      }));
      await refresh;
    });
  });

  test("cached unavailable responses and status copy alone never trigger skeletons", async () => {
    const pending: Array<(value: Response) => void> = [];
    mockFetch(pending);
    const store = newStore("home");
    store.homeCache = { available: false, error: "Discovery unavailable" };
    store.notify();
    render(provider(store, <HomeView />));
    let load!: Promise<void>;
    act(() => {
      load = store.loadHome(true);
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(document.querySelector("#home-skeleton")).toBeNull();
    await act(async () => {
      pending.shift()!(response({ available: false, error: "Still unavailable" }));
      await load;
    });
    expect(document.querySelector("#home-skeleton")).toBeNull();

    const library = newStore("library");
    library.libraryCache = { available: false, error: "Offline" };
    let libraryLoad!: Promise<void>;
    act(() => {
      libraryLoad = library.loadLibrary(true);
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(library.libraryInitialLoading).toBe(false);
    await act(async () => {
      pending.shift()!(response({ available: false, error: "Offline" }));
      await libraryLoad;
    });

    const queue = newStore("queue");
    queue.queueCache = { available: false, error: "Offline" };
    let queueLoad!: Promise<void>;
    act(() => {
      queueLoad = queue.loadQueue(true);
    });
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(queue.queueInitialLoading).toBe(false);
    await act(async () => {
      pending.shift()!(response({ available: false, error: "Offline" }));
      await queueLoad;
    });

    const search = newStore("search");
    const view = render(provider(search, <SearchView />));
    search.searchStatus = { text: "Searching\u2026", tone: "" };
    search.notify();
    expect(document.querySelector("#search-skeleton")).toBeNull();
    view.unmount();
  });
});

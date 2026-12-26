import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlContext } from "./ControlContext";
import { TrackSheetDialog } from "./components/Overlays";
import { TrackRow } from "./components/TrackRow";
import { ControlStore } from "./store/ControlStore";
import type { DiscoveryTrack, TrackSheetOptions } from "./types";

const TRACK: DiscoveryTrack = {
  uri: "spotify:track:trackone",
  name: "Mock Track One",
  artists: ["Mock Artist"],
  album: "Mock Album",
  durationMs: 200_000,
  playable: true,
};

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

function touchEvent(type: string, x: number, y: number): TouchEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const point = { clientX: x, clientY: y, identifier: 1, target: null } as unknown as Touch;
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [point],
  });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  return event;
}

const stores: ControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function setup(track: DiscoveryTrack = TRACK, options: TrackSheetOptions = {}) {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "home";
  const view = render(
    <ControlContext.Provider value={store}>
      <TrackRow track={track} options={options} />
      <TrackSheetDialog />
    </ControlContext.Provider>,
  );
  return { store, view, row: view.container.querySelector(".track-row")! };
}

function providerForSheet(store: ControlStore) {
  return render(
    <ControlContext.Provider value={store}>
      <TrackSheetDialog />
    </ControlContext.Provider>,
  );
}

describe("track row long press and contextual actions", () => {
  test("long-press opens the track sheet after a hold, suppresses the click, and cancels on scroll movement", () => {
    vi.useFakeTimers();
    const { store, row } = setup();
    const playSpy = vi.spyOn(store, "playURI").mockResolvedValue(undefined);

    act(() => {
      row.dispatchEvent(touchEvent("touchstart", 60, 80));
      vi.advanceTimersByTime(449);
    });
    expect(store.trackSheet).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(store.trackSheet?.track.uri).toBe(TRACK.uri);
    expect(document.querySelector("#track-sheet")).not.toBeNull();
    expect(document.querySelector("#sheet-actions")?.textContent).toContain("Play now");
    expect(document.querySelector("#sheet-actions")?.textContent).toContain("Add to queue");
    expect(document.querySelector("#sheet-actions")?.textContent).toContain("Go to artist");
    expect(document.querySelector("#sheet-actions")?.textContent).toContain("Go to album");

    // Releasing the long-press and the synthetic click must not start playback.
    act(() => {
      row.dispatchEvent(touchEvent("touchend", 60, 80));
      fireEvent.click(row);
    });
    expect(playSpy).not.toHaveBeenCalled();

    store.closeTrackSheet();
    act(() => {
      row.dispatchEvent(touchEvent("touchstart", 60, 80));
      row.dispatchEvent(touchEvent("touchmove", 60, 110));
      vi.advanceTimersByTime(700);
    });
    expect(store.trackSheet).toBeNull();
    act(() => {
      row.dispatchEvent(touchEvent("touchend", 60, 110));
    });
    expect(playSpy).not.toHaveBeenCalled();
  });

  test("context menu and keyboard alternatives open the same sheet as the options button", () => {
    const { store, row } = setup();
    fireEvent.contextMenu(row);
    expect(store.trackSheet?.track.uri).toBe(TRACK.uri);
    store.closeTrackSheet();

    fireEvent.click(row.querySelector<HTMLButtonElement>('button[aria-label="Track options"]')!);
    expect(store.trackSheet?.track.uri).toBe(TRACK.uri);
    store.closeTrackSheet();

    fireEvent.keyDown(row, { key: "ContextMenu" });
    expect(store.trackSheet?.track.uri).toBe(TRACK.uri);
    store.closeTrackSheet();

    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    expect(store.trackSheet?.track.uri).toBe(TRACK.uri);
  });

  test("horizontal row swipe still adds or removes from the queue without opening the sheet", () => {
    const { store, row } = setup();
    const addSpy = vi.spyOn(store, "addToQueue").mockResolvedValue(undefined);
    act(() => {
      row.dispatchEvent(touchEvent("touchstart", 40, 60));
      row.dispatchEvent(touchEvent("touchend", 150, 62));
    });
    expect(addSpy).toHaveBeenCalledWith(TRACK.uri);
    expect(store.trackSheet).toBeNull();
  });

  test("queue row removal carries the unique queue item id", () => {
    const track = { ...TRACK, queueUid: "queue-item-1" };
    const { store, row } = setup(track, { queue: true });
    const removeSpy = vi.spyOn(store, "removeFromQueue").mockResolvedValue(undefined);

    fireEvent.click(row.querySelector<HTMLButtonElement>('button[aria-label="Remove from queue"]')!);

    expect(removeSpy).toHaveBeenCalledWith(TRACK.uri, "queue-item-1");
  });

  test("touch cancel cancels a pending long press without opening or playing", () => {
    vi.useFakeTimers();
    const { store, row } = setup();
    const playSpy = vi.spyOn(store, "playURI").mockResolvedValue(undefined);
    act(() => {
      row.dispatchEvent(touchEvent("touchstart", 60, 80));
      vi.advanceTimersByTime(300);
      row.dispatchEvent(touchEvent("touchcancel", 60, 80));
      vi.advanceTimersByTime(500);
      row.dispatchEvent(touchEvent("touchend", 60, 80));
    });
    expect(store.trackSheet).toBeNull();
    expect(playSpy).not.toHaveBeenCalled();
  });

  test("long-press release blocks delayed synthetic click-through onto the new sheet and row", () => {
    vi.useFakeTimers();
    const { store, row } = setup();
    const playSpy = vi.spyOn(store, "playURI").mockResolvedValue(undefined);
    act(() => {
      row.dispatchEvent(touchEvent("touchstart", 60, 80));
      vi.advanceTimersByTime(450);
    });
    expect(store.trackSheet).not.toBeNull();
    const sheetPlay = document.querySelector<HTMLButtonElement>("#sheet-play")!;
    act(() => {
      row.dispatchEvent(touchEvent("touchend", 60, 80));
      // Simulate the delayed synthetic click Safari/WebKit may dispatch on release.
      vi.advanceTimersByTime(300);
      fireEvent.click(sheetPlay);
      fireEvent.click(row);
    });
    expect(playSpy).not.toHaveBeenCalled();
    expect(store.trackSheet).not.toBeNull();

    // A deliberate tap works even before the suppression window expires.
    fireEvent.touchStart(sheetPlay);
    fireEvent.click(sheetPlay);
    expect(playSpy).toHaveBeenCalledWith(TRACK.uri);
  });

  test("artist lookup shows pending feedback, disables actions and blocks duplicate requests", async () => {
    const pendingSearch: Array<(value: Response) => void> = [];
    let searchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/search?q=Mock%20Artist") {
          searchCalls += 1;
          return new Promise<Response>((resolve) => pendingSearch.push(resolve));
        }
        if (url.startsWith("/api/artist?") || url.startsWith("/api/album?")) {
          return Promise.resolve(response({ available: false, reason: "not_found", error: "Not available" }));
        }
        return Promise.resolve(response({ available: true }));
      }),
    );
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "home";
    providerForSheet(store);
    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-artist")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-artist")!);
    await waitFor(() => expect(document.querySelector("#sheet-pending")?.textContent).toContain("Opening artist"));
    expect(document.querySelector<HTMLButtonElement>("#sheet-artist")?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#sheet-album")?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#sheet-play")?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#sheet-queue")?.disabled).toBe(true);
    fireEvent.click(document.querySelector("#sheet-artist")!);
    expect(searchCalls).toBe(1);

    await act(async () => {
      pendingSearch.shift()!(response({
        query: "Mock Artist",
        artists: [{ uri: "spotify:artist:artist1", name: "Mock Artist", image: "" }],
        tracks: [],
        albums: [],
        playlists: [],
      }));
      await Promise.resolve();
    });
    await waitFor(() => expect(store.activeDetail?.kind).toBe("artist"));
    expect(store.activeDetail?.uri).toBe("spotify:artist:artist1");
    expect(store.trackSheet).toBeNull();
    expect(store.trackSheetPending).toBe("");
  });

  test("album lookup requires exact album and artist match and otherwise falls back to Search", async () => {
    const searchResponses = [
      response({
        query: "Mock Artist Mock Album",
        albums: [{ uri: "spotify:album:wrong", name: "Mock Album", artists: ["Other Artist"], image: "" }],
        tracks: [],
        artists: [],
        playlists: [],
      }),
      response({
        query: "Mock Artist Mock Album",
        albums: [
          { uri: "spotify:album:wrong", name: "Mock Album", artists: ["Other Artist"], image: "" },
          { uri: "spotify:album:right", name: "Mock Album", artists: ["Mock Artist"], image: "" },
        ],
        tracks: [],
        artists: [],
        playlists: [],
      }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/search?q=Mock%20Artist%20Mock%20Album")) {
          return searchResponses.shift() || response({ available: true });
        }
        if (url.startsWith("/api/album?") || url.startsWith("/api/artist?")) {
          return response({ available: false, reason: "not_found", error: "Not available" });
        }
        return response({ available: true });
      }),
    );
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "home";
    providerForSheet(store);

    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-album")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-album")!);
    await waitFor(() => expect(store.activeView).toBe("search"));
    expect(store.activeDetail).toBeNull();
    expect(store.searchQuery).toBe("Mock Artist Mock Album");
    expect(store.searchResults?.albums?.map((album) => album.uri)).toEqual(["spotify:album:wrong"]);
    expect(store.trackSheet).toBeNull();

    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-album")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-album")!);
    await waitFor(() => expect(store.activeDetail?.kind).toBe("album"));
    expect(store.activeDetail?.uri).toBe("spotify:album:right");
  });

  test("stale lookup after searchSeq changes is ignored and clears pending feedback", async () => {
    const pendingSearch: Array<(value: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        if (String(input) === "/api/search?q=Mock%20Artist") {
          return new Promise<Response>((resolve) => pendingSearch.push(resolve));
        }
        return Promise.resolve(response({ available: true }));
      }),
    );
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    providerForSheet(store);
    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-artist")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-artist")!);
    await waitFor(() => expect(store.trackSheetPending).toContain("Opening artist"));

    act(() => {
      store.onSearchInputValue("other");
      store.clearSearch();
    });
    await act(async () => {
      pendingSearch.shift()!(response({
        query: "Mock Artist",
        artists: [{ uri: "spotify:artist:artist1", name: "Mock Artist", image: "" }],
        tracks: [],
        albums: [],
        playlists: [],
      }));
      await Promise.resolve();
    });
    expect(store.activeDetail).toBeNull();
    expect(store.searchResults).toBeNull();
    expect(store.searchQuery).toBe("");
    expect(store.trackSheetPending).toBe("");
    expect(store.trackSheet).not.toBeNull();
    expect(document.querySelector("#sheet-pending")).toBeNull();
    expect(document.querySelector<HTMLButtonElement>("#sheet-artist")?.disabled).toBe(false);
  });

  test("stale lookup after same-depth top detail replacement is ignored", async () => {
    const pendingSearch: Array<(value: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/search?q=Mock%20Artist") {
          return new Promise<Response>((resolve) => pendingSearch.push(resolve));
        }
        if (url.startsWith("/api/artist?") || url.startsWith("/api/album?")) {
          return Promise.resolve(response({ available: false, reason: "not_found", error: "Not available" }));
        }
        return Promise.resolve(response({ available: true }));
      }),
    );
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "home";
    providerForSheet(store);
    store.openArtist({ uri: "spotify:artist:origin", name: "Origin" });
    await waitFor(() => expect(store.activeDetail?.kind).toBe("artist"));

    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-artist")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-artist")!);
    await waitFor(() => expect(store.trackSheetPending).toContain("Opening artist"));

    act(() => {
      store.backDetail();
      store.openAlbum({ uri: "spotify:album:other", name: "Other Album" });
    });
    await waitFor(() => expect(store.activeDetail?.kind).toBe("album"));
    const topKey = store.activeDetail?.key;

    await act(async () => {
      pendingSearch.shift()!(response({
        query: "Mock Artist",
        artists: [{ uri: "spotify:artist:new", name: "Mock Artist", image: "" }],
        tracks: [],
        albums: [],
        playlists: [],
      }));
      await Promise.resolve();
    });
    expect(store.activeDetail?.kind).toBe("album");
    expect(store.activeDetail?.uri).toBe("spotify:album:other");
    expect(store.activeDetail?.key).toBe(topKey);
    expect(store.trackSheetPending).toBe("");
    expect(store.trackSheet).not.toBeNull();
  });

  test("sheet queue and artist/album actions perform real store actions", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("/api/search?q=Mock%20Artist%20Mock%20Album")) {
        return response({
          query: "Mock Artist Mock Album",
          albums: [{ uri: "spotify:album:album1", name: "Mock Album", artists: ["Mock Artist"], image: "" }],
          tracks: [],
          artists: [],
          playlists: [],
        });
      }
      if (url.startsWith("/api/search?q=Mock%20Artist")) {
        return response({
          query: "Mock Artist",
          artists: [{ uri: "spotify:artist:artist1", name: "Mock Artist", image: "" }],
          tracks: [],
          albums: [],
          playlists: [],
        });
      }
      if (url.startsWith("/api/artist?") || url.startsWith("/api/album?")) {
        return response({
          available: false,
          reason: "not_found",
          error: "Not available",
        });
      }
      return response({ available: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "home";
    const view = providerForSheet(store);
    const addSpy = vi.spyOn(store, "addToQueue").mockResolvedValue(undefined);

    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#track-sheet")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-queue")!);
    expect(addSpy).toHaveBeenCalledWith(TRACK.uri);

    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-artist")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-artist")!);
    await waitFor(() => expect(store.activeDetail?.kind).toBe("artist"));
    expect(store.activeDetail?.uri).toBe("spotify:artist:artist1");
    expect(store.trackSheet).toBeNull();

    store.backDetail();
    store.openTrackSheet(TRACK, {});
    await waitFor(() => expect(document.querySelector("#sheet-album")).not.toBeNull());
    fireEvent.click(document.querySelector("#sheet-album")!);
    await waitFor(() => expect(store.activeDetail?.kind).toBe("album"));
    expect(store.activeDetail?.uri).toBe("spotify:album:album1");
    expect(calls).toContain("/api/search?q=Mock%20Artist%20Mock%20Album");
  });
});

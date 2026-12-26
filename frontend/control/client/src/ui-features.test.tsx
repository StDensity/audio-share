import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "./App";
import { ControlContext } from "./ControlContext";
import { SettingsView } from "./views/SettingsView";
import { PlayerView } from "./views/PlayerView";
import { usePullToRefresh } from "./hooks/usePullToRefresh";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";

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
function newStore(): ControlStore {
  const store = new ControlStore();
  stores.push(store);
  store.activeView = "search";
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function touchEvent(type: string, y: number): TouchEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const point = { clientX: 100, clientY: y };
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [point],
  });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  return event;
}

describe("expanded web Settings", () => {
  test("shows playback, diagnostics, health, account, about and a confirmed sign out", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/healthz") {
        return response({ status: "ok", version: "1.2.3", ffmpeg: "ok", uptimeSeconds: 3661 });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "settings";
    store.notify();
    const repeatSpy = vi.spyOn(store, "setRepeat").mockResolvedValue(undefined);
    const signOutSpy = vi.spyOn(store, "signOut").mockResolvedValue(undefined);

    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    const root = view.container;

    expect(root.querySelector("#settings-stream")?.textContent).toContain("ogg/opus");
    expect(root.querySelector("#settings-stream")?.textContent).toContain("128 kbps");
    expect(root.querySelector("#settings-stream")?.textContent).toContain("48 kHz");
    expect(root.querySelector("#settings-stream")?.textContent).toContain("Stereo");
    expect(root.querySelector("#repeat-none")?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(root.querySelector("#repeat-track")!);
    expect(repeatSpy).toHaveBeenCalledWith("track");

    expect(root.querySelector("#settings-connection")?.textContent).toBe("Connected to Spotify");
    expect(root.querySelector("#settings-server-origin")?.textContent?.length).toBeGreaterThan(0);
    expect(root.querySelector("#settings-live")).not.toBeNull();
    expect(root.querySelector("#settings-lease")).not.toBeNull();

    await waitFor(() => expect(root.querySelector("#health-result")?.textContent).toContain("Server ok"));
    expect(root.querySelector("#health-result")?.textContent).toContain("v1.2.3");
    expect(root.querySelector("#health-result")?.textContent).toContain("FFmpeg ok");
    expect(root.querySelector("#health-result")?.textContent).toContain("up 1h 1m");
    expect(root.querySelector("#settings-version")?.textContent).toContain("server v1.2.3");

    expect(root.querySelector("#settings-signout")).not.toBeNull();
    expect(root.querySelector("#signout-confirm")).toBeNull();
    fireEvent.click(root.querySelector("#settings-signout")!);
    expect(root.querySelector("#signout-confirm")).not.toBeNull();
    fireEvent.click(root.querySelector("#signout-cancel")!);
    expect(root.querySelector("#signout-confirm")).toBeNull();
    fireEvent.click(root.querySelector("#settings-signout")!);
    fireEvent.click(root.querySelector("#signout-confirm-button")!);
    expect(signOutSpy).toHaveBeenCalledTimes(1);
  });

  test("repeat preference is disabled when the server does not support it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(fixture())));
    const store = newStore();
    store.applyState(fixture({ capabilities: { ...caps, repeat: false }, repeat: "none" }));
    store.activeView = "settings";
    store.notify();
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    expect(view.container.querySelector<HTMLButtonElement>("#repeat-track")?.disabled).toBe(true);
    expect(view.container.querySelector("#repeat-hint")?.textContent).toContain("not available");
  });

  test("sleep timer is no longer hidden in Settings", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/healthz") return response({ status: "ok", version: "1.2.3", ffmpeg: "ok" });
      if (url.startsWith("/api/track/liked")) return response({ uri: "spotify:track:trackone", liked: false });
      return response(fixture());
    }));
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "settings";
    store.notify();
    const view = render(
      <ControlContext.Provider value={store}>
        <SettingsView />
      </ControlContext.Provider>,
    );
    expect(view.container.querySelector("#sleep-timer-section")).toBeNull();
    expect(view.container.querySelector("#sleep-15")).toBeNull();
  });
});

describe("sleep timer in the player menu", () => {
  test("choosing a duration from the three-dot menu sets and clears it", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/track/liked")) return response({ uri: "spotify:track:trackone", liked: false });
      return response(fixture({ playing: true, playback: "playing" }));
    }));
    const store = newStore();
    store.applyState(fixture({ playing: true, playback: "playing" }));
    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-sleep-timer")).not.toBeNull());
    expect(document.querySelector("#player-sleep-status")).toBeNull();
    expect(document.querySelector("#player-sleep-15")?.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(document.querySelector("#player-sleep-15")!);
    expect(store.sleepTimerMode).toBe("15");
    expect(document.querySelector("#player-sleep-15")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("#player-sleep-status")?.textContent).toContain("Pausing in");
    // Choosing a duration does not close the player menu.
    expect(document.querySelector("#player-sleep-timer")).not.toBeNull();

    fireEvent.click(document.querySelector("#player-sleep-off")!);
    expect(store.sleepTimerMode).toBe("off");
    expect(document.querySelector("#player-sleep-status")).toBeNull();
    expect(document.querySelector("#player-sleep-off")?.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("web recent searches", () => {
  test("shows up to six recent searches, replays one and clears the list", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/search")) return response({ query: "alpha", tracks: [] });
      if (url.startsWith("/api/track/liked")) return response({ uri: "spotify:track:trackone", liked: false });
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    store.recentSearches = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
    store.activeView = "search";
    store.notify();
    render(<App store={store} autoStart={false} />);
    const chips = document.querySelectorAll("#recent-searches .recent-search-chip");
    expect(chips).toHaveLength(6);
    expect(document.querySelector("#recent-searches")?.textContent).toContain("zeta");

    fireEvent.click(chips[0]);
    await waitFor(() => expect(store.searchQuery).toBe("alpha"));
    await waitFor(() => expect(store.searchStatus).toBeNull());
    expect(store.recentSearches[0]).toBe("alpha");
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/search?q=alpha"))).toBe(true);
  });

  test("clear removes the recent search chips", () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(fixture())));
    const store = newStore();
    store.applyState(fixture());
    store.recentSearches = ["alpha", "beta"];
    store.activeView = "search";
    store.notify();
    render(<App store={store} autoStart={false} />);
    expect(document.querySelectorAll("#recent-searches .recent-search-chip")).toHaveLength(2);
    fireEvent.click(document.querySelector("#recent-searches-clear")!);
    expect(store.recentSearches).toEqual([]);
    expect(document.querySelector("#recent-searches")).toBeNull();
  });
});

describe("web track like button", () => {
  test("shows Like/Unlike labels from confirmed Spotify state", async () => {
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
    await waitFor(() => expect(store.trackLike.status).toBe("ready"));

    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    const like = view.container.querySelector<HTMLButtonElement>("#like")!;
    expect(like.disabled).toBe(false);
    expect(like.getAttribute("aria-label")).toBe("Like");
    expect(like.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(like);
    await waitFor(() => expect(like.getAttribute("aria-label")).toBe("Unlike"));
    expect(like.getAttribute("aria-pressed")).toBe("true");
    expect(like.querySelector("svg")?.getAttribute("fill")).toBe("currentColor");
    let post = calls.filter((call) => call.init?.method === "POST").at(-1);
    expect(post?.url).toBe("/api/track/liked");
    expect(JSON.parse(String(post?.init?.body))).toEqual({ uri, liked: true });

    fireEvent.click(like);
    await waitFor(() => expect(like.getAttribute("aria-label")).toBe("Like"));
    post = calls.filter((call) => call.init?.method === "POST").at(-1);
    expect(JSON.parse(String(post?.init?.body))).toEqual({ uri, liked: false });
  });

  test("disables the heart when the track has no strict Spotify URI", () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(fixture())));
    const store = newStore();
    store.applyState(fixture({ track: { title: "Unknown", trackId: "mock:track:1" } }));
    const view = render(
      <ControlContext.Provider value={store}>
        <PlayerView />
      </ControlContext.Provider>,
    );
    const like = view.container.querySelector<HTMLButtonElement>("#like")!;
    expect(like.disabled).toBe(true);
    expect(like.getAttribute("aria-label")).toBe("Favorite unavailable");
  });
});

describe("web pull to refresh", () => {
  test("pull gesture shows the themed indicator and refreshes the active view", async () => {
    const homeResolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/state") return Promise.resolve(response(fixture()));
      if (url === "/api/home") {
        return new Promise<Response>((resolve) => {
          homeResolvers.push(resolve);
        });
      }
      return Promise.resolve(response({ available: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "home";
    store.homeCache = { available: true, playlists: [], recent: [], liked: [] };
    store.homeStatus = null;
    store.notify();

    render(<App store={store} autoStart={false} />);
    expect(document.querySelector("#home-refresh")).toBeNull();
    expect(document.querySelector("#library-refresh")).toBeNull();
    expect(document.querySelector("#queue-refresh")).toBeNull();
    const views = document.querySelector("#views")!;
    expect(document.querySelector("#pull-refresh")?.getAttribute("data-state")).toBe("idle");

    act(() => {
      views.dispatchEvent(touchEvent("touchstart", 100));
      views.dispatchEvent(touchEvent("touchmove", 260));
    });
    expect(document.querySelector("#pull-refresh")?.getAttribute("data-state")).toBe("pulling");
    expect(document.querySelector("#pull-refresh svg")).not.toBeNull();

    act(() => {
      views.dispatchEvent(touchEvent("touchend", 260));
    });
    await waitFor(() => expect(store.pullRefreshing).toBe(true));
    expect(document.querySelector("#pull-refresh")?.getAttribute("data-state")).toBe("refreshing");
    expect(document.querySelector("#pull-refresh .pull-refresh-spinner")).not.toBeNull();
    // The loading status text is suppressed while the pull spinner is visible.
    expect(document.querySelector("#home-status")?.hasAttribute("hidden")).toBe(true);

    await waitFor(() => expect(homeResolvers.length).toBeGreaterThan(0));
    homeResolvers[0](response({ available: true, playlists: [{ uri: "spotify:playlist:1", name: "Fresh" }] }));
    await waitFor(() => expect(store.pullRefreshing).toBe(false));
    expect(document.querySelector("#pull-refresh")?.getAttribute("data-state")).toBe("idle");
  });

  test("a short pull snaps back without refreshing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(fixture())));
    const store = newStore();
    store.applyState(fixture());
    store.activeView = "home";
    store.homeCache = { available: true, playlists: [], recent: [], liked: [] };
    store.notify();
    const refreshSpy = vi.spyOn(store, "refreshCurrent");
    render(<App store={store} autoStart={false} />);
    const views = document.querySelector("#views")!;
    act(() => {
      views.dispatchEvent(touchEvent("touchstart", 100));
      views.dispatchEvent(touchEvent("touchmove", 130));
    });
    expect(document.querySelector("#pull-refresh")?.getAttribute("data-state")).toBe("pulling");
    act(() => {
      views.dispatchEvent(touchEvent("touchend", 130));
    });
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(document.querySelector("#pull-refresh")?.getAttribute("data-state")).toBe("idle");
  });

  test("queue container pull-to-refresh works in the dialog but yields to a sheet", () => {
    const store = newStore();
    store.applyState(fixture());
    const refreshSpy = vi.spyOn(store, "refreshCurrent").mockResolvedValue(undefined);
    function Probe({ presentation }: { presentation: "dialog" | "sheet" }) {
      const pull = usePullToRefresh(store, "queue-pull-probe", "container", true);
      return (
        <div id="queue-pull-probe" data-presentation={presentation}>
          <output id="queue-pull-distance">{pull.distance}</output>
        </div>
      );
    }

    const view = render(<Probe presentation="dialog" />);
    const target = view.container.querySelector<HTMLElement>("#queue-pull-probe")!;
    let move = touchEvent("touchmove", 260);
    act(() => {
      target.dispatchEvent(touchEvent("touchstart", 100));
      target.dispatchEvent(move);
    });
    expect(move.defaultPrevented).toBe(true);
    expect(Number(view.container.querySelector("#queue-pull-distance")?.textContent)).toBeGreaterThan(0);
    act(() => {
      target.dispatchEvent(touchEvent("touchend", 260));
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    refreshSpy.mockClear();
    view.rerender(<Probe presentation="sheet" />);
    move = touchEvent("touchmove", 260);
    act(() => {
      target.dispatchEvent(touchEvent("touchstart", 100));
      target.dispatchEvent(move);
    });
    expect(move.defaultPrevented).toBe(false);
    expect(view.container.querySelector("#queue-pull-distance")?.textContent).toBe("0");
    act(() => {
      target.dispatchEvent(touchEvent("touchend", 260));
    });
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  test("library opens on Playlists with cards by default", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(fixture())));
    const store = newStore();
    store.applyState(fixture());
    store.libraryCache = {
      available: true,
      liked: [{ uri: "spotify:track:1", name: "Liked Track" }],
      playlists: [{ uri: "spotify:playlist:1", name: "Fixture Playlist", owner: "You", tracks: 5 }],
    };
    store.activeView = "library";
    store.notify();
    render(<App store={store} autoStart={false} />);
    expect(document.querySelector("#library-playlists")?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelectorAll("#library-list .media-card")).toHaveLength(1);
    expect(document.querySelector("#library-list .row-title")).toBeNull();
  });
});

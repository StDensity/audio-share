import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlContext } from "./ControlContext";
import { MiniPlayer } from "./components/MiniPlayer";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";
import { PlayerView } from "./views/PlayerView";

const URI_A = "spotify:track:trackone";
const URI_B = "spotify:track:tracktwo";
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
      trackId: URI_A,
      uri: URI_A,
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

function touchEvent(type: string, x: number, y: number): TouchEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const point = { clientX: x, clientY: y, identifier: 1, target: null } as unknown as Touch;
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [point],
  });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  return event;
}

function swipe(
  target: Element,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
) {
  act(() => {
    target.dispatchEvent(touchEvent("touchstart", fromX, fromY));
    target.dispatchEvent(touchEvent("touchmove", (fromX + toX) / 2, (fromY + toY) / 2));
    target.dispatchEvent(touchEvent("touchmove", toX, toY));
    target.dispatchEvent(touchEvent("touchend", toX, toY));
  });
}

function doubleTap(target: Element, x = 120, y = 120) {
  act(() => {
    target.dispatchEvent(touchEvent("touchstart", x, y));
    target.dispatchEvent(touchEvent("touchend", x, y));
    target.dispatchEvent(touchEvent("touchstart", x, y));
    target.dispatchEvent(touchEvent("touchend", x, y));
  });
}

const stores: ControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const name of ["--light", "--light-low", "--art-accent", "--art-bg-top", "--art-bg-bottom"]) {
    document.body.style.removeProperty(name);
  }
});

function provider(store: ControlStore, children: React.ReactNode) {
  return <ControlContext.Provider value={store}>{children}</ControlContext.Provider>;
}

function likeFetchMock(options: { liked?: boolean; post?: (body: { uri: string; liked: boolean }) => Promise<Response> } = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("/api/track/liked")) {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { uri: string; liked: boolean };
        if (options.post) return options.post(body);
        return response({ uri: body.uri, liked: body.liked });
      }
      const uri = decodeURIComponent(url.split("uri=")[1] || "");
      return response({ uri, liked: options.liked === true });
    }
    return response(fixture());
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

describe("artwork double-tap like", () => {
  test("double-tapping likes only, confirms state, shows a brief heart and never unlikes", async () => {
    const { calls } = likeFetchMock();
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    await vi.waitFor(() => expect(store.trackLike).toEqual({ uri: URI_A, liked: false, status: "ready" }));
    const view = render(provider(store, <PlayerView />));
    const artwork = view.container.querySelector(".player-artwork-wrap")!;

    doubleTap(artwork);
    await waitFor(() => expect(store.trackLike).toEqual({ uri: URI_A, liked: true, status: "ready" }));
    const posts = calls.filter((call) => call.init?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0].init?.body))).toEqual({ uri: URI_A, liked: true });
    await waitFor(() => expect(document.querySelector("#artwork-like-feedback")).not.toBeNull());
    expect(document.querySelector("#artwork-like-feedback svg")).not.toBeNull();
    expect(document.querySelector("#like-status")?.textContent).toContain("Added to Liked Songs");
    expect(document.querySelector("#like")?.getAttribute("aria-label")).toBe("Unlike");

    // A second double-tap must never send liked:false; toggle remains a separate explicit button action.
    doubleTap(artwork);
    await Promise.resolve();
    expect(store.trackLike).toEqual({ uri: URI_A, liked: true, status: "ready" });
    expect(calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);
  });

  test("double-click on the artwork follows the same like-only path", async () => {
    const { calls } = likeFetchMock();
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    await vi.waitFor(() => expect(store.trackLike.status).toBe("ready"));
    const view = render(provider(store, <PlayerView />));
    fireEvent.doubleClick(view.container.querySelector(".player-artwork-wrap")!);
    await waitFor(() => expect(store.trackLike.liked).toBe(true));
    expect(calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);
  });

  test("a like confirmation arriving after a track switch is ignored with no heart on the new track", async () => {
    const pendingPost: Array<(value: Response) => void> = [];
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith("/api/track/liked")) {
        if (init?.method === "POST") {
          return new Promise<Response>((resolve) => pendingPost.push(resolve));
        }
        const uri = decodeURIComponent(url.split("uri=")[1] || "");
        return Promise.resolve(response({ uri, liked: false }));
      }
      return Promise.resolve(response(fixture()));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    await vi.waitFor(() => expect(store.trackLike).toEqual({ uri: URI_A, liked: false, status: "ready" }));
    const view = render(provider(store, <PlayerView />));
    const artwork = view.container.querySelector(".player-artwork-wrap")!;
    doubleTap(artwork);
    await waitFor(() => expect(pendingPost).toHaveLength(1));

    act(() => {
      store.applyState(
        fixture({
          track: { title: "Mock Track Two", artist: "Artist", album: "Album", trackId: URI_B, uri: URI_B },
        }),
      );
    });
    await vi.waitFor(() => expect(store.trackLike).toEqual({ uri: URI_B, liked: false, status: "ready" }));

    await act(async () => {
      pendingPost[0](response({ uri: URI_A, liked: true }));
      await Promise.resolve();
    });
    expect(store.trackLike).toEqual({ uri: URI_B, liked: false, status: "ready" });
    expect(document.querySelector("#artwork-like-feedback")).toBeNull();
    expect(document.querySelector("#like-status")?.textContent).toBe("");
    expect(calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);
  });
});

describe("store like-only contract", () => {
  test("likeCurrentTrack confirms true once, ignores an already-liked track, and toggle can still unlike", async () => {
    const { calls } = likeFetchMock();
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    await vi.waitFor(() => expect(store.trackLike.status).toBe("ready"));

    expect(await store.likeCurrentTrack()).toBe(true);
    expect(store.trackLike).toEqual({ uri: URI_A, liked: true, status: "ready" });
    expect(await store.likeCurrentTrack()).toBe(false);
    expect(calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);

    await store.toggleTrackLike();
    expect(store.trackLike).toEqual({ uri: URI_A, liked: false, status: "ready" });
    const posts = calls.filter((call) => call.init?.method === "POST");
    expect(posts).toHaveLength(2);
    expect(JSON.parse(String(posts[1].init?.body))).toEqual({ uri: URI_A, liked: false });
  });

  test("a 401 during a like mutation resets busy state instead of leaving the heart stuck", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/track/liked")) {
        if (init?.method === "POST") return response({ error: "authentication required" }, 401);
        const uri = decodeURIComponent(url.split("uri=")[1] || "");
        return response({ uri, liked: false });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const likeStore = new ControlStore();
    stores.push(likeStore);
    likeStore.activeView = "search";
    likeStore.applyState(fixture());
    await vi.waitFor(() => expect(likeStore.trackLike.status).toBe("ready"));
    expect(await likeStore.likeCurrentTrack()).toBe(false);
    expect(likeStore.trackLike).toEqual({ uri: URI_A, liked: false, status: "failed" });

    const toggleStore = new ControlStore();
    stores.push(toggleStore);
    toggleStore.activeView = "search";
    toggleStore.applyState(fixture());
    await vi.waitFor(() => expect(toggleStore.trackLike.status).toBe("ready"));
    await toggleStore.toggleTrackLike();
    expect(toggleStore.trackLike).toEqual({ uri: URI_A, liked: false, status: "failed" });
  });

  test("unconfirmed, failed and stale like-only mutations never flip the visible state", async () => {
    let postResult: "mismatch" | "fail" = "mismatch";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/track/liked")) {
        if (init?.method === "POST") {
          return postResult === "mismatch"
            ? response({ uri: URI_A, liked: false })
            : response({ error: "bridge unavailable" }, 503);
        }
        const uri = decodeURIComponent(url.split("uri=")[1] || "");
        return response({ uri, liked: false });
      }
      return response(fixture());
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    await vi.waitFor(() => expect(store.trackLike.status).toBe("ready"));

    expect(await store.likeCurrentTrack()).toBe(false);
    expect(store.trackLike).toEqual({ uri: URI_A, liked: false, status: "failed" });

    // A failed state is not optimistically treated as liked or unliked.
    expect(await store.likeCurrentTrack()).toBe(false);
    expect(store.trackLike).toEqual({ uri: URI_A, liked: false, status: "failed" });

    store.retryTrackLike();
    await vi.waitFor(() => expect(store.trackLike.status).toBe("ready"));
    postResult = "fail";
    expect(await store.likeCurrentTrack()).toBe(false);
    expect(store.trackLike).toEqual({ uri: URI_A, liked: false, status: "failed" });
  });
});

describe("swipe gestures", () => {
  test("artwork swipes: left next, right previous, on mobile and desktop panels", () => {
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    const nextSpy = vi.spyOn(store, "nextTrack").mockResolvedValue(undefined);
    const previousSpy = vi.spyOn(store, "previousTrack").mockResolvedValue(undefined);
    const view = render(provider(store, <PlayerView />));
    const artwork = view.container.querySelector(".player-artwork-wrap")!;

    swipe(artwork, 320, 200, 180, 202);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    swipe(artwork, 180, 200, 320, 202);
    expect(previousSpy).toHaveBeenCalledTimes(1);

    act(() => {
      store.activeView = "player";
      store.notify();
    });
    swipe(artwork, 320, 200, 180, 205);
    expect(nextSpy).toHaveBeenCalledTimes(2);
  });

  test("full player swipe down dismisses at the top but never while the panel is scrolled", () => {
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    store.openPlayer();
    const closeSpy = vi.spyOn(store, "closePlayer").mockImplementation(() => {});
    const view = render(provider(store, <PlayerView />));
    const section = view.container.querySelector<HTMLElement>("#view-player")!;
    const artwork = view.container.querySelector(".player-artwork-wrap")!;

    section.scrollTop = 40;
    swipe(artwork, 180, 120, 180, 240);
    expect(closeSpy).not.toHaveBeenCalled();

    section.scrollTop = 0;
    swipe(artwork, 180, 120, 180, 240);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  test("mini-player swipe up expands and taps on transport buttons still work", () => {
    const { fetchMock } = likeFetchMock();
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    const openSpy = vi.spyOn(store, "openPlayer").mockImplementation(() => {});
    const nextSpy = vi.spyOn(store, "nextTrack").mockResolvedValue(undefined);
    const previousSpy = vi.spyOn(store, "previousTrack").mockResolvedValue(undefined);
    const view = render(provider(store, <MiniPlayer />));
    const mini = view.container.querySelector("#mini-player")!;
    const expand = view.container.querySelector("#mini-expand")!;

    swipe(expand, 180, 300, 180, 180);
    expect(openSpy).toHaveBeenCalledTimes(1);
    // The click synthesized after a swipe must not double-fire expansion.
    fireEvent(expand, new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Horizontal mini swipes must never skip tracks.
    swipe(mini, 320, 200, 180, 200);
    swipe(mini, 180, 200, 320, 200);
    expect(nextSpy).not.toHaveBeenCalled();
    expect(previousSpy).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Swipes starting on transport controls are excluded.
    for (const selector of ["#mini-playpause", "#mini-next", "#mini-queue"]) {
      swipe(view.container.querySelector(selector)!, 180, 300, 180, 180);
    }
    expect(openSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(view.container.querySelector("#mini-next")!);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toBeDefined();
  });

  test("accidental vertical gestures and cancellations never skip or dismiss", () => {
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    const nextSpy = vi.spyOn(store, "nextTrack").mockResolvedValue(undefined);
    const previousSpy = vi.spyOn(store, "previousTrack").mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(store, "closePlayer").mockImplementation(() => {});
    const view = render(provider(store, <PlayerView />));
    const artwork = view.container.querySelector(".player-artwork-wrap")!;

    // A mostly vertical scroll-like gesture on artwork must not skip tracks.
    swipe(artwork, 200, 200, 188, 300);
    expect(nextSpy).not.toHaveBeenCalled();
    expect(previousSpy).not.toHaveBeenCalled();

    // Browser cancellation (e.g. scroll/pinch takeover) drops the gesture.
    act(() => {
      artwork.dispatchEvent(touchEvent("touchstart", 300, 200));
      artwork.dispatchEvent(touchEvent("touchmove", 180, 202));
      artwork.dispatchEvent(touchEvent("touchcancel", 180, 202));
    });
    expect(nextSpy).not.toHaveBeenCalled();

    act(() => {
      store.activeView = "player";
      store.notify();
    });
    act(() => {
      artwork.dispatchEvent(touchEvent("touchstart", 200, 120));
      artwork.dispatchEvent(touchEvent("touchmove", 200, 240));
      artwork.dispatchEvent(touchEvent("touchcancel", 200, 240));
    });
    expect(closeSpy).not.toHaveBeenCalled();

    // Multi-touch/pinch start is ignored for both skip and dismiss.
    const pinch = new Event("touchstart", { bubbles: true, cancelable: true }) as TouchEvent;
    const pointA = { clientX: 200, clientY: 120, identifier: 1 } as unknown as Touch;
    const pointB = { clientX: 240, clientY: 120, identifier: 2 } as unknown as Touch;
    Object.defineProperty(pinch, "touches", { value: [pointA, pointB] });
    Object.defineProperty(pinch, "changedTouches", { value: [pointA, pointB] });
    act(() => {
      artwork.dispatchEvent(pinch);
      artwork.dispatchEvent(touchEvent("touchmove", 180, 240));
      artwork.dispatchEvent(touchEvent("touchend", 180, 240));
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
  });

  test("cancelled mini swipe up does not expand and cancelled swipe does not fire", () => {
    likeFetchMock();
    const store = new ControlStore();
    stores.push(store);
    store.activeView = "search";
    store.applyState(fixture());
    const openSpy = vi.spyOn(store, "openPlayer").mockImplementation(() => {});
    const view = render(provider(store, <MiniPlayer />));
    const mini = view.container.querySelector("#mini-player")!;
    act(() => {
      mini.dispatchEvent(touchEvent("touchstart", 180, 300));
      mini.dispatchEvent(touchEvent("touchmove", 180, 200));
      mini.dispatchEvent(touchEvent("touchcancel", 180, 200));
    });
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe("motion, accessibility and haptics boundaries", () => {
  test("reduced motion disables new animations/transitions and playback controls keep subtle trusted haptics", () => {
    const sourceRoot = resolve(process.cwd(), "src");
    const playerCss = readFileSync(resolve(sourceRoot, "player.css"), "utf8");
    const stylesCss = readFileSync(resolve(sourceRoot, "styles.css"), "utf8");
    const balancedCss = readFileSync(resolve(sourceRoot, "balanced.css"), "utf8");
    const playerViewSource = readFileSync(resolve(sourceRoot, "views", "PlayerView.tsx"), "utf8");
    expect(playerCss).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(playerCss).toMatch(/animation: none !important;\s*transition: none !important;/);
    expect(stylesCss).toMatch(
      /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.skeleton\s*\{/,
    );
    expect(stylesCss).toMatch(/@keyframes skeleton-shimmer/);
    expect(stylesCss.indexOf("@media (prefers-reduced-motion: no-preference)")).toBeLessThan(
      stylesCss.indexOf("@keyframes skeleton-shimmer"),
    );
    expect(balancedCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*body \{ transition: none !important \}/);
    // Gesture surfaces reserve only their custom axis while allowing scroll/pinch zoom.
    expect(stylesCss).toContain("touch-action: pan-y pinch-zoom;");
    expect(playerCss).toContain("touch-action: pan-y pinch-zoom;");
    expect(playerCss).toContain("touch-action: pinch-zoom;");
    // Subtle 8ms haptic remains limited to trusted playback-control clicks and respects reduced motion.
    expect(playerViewSource).toContain("navigator.vibrate?.(8)");
    expect(playerViewSource).toContain("event.isTrusted");
    expect(playerViewSource).toContain('closest("#controls button, #mute, #repeat")');
    expect(playerViewSource).toContain('window.matchMedia("(prefers-reduced-motion: reduce)").matches');
  });
});

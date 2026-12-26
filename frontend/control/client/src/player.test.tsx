import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ControlContext } from "./ControlContext";
import { ArtworkTheme } from "./components/ArtworkTheme";
import { MiniPlayer } from "./components/MiniPlayer";
import { FALLBACK_GLOW, PlayerView, glowColorFromPixels } from "./views/PlayerView";
import { ControlStore } from "./store/ControlStore";
import type { StatePayload } from "./types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };
const noCaps = { play: false, pause: false, next: false, previous: false, seek: false, volume: false, repeat: false };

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
function track(store: ControlStore): ControlStore {
  stores.push(store);
  return store;
}

function newStore(overrides: StatePayload = {}): ControlStore {
  const store = track(new ControlStore());
  store.activeView = "search";
  store.applyState(fixture(overrides));
  store.activeView = "search";
  return store;
}

function provider(store: ControlStore, children: React.ReactNode) {
  return <ControlContext.Provider value={store}>{children}</ControlContext.Provider>;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const name of ["--light", "--light-low", "--art-accent", "--art-bg-top", "--art-bg-bottom"]) {
    document.body.style.removeProperty(name);
  }
});

describe("volume behavior", () => {
  test("a transport request delays but never drops the final slider value", async () => {
    let finishNext!: (value: Response) => void;
    const next = new Promise<Response>(resolve => { finishNext = resolve; });
    const request = vi.fn(async (path: string, init: RequestInit) => {
      if (path === "/api/next") return next;
      expect(path).toBe("/api/volume");
      return response(fixture(JSON.parse(String(init.body))));
    });
    vi.stubGlobal("fetch", request);
    const store = newStore();
    const skip = store.nextTrack();
    const first = store.setVolume(0.25);
    const final = store.setVolume(0.66);
    expect(store.volumePercent).toBe(66);
    expect(request).toHaveBeenCalledTimes(1);
    finishNext(response(fixture()));
    await Promise.all([skip, first, final]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(request.mock.calls[1][1].body))).toEqual({ volume: 0.66 });
    expect(store.volumePercent).toBe(66);
  });

  test("preview updates immediately and commit sends one request with the final value", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || "{}"));
      calls.push({ url, init: init || {} });
      return response(fixture({ volume: body.volume }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore({ volume: 0.8 });

    store.previewVolume(10);
    expect(store.volumePercent).toBe(10);
    store.previewVolume(22);
    expect(store.volumePercent).toBe(22);
    store.previewVolume(35);
    expect(store.volumePercent).toBe(35);
    expect(fetchMock).not.toHaveBeenCalled();

    store.commitVolume(35);
    store.commitVolume(35); // native change and slider commit may both fire
    await waitFor(() => expect(store.volumePreview).toBeNull());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls[0].url).toBe("/api/volume");
    expect(calls[0].init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ volume: 0.35 });
    expect(store.volumePercent).toBe(35);
  });

  test("delayed remote snapshots do not jump the slider backwards", async () => {
    let resolveFetch: ((value: Response) => void) | null = null;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore({ volume: 0.8 });

    store.previewVolume(35);
    store.commitVolume(35);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.volumePercent).toBe(35);

    // A lagging remote snapshot arrives while the local request is in flight.
    act(() => store.applyState(fixture({ volume: 0.8 })));
    expect(store.volumePercent).toBe(35);

    await act(async () => {
      resolveFetch?.(response(fixture({ volume: 0.35 })));
      await Promise.resolve();
    });
    await waitFor(() => expect(store.volumePreview).toBeNull());
    expect(store.volumePercent).toBe(35);

    // An out-of-order old snapshot after confirmation is ignored for the hold window.
    act(() => store.applyState(fixture({ volume: 0.8 })));
    expect(store.volumePercent).toBe(35);
  });

  test("mute restores the previous nonzero level and a drag to zero is remembered", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      return response(fixture({ volume: body.volume }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore({ volume: 0.8 });

    store.previewVolume(42);
    store.commitVolume(42);
    await waitFor(() => expect(store.volumePreview).toBeNull());

    await store.toggleMute();
    expect(store.volumePercent).toBe(0);
    expect(JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit)?.body))).toEqual({ volume: 0 });

    await store.toggleMute();
    expect(store.volumePercent).toBe(42);
    expect(JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit)?.body))).toEqual({ volume: 0.42 });

    // Dragging to zero keeps the prior nonzero level for the next unmute.
    store.previewVolume(70);
    store.commitVolume(70);
    await waitFor(() => expect(store.volumePreview).toBeNull());
    store.previewVolume(0);
    store.commitVolume(0);
    await waitFor(() => expect(store.volumePreview).toBeNull());
    expect(store.volumePercent).toBe(0);
    await store.toggleMute();
    expect(store.volumePercent).toBe(70);
  });

  test("failed volume commit releases the optimistic value", async () => {
    const fetchMock = vi.fn(async () => response({ error: "no volume" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore({ volume: 0.8 });

    store.previewVolume(35);
    store.commitVolume(35);
    await waitFor(() => expect(store.volumePreview).toBeNull());
    expect(store.volumePercent).toBe(80);
  });

  test("commits made while a request is in flight coalesce to the final value", async () => {
    const resolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const store = newStore({ volume: 0.8 });

    store.commitVolume(30);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    store.previewVolume(60);
    store.commitVolume(60);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvers[0](response(fixture({ volume: 0.3 })));
      await Promise.resolve();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit)?.body))).toEqual({ volume: 0.6 });

    await act(async () => {
      resolvers[1](response(fixture({ volume: 0.6 })));
      await Promise.resolve();
    });
    await waitFor(() => expect(store.volumePreview).toBeNull());
    expect(store.volumePercent).toBe(60);
  });
});

describe("balanced player surfaces", () => {
  test("speaker waves follow zero, 1-33, 34-66 and 67-100 and expose mute labels", () => {
    const cases: Array<[number, number]> = [
      [0, 0],
      [1, 1],
      [33, 1],
      [34, 2],
      [66, 2],
      [67, 3],
      [100, 3],
    ];
    for (const [volume, waves] of cases) {
      const store = newStore({ volume: volume / 100 });
      const view = render(provider(store, <PlayerView />));
      const mute = view.container.querySelector<HTMLButtonElement>("#mute")!;
      const svg = mute.querySelector("svg")!;
      expect(svg.getAttribute("data-waves")).toBe(String(waves));
      expect(svg.querySelectorAll("path")).toHaveLength(waves === 0 ? 2 : 1 + waves);
      expect(mute.getAttribute("aria-label")).toBe(waves === 0 ? "Unmute" : "Mute");
      expect(mute.getAttribute("title")).toBe(waves === 0 ? "Unmute" : "Mute");
      expect(view.container.querySelector("#volume-value")?.textContent).toBe(`${volume}%`);
      view.unmount();
    }
  });

  test("player preserves controls, lifecycle, repeat and queue actions", async () => {
    const store = newStore({ playing: true, playback: "playing" });
    const queueSpy = vi.spyOn(store, "showView").mockImplementation(() => {});
    const repeatSpy = vi.spyOn(store, "cycleRepeat").mockResolvedValue(undefined);
    const view = render(provider(store, <PlayerView />));
    const root = view.container;

    for (const selector of [
      "#view-player",
      "#player-back",
      "#player-menu",
      "#track-title",
      "#track-artist",
      "#seek",
      "#elapsed",
      "#duration",
      "#controls",
      "#repeat",
      "#like",
      "#previous",
      "#playpause",
      "#next",
      "#mute",
      "#volume",
      "#volume-value",
    ]) {
      expect(root.querySelector(selector), selector).not.toBeNull();
    }
    expect(root.querySelector("#track-title")?.textContent).toBe("Mock Track One");
    expect(root.querySelector("#icon-pause")?.hasAttribute("hidden")).toBe(false);
    expect(root.querySelector("#icon-play")?.hasAttribute("hidden")).toBe(true);

    fireEvent.click(root.querySelector("#repeat")!);
    expect(repeatSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(root.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#player-queue")).not.toBeNull());
    for (const selector of [
      "#player-queue",
      "#player-settings",
      "#lifecycle-row",
      "#lifecycle-text",
      "#lifecycle-hint",
      "#lifecycle-stop",
      "#track-album",
      "#connection-dot",
      "#connection-text",
      "#stream-info",
      "#audio-state",
    ]) {
      expect(document.querySelector(selector), selector).not.toBeNull();
    }
    expect(document.querySelector("#lifecycle-text")?.textContent).toBe("Playback active");
    expect(document.querySelector("#track-album")?.textContent).toBe("Mock Album");

    fireEvent.click(document.querySelector("#player-queue")!);
    expect(queueSpy).toHaveBeenCalledWith("queue");
    expect(queueSpy).toHaveBeenCalledTimes(1);

    act(() => {
      store.activeView = "player";
      store.notify();
    });
    expect(root.querySelector("#view-player")?.classList.contains("expanded")).toBe(true);
    expect(root.querySelector("#view-player")?.getAttribute("data-expanded")).toBe("true");
  });

  test("player exposes lifecycle start in its menu", async () => {
    const store = newStore({
      available: false,
      connection: "disconnected",
      playback: "stopped",
      capabilities: noCaps,
      track: {},
      lifecycle: { state: "stopped", idleTimeoutMs: 1_800_000 },
    });
    const startSpy = vi.spyOn(store, "startSpotify").mockResolvedValue(undefined);
    const view = render(provider(store, <PlayerView />));
    fireEvent.click(view.container.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#lifecycle-start")).not.toBeNull());
    const start = document.querySelector<HTMLElement>("#lifecycle-start")!;
    expect(document.querySelector("#lifecycle-text")?.textContent).toBe("Spotify stopped");
    expect(document.querySelector("#lifecycle-start")).not.toBeNull();
    expect(document.querySelector("#lifecycle-stop")).toBeNull();
    fireEvent.click(start);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  test("mini player shows track/progress, queues, plays and hides while expanded", () => {
    const store = newStore({ playing: true, playback: "playing" });
    store.progressPositionMs = 42_000;
    store.notify();
    const queueSpy = vi.spyOn(store, "showView").mockImplementation(() => {});
    const playSpy = vi.spyOn(store, "togglePlay").mockResolvedValue(undefined);
    const view = render(provider(store, <MiniPlayer />));
    const root = view.container;

    const mini = root.querySelector("#mini-player")!;
    expect(mini.hasAttribute("hidden")).toBe(false);
    expect(root.querySelector("#mini-title")?.textContent).toBe("Mock Track One");
    expect(root.querySelector("#mini-artist")?.textContent).toBe("Mock Artist");
    const progress = root.querySelector("#mini-progress") as HTMLProgressElement;
    expect(progress.tagName).toBe("PROGRESS");
    expect(progress.max).toBe(200_000);
    expect(progress.value).toBe(42_000);

    fireEvent.click(root.querySelector("#mini-playpause")!);
    expect(playSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(root.querySelector("#mini-queue")!);
    expect(queueSpy).toHaveBeenCalledWith("queue");

    act(() => {
      store.activeView = "player";
      store.notify();
    });
    expect(mini.hasAttribute("hidden")).toBe(true);
  });

  test("glow falls back neutrally for missing art and mutes sampled pixels", () => {
    const muted = glowColorFromPixels([250, 40, 20, 255, 220, 60, 30, 255]);
    expect(muted).toMatch(/^#[0-9a-f]{6}$/);
    expect(muted).not.toBe("#fa2814");

    const store = newStore();
    render(provider(store, <ArtworkTheme />));
    expect(document.body.style.getPropertyValue("--light")).toBe(FALLBACK_GLOW);
  });

  test("real artwork glow is sampled once and cached across mounts", async () => {
    const imageUrls: string[] = [];
    class FakeImage {
      crossOrigin = "";
      referrerPolicy = "";
      decoding = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private source = "";
      constructor() {
        imageUrls.push("constructed");
      }
      set src(value: string) {
        this.source = value;
        queueMicrotask(() => this.onload?.());
      }
      get src() {
        return this.source;
      }
    }
    vi.stubGlobal("Image", FakeImage);
    const pixels = new Uint8ClampedArray(24 * 24 * 4);
    for (let index = 0; index < pixels.length; index += 4) {
      pixels[index] = 210;
      pixels[index + 1] = 70;
      pixels[index + 2] = 40;
      pixels[index + 3] = 255;
    }
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: pixels }),
    } as unknown as CanvasRenderingContext2D);

    const url = "https://example.test/cover-once.jpg";
    const store = newStore({
      track: {
        title: "Art Track",
        artist: "Artist",
        artworkUrl: url,
        durationMs: 200_000,
        trackId: "art:1",
      },
    });
    const first = render(provider(store, <ArtworkTheme />));
    await waitFor(() => {
      expect(document.body.style.getPropertyValue("--light")).not.toBe(FALLBACK_GLOW);
    });
    const color = document.body.style.getPropertyValue("--light");
    expect(color).toMatch(/^#[0-9a-f]{6}$/);
    expect(imageUrls).toHaveLength(1);
    first.unmount();
    // Teardown resets the document theme to the dark/lime fallback.
    expect(document.body.style.getPropertyValue("--light")).toBe(FALLBACK_GLOW);

    const second = render(provider(store, <ArtworkTheme />));
    await waitFor(() => expect(document.body.style.getPropertyValue("--light")).toBe(color));
    expect(imageUrls).toHaveLength(1);
    second.unmount();
  });
});

test("late snapshots cannot rewind a confirmed seek on the same track", () => {
  const store = newStore({ positionMs: 90000, serverTime: "2026-01-01T00:00:02Z" });
  store.applyState(fixture({ positionMs: 4000, serverTime: "2026-01-01T00:00:01Z" }));
  expect(store.currentDisplayedPosition()).toBe(90000);
  store.applyState(fixture({ positionMs: 3000, serverTime: "2026-01-01T00:00:03Z" }));
  expect(store.currentDisplayedPosition()).toBe(3000);
});

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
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

function setup(overrides: StatePayload = {}, view: "home" | "library" | "player" | "search" = "home") {
  const store = new ControlStore();
  store.activeView = "search";
  store.applyState(fixture(overrides));
  store.activeView = view;
  store.viewTitle = view === "player" ? "Now Playing" : view === "library" ? "Library" : view === "search" ? "Search" : "Home";
  store.notify();
  return store;
}

describe("control UI parity", () => {
  test("home renders shortcuts, normal playlists, discovery rows and the persistent mini player", () => {
    const store = setup({}, "home");
    store.homeCache = {
      available: true,
      recent: [
        { uri: "spotify:track:1", name: "Discovery Track A", artists: ["Mock Ensemble"] },
        { uri: "spotify:track:2", name: "Discovery Track B", artists: ["Mock Ensemble"] },
      ],
      liked: [{ uri: "spotify:track:1", name: "Discovery Track A", artists: ["Mock Ensemble"] }],
      playlists: [
        { uri: "spotify:playlist:1", name: "Fixture Playlist One", owner: "You", tracks: 12 },
        { uri: "spotify:playlist:2", name: "Fixture Playlist Two", owner: "You", tracks: 4 },
        { uri: "spotify:playlist:3", name: "Fixture Playlist Three", owner: "You", tracks: 8 },
        { uri: "spotify:playlist:4", name: "Fixture Playlist Four", owner: "You", tracks: 6 },
        { uri: "spotify:playlist:5", name: "Fixture Playlist Five", owner: "You", tracks: 3 },
      ],
    };
    store.homeStatus = null;
    store.notify();
    render(<App store={store} autoStart={false} />);

    expect(document.querySelectorAll(".shortcut-grid .shortcut")).toHaveLength(4);
    expect(document.querySelector(".spotlight")).toBeNull();
    expect(document.querySelector("#spotlight-title")).toBeNull();
    expect(document.querySelector("#view-home")?.textContent).not.toContain("Featured playlist");
    const playlistTitles = Array.from(
      document.querySelectorAll("#home-playlists .card-title"),
      (node) => node.textContent,
    );
    expect(playlistTitles).toEqual([
      "Fixture Playlist One",
      "Fixture Playlist Two",
      "Fixture Playlist Three",
      "Fixture Playlist Four",
    ]);
    const recent = document.querySelectorAll("#home-recent .row-title");
    expect(Array.from(recent).map((node) => node.textContent)).toEqual([
      "Discovery Track A",
      "Discovery Track B",
    ]);
    expect(document.querySelector("#mini-title")?.textContent).toBe("Mock Track One");
    expect(document.querySelector("#mini-player")?.hasAttribute("hidden")).toBe(false);
  });

  test("home keeps compact Spotify start and login status without a hero", () => {
    const stopped = setup(
      {
        available: false,
        connection: "disconnected",
        playback: "stopped",
        playing: false,
        capabilities: { play: false, pause: false, next: false, previous: false, seek: false, volume: false, repeat: false },
        track: {},
        lifecycle: { state: "stopped", idleTimeoutMs: 1_800_000 },
      },
      "home",
    );
    // A stale stored lifecycle status must not hide the current Start action.
    const startHome = vi.spyOn(stopped, "startSpotifyForHome").mockResolvedValue();
    stopped.homeStatus = { text: "Sign in to Spotify to load your library.", tone: "info" };
    stopped.notify();
    const stoppedView = render(<App store={stopped} autoStart={false} />);

    const status = document.querySelector("#home-status")!;
    expect(status.hasAttribute("hidden")).toBe(false);
    expect(status).toHaveTextContent("Start Spotify to load your music.");
    const startButton = status.querySelector<HTMLButtonElement>("button")!;
    expect(startButton.textContent).toBe("Start Spotify");
    expect(startButton.disabled).toBe(false);
    fireEvent.click(startButton);
    expect(startHome).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".spotlight")).toBeNull();
    stoppedView.unmount();

    const busy = setup(
      {
        available: false,
        connection: "disconnected",
        playback: "stopped",
        playing: false,
        capabilities: { play: false, pause: false, next: false, previous: false, seek: false, volume: false, repeat: false },
        track: {},
        lifecycle: { state: "stopped", idleTimeoutMs: 1_800_000 },
      },
      "home",
    );
    busy.homeStatus = null;
    busy.lifecycleBusy = true;
    busy.notify();
    const busyView = render(<App store={busy} autoStart={false} />);
    expect(document.querySelector<HTMLButtonElement>("#home-status button")?.disabled).toBe(true);
    busyView.unmount();

    const ready = setup({}, "home");
    ready.homeStatus = {
      text: "Start Spotify to load your music.",
      tone: "info",
      actions: [{ label: "Start Spotify", run: () => undefined }],
    };
    ready.notify();
    const readyView = render(<App store={ready} autoStart={false} />);
    expect(document.querySelector("#home-status")?.hasAttribute("hidden")).toBe(true);
    expect(document.querySelector("#view-home")?.textContent).not.toContain("Start Spotify to load your music.");
    readyView.unmount();

    const login = setup(
      {
        playback: "login_required",
        playing: false,
        capabilities: { play: false, pause: false, next: false, previous: false, seek: false, volume: false, repeat: false },
        track: {},
        lifecycle: { state: "ready", idleTimeoutMs: 1_800_000 },
      },
      "home",
    );
    login.homeStatus = { text: "Home failed: offline", tone: "error" };
    login.notify();
    render(<App store={login} autoStart={false} />);

    const loginStatus = document.querySelector("#home-status")!;
    expect(loginStatus.hasAttribute("hidden")).toBe(false);
    expect(loginStatus).toHaveTextContent("Sign in to Spotify to load your library.");
    expect(document.querySelector("#login-overlay")?.hasAttribute("hidden")).toBe(false);
  });

  test("library tabs, filtering and playlist playback keep the existing contracts", async () => {
    const store = setup({}, "library");
    store.libraryCache = {
      available: true,
      liked: [
        { uri: "spotify:track:1", name: "Discovery Track A", artists: ["Mock Ensemble"], album: "Fixture Album" },
        { uri: "spotify:track:2", name: "Discovery Track B", artists: ["Another Fixture"], album: "Fixture Album Two" },
      ],
      playlists: [
        { uri: "spotify:playlist:1", name: "Fixture Playlist One", owner: "You", tracks: 12 },
        { uri: "spotify:playlist:2", name: "Fixture Playlist Two", owner: "You", tracks: 4 },
      ],
    };
    store.setLibraryTab("liked");
    render(<App store={store} autoStart={false} />);

    const liked = document.querySelector<HTMLButtonElement>("#library-liked")!;
    const playlists = document.querySelector<HTMLButtonElement>("#library-playlists")!;
    expect(liked.getAttribute("aria-selected")).toBe("true");
    expect(playlists.getAttribute("aria-selected")).toBe("false");
    expect(document.querySelectorAll("#library-list .row-title")).toHaveLength(2);

    fireEvent.click(playlists);
    await waitFor(() => expect(playlists.getAttribute("aria-selected")).toBe("true"));
    expect(document.querySelectorAll("#library-list .media-card .card-title")).toHaveLength(2);
    expect(document.querySelector("#library-filter")?.getAttribute("placeholder")).toBe("Find a playlist");

    const filter = document.querySelector<HTMLInputElement>("#library-filter")!;
    fireEvent.change(filter, { target: { value: "two" } });
    expect(document.querySelectorAll("#library-list .media-card .card-title")).toHaveLength(1);
    expect(screen.getByText("Fixture Playlist Two")).toBeInTheDocument();

    fireEvent.click(document.querySelector("#filter-clear")!);
    expect(filter.value).toBe("");
  });

  test("login required hides the mini player and exposes the QR panel", async () => {
    const store = setup(
      {
        playback: "login_required",
        playing: false,
        capabilities: { play: false, pause: false, next: false, previous: false, seek: false, volume: false, repeat: false },
        track: { title: "Stale Track Title", trackId: "stale" },
      },
      "home",
    );
    render(<App store={store} autoStart={false} />);

    const overlay = document.querySelector("#login-overlay")!;
    expect(overlay.hasAttribute("hidden")).toBe(false);
    expect(document.querySelector("#login-panel")?.hasAttribute("hidden")).toBe(false);
    expect(document.querySelector("#mini-player")?.hasAttribute("hidden")).toBe(true);
    fireEvent.click(document.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#lifecycle-text")?.textContent).toBe("Login required"));
    expect(document.querySelector("#lifecycle-hint")?.textContent).toContain("not signed in");
    expect(document.querySelector("#track-title")?.textContent).toBe("Login required");
  });

  test("unavailable state disables transport controls and surfaces the status color state", async () => {
    const store = setup(
      {
        available: false,
        connection: "disconnected",
        playback: "unavailable",
        capabilities: { play: false, pause: false, next: false, previous: false, seek: false, volume: false, repeat: false },
        track: {},
      },
      "player",
    );
    render(<App store={store} autoStart={false} />);

    expect(document.querySelector("#track-title")?.textContent).toBe("Spotify unavailable");
    expect(document.querySelector("#track-artist")?.textContent).toBe("Start Spotify to control playback");
    fireEvent.click(document.querySelector("#player-menu")!);
    await waitFor(() => expect(document.querySelector("#connection-text")?.textContent).toBe("Spotify unavailable"));
    for (const selector of ["#playpause", "#previous", "#next", "#repeat", "#mute", "#seek", "#volume"]) {
      expect(document.querySelector<HTMLButtonElement | HTMLInputElement>(selector)?.disabled).toBe(true);
    }
    expect(document.querySelector("#seek")?.getAttribute("aria-valuetext")).toBeTruthy();
  });
});

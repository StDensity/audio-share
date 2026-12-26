import { describe, expect, test } from "vitest";
import {
  DEFAULT_SEARCH_EMPTY,
  connectionForPlayback,
  derivePlayback,
  discoveryErrorText,
  durationOf,
  filterLibrary,
  formatTime,
  lifecycleLabel,
  mediaCardMeta,
  playlistMeta,
  resolvePlayback,
  searchSections,
  trackDisplay,
  trackKeyOf,
} from "./playback";
import type { StatePayload } from "../types";

const caps = { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true };

describe("playback parity helpers", () => {
  test("derivePlayback follows lifecycle and capability fallbacks", () => {
    expect(derivePlayback({ available: true, playing: true })).toBe("playing");
    expect(derivePlayback({ available: false, playing: false }, { state: "stopped" })).toBe("stopped");
    expect(derivePlayback({ available: true, connection: "connected" }, { state: "starting" })).toBe("starting");
    expect(derivePlayback({ available: false }, { state: "unavailable" })).toBe("unavailable");
    expect(
      derivePlayback({
        available: true,
        playing: false,
        stopped: true,
        capabilities: {},
      }),
    ).toBe("login_required");
    expect(
      derivePlayback({
        available: true,
        playing: false,
        stopped: true,
        capabilities: {},
        sessionAuthenticated: true,
        track: { title: "" },
      }),
    ).toBe("ready");
    expect(
      derivePlayback(
        {
          available: true,
          playing: false,
          capabilities: caps,
          track: { title: "Song", trackId: "id" },
        },
      ),
    ).toBe("idle");
  });

  test("resolvePlayback prefers an authoritative server value", () => {
    expect(resolvePlayback({ available: true, playing: true, playback: "idle" })).toBe("idle");
    expect(resolvePlayback({ available: true, playing: true })).toBe("playing");
  });

  test("trackDisplay mirrors each lifecycle state", () => {
    expect(trackDisplay("login_required", { title: "Stale" }).title).toBe("Login required");
    expect(trackDisplay("stopped", {}).artist).toContain("Start Spotify");
    expect(trackDisplay("starting", {}).title).toContain("starting");
    expect(trackDisplay("unavailable", {}).title).toBe("Spotify unavailable");
    expect(trackDisplay("ready", {}).title).toBe("Nothing playing");
    const playing = trackDisplay("playing", { title: "Track", artist: "Artist", album: "Album" });
    expect(playing).toEqual({ title: "Track", artist: "Artist", album: "Album" });
    expect(trackDisplay("playing", { title: "Same", album: "Same" }).album).toBe("");
  });

  test("lifecycle labels and connection states stay stable", () => {
    expect(lifecycleLabel("playing")).toBe("Playback active");
    expect(lifecycleLabel("login_required")).toBe("Login required");
    const data: StatePayload = { available: true, connection: "connected" };
    expect(connectionForPlayback(data, "playing")).toEqual({
      kind: "connected",
      label: "Connected to Spotify",
    });
    expect(connectionForPlayback({ available: false }, "unavailable").label).toBe("Spotify unavailable");
    expect(connectionForPlayback(data, "login_required").kind).toBe("stale");
  });

  test("time, duration and track key formatting", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(65_000)).toBe("1:05");
    expect(formatTime(3_665_000)).toBe("1:01:05");
    expect(formatTime(-4)).toBe("0:00");
    expect(durationOf({ track: { durationMs: 200_000 } })).toBe(200_000);
    expect(trackKeyOf({ trackId: "abc" })).toBe("abc");
    expect(trackKeyOf(undefined, { trackKey: "server-key", track: { trackId: "abc" } })).toBe("server-key");
  });

  test("discovery error text maps HTTP states and aborts", () => {
    expect(discoveryErrorText({ status: 429, retryAfter: 2 }, "Search")).toBe(
      "Too many requests. Try again in 2s.",
    );
    expect(discoveryErrorText({ status: 503 }, "Home")).toBe(
      "Discovery is unavailable. Basic playback still works.",
    );
    expect(discoveryErrorText({ status: 504 }, "Queue")).toBe("Discovery timed out. Try again.");
    expect(discoveryErrorText({ status: 409 }, "Playlist")).toBe("Spotify did not accept that item.");
    expect(discoveryErrorText({ name: "AbortError" }, "Search")).toBe("");
    expect(discoveryErrorText({ status: 500, message: "boom" }, "Library")).toBe(
      "Library failed: boom",
    );
  });

  test("library filtering and card metadata", () => {
    const data = {
      liked: [
        { name: "Alpha", artists: ["One"], album: "First" },
        { name: "Beta", artists: ["Two"], album: "Second" },
      ],
      playlists: [{ name: "Road Trip", owner: "You", tracks: 12 }],
    };
    expect(filterLibrary("liked", data, "")).toHaveLength(2);
    expect(filterLibrary("liked", data, "two").map((item) => item.name)).toEqual(["Beta"]);
    expect(filterLibrary("playlists", data, "road").map((item) => item.name)).toEqual(["Road Trip"]);
    expect(mediaCardMeta({ name: "Album", artists: ["A", "B"] }, "album")).toBe("A, B");
    expect(playlistMeta({ name: "List", owner: "You" }, 1)).toBe("You \u00b7 1 track");
    expect(playlistMeta({ name: "List" }, 0)).toBe("Playlist");
  });

  test("search section grouping preserves the four groups and empty copy", () => {
    const sections = searchSections({
      query: "x",
      tracks: [{ name: "T" }],
      artists: [{ name: "A" }],
      albums: [{ name: "B" }],
      playlists: [{ name: "P" }],
    });
    expect(sections.map((section) => section.title)).toEqual(["Tracks", "Artists", "Albums", "Playlists"]);
    expect(searchSections(null)).toEqual([]);
    expect(DEFAULT_SEARCH_EMPTY).toBe("Search for a song, artist, album or playlist.");
  });
});

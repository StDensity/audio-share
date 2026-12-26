import { describe, expect, test, vi } from "vitest";
import { resolveHomeStatus, type HomeStatusInput } from "./homeStatus";

function input(overrides: Partial<HomeStatusInput> = {}): HomeStatusInput {
  return {
    playback: "ready",
    lifecycle: "ready",
    loginRequired: false,
    pending: false,
    lifecycleBusy: false,
    refreshing: false,
    stored: null,
    startSpotifyForHome: vi.fn(),
    ...overrides,
  };
}

describe("resolveHomeStatus", () => {
  test("authoritative stopped/failed lifecycle overrides stale stored statuses", () => {
    const start = vi.fn();
    const staleLogin = input({
      lifecycle: "stopped",
      playback: "stopped",
      stored: { text: "Sign in to Spotify to load your library.", tone: "info" },
      startSpotifyForHome: start,
    });
    const resolved = resolveHomeStatus(staleLogin);
    expect(resolved?.text).toBe("Start Spotify to load your music.");
    expect(resolved?.actions).toHaveLength(1);
    expect(resolved?.actions?.[0].label).toBe("Start Spotify");
    expect(resolved?.actions?.[0].disabled).toBe(false);
    resolved?.actions?.[0].run();
    expect(start).toHaveBeenCalledTimes(1);

    const failed = resolveHomeStatus(input({
      lifecycle: "failed",
      playback: "failed",
      stored: { text: "Discovery failed.", tone: "error" },
    }));
    expect(failed?.text).toBe("Start Spotify to load your music.");
  });

  test("start action honors pending and lifecycle busy guards", () => {
    expect(resolveHomeStatus(input({
      lifecycle: "stopped",
      pending: true,
    }))?.actions?.[0].disabled).toBe(true);
    expect(resolveHomeStatus(input({
      lifecycle: "failed",
      lifecycleBusy: true,
    }))?.actions?.[0].disabled).toBe(true);
  });

  test("stale lifecycle statuses and Start actions do not survive a ready lifecycle", () => {
    const staleStart = resolveHomeStatus(input({
      stored: {
        text: "Start Spotify to load your music.",
        tone: "info",
        actions: [{ label: "Start Spotify", run: vi.fn() }],
      },
    }));
    expect(staleStart).toBeNull();

    const staleLogin = resolveHomeStatus(input({
      stored: { text: "Sign in to Spotify to load your library.", tone: "info" },
    }));
    expect(staleLogin).toBeNull();

    const staleStarting = resolveHomeStatus(input({
      stored: { text: "Spotify is starting\u2026", tone: "info" },
    }));
    expect(staleStarting).toBeNull();

    const staleErrorAction = resolveHomeStatus(input({
      stored: {
        text: "Home failed: offline",
        tone: "error",
        actions: [
          { label: "Retry", run: vi.fn() },
          { label: "Start Spotify", run: vi.fn() },
        ],
      },
    }));
    expect(staleErrorAction?.text).toBe("Home failed: offline");
    expect(staleErrorAction?.actions?.map((action) => action.label)).toEqual(["Retry"]);
  });

  test("login required overrides stale stored errors and exposes the login state", () => {
    const resolved = resolveHomeStatus(input({
      playback: "login_required",
      loginRequired: true,
      stored: {
        text: "Home failed: offline",
        tone: "error",
        actions: [{ label: "Retry", run: vi.fn() }],
      },
    }));
    expect(resolved).toEqual({
      text: "Sign in to Spotify to load your library.",
      tone: "info",
    });
  });

  test("starting and stopping states override stored statuses", () => {
    expect(resolveHomeStatus(input({
      lifecycle: "starting",
      playback: "starting",
      stored: { text: "Home failed: offline", tone: "error" },
    }))?.text).toBe("Spotify is starting\u2026");
    expect(resolveHomeStatus(input({
      lifecycle: "stopping",
      playback: "stopping",
      stored: { text: "Home failed: offline", tone: "error" },
    }))?.text).toBe("Spotify is stopping\u2026");
  });

  test("current discovery errors with Retry remain visible while ready", () => {
    const retry = vi.fn();
    const resolved = resolveHomeStatus(input({
      stored: {
        text: "Discovery is unavailable. Basic playback still works.",
        tone: "error",
        actions: [{ label: "Retry", run: retry }],
      },
    }));
    expect(resolved?.text).toContain("Discovery is unavailable");
    expect(resolved?.actions?.map((action) => action.label)).toEqual(["Retry"]);
    resolved?.actions?.[0].run();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

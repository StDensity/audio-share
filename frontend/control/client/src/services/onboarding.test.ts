import { describe, expect, test } from "vitest";
import { buildOnboardingSteps, type OnboardingInput } from "./onboarding";
import type { SessionInfo, StatePayload } from "../types";
import { formatPairingCode, pairingHost, pairingQrDataUrl } from "./qr";

function state(overrides: StatePayload = {}): StatePayload {
  return {
    available: true,
    connection: "connected",
    playing: false,
    playback: "idle",
    capabilities: { play: true, pause: true, next: true, previous: true, seek: true, volume: true, repeat: true },
    lifecycle: { state: "ready" },
    sessionAuthenticated: false,
    ...overrides,
  };
}

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "primary-session",
    role: "primary",
    label: "Browser session",
    capabilities: {
      playback: true,
      pairing: true,
      sessions: true,
      desktop: true,
      loginQr: true,
      lifecycleStart: true,
      lifecycleStop: true,
    },
    ...overrides,
  };
}

function input(overrides: Partial<OnboardingInput> = {}): OnboardingInput {
  return {
    session: session(),
    state: state(),
    playback: "idle",
    lifecycleState: "ready",
    loginRequired: false,
    health: { status: "ok", ffmpeg: "ok" },
    healthBusy: false,
    healthError: "",
    playingLocally: false,
    audioStateText: "Tap play to start audio",
    activeTransportLabel: "HTTP",
    desktopBlocked: false,
    pairedSession: null,
    ...overrides,
  };
}

function step(overrides: Partial<OnboardingInput>, id: string) {
  const found = buildOnboardingSteps(input(overrides)).find((item) => item.id === id);
  if (!found) throw new Error(`missing step ${id}`);
  return found;
}

describe("onboarding readiness signals", () => {
  test("does not fake Spotify sign-in when the bridge is unavailable", () => {
    expect(step({}, "spotify")).toMatchObject({
      state: "ready",
      status: "Spotify player ready",
    });
    expect(step({}, "spotify").detail).toContain("not reported");
    expect(step({ state: state({ sessionAuthenticated: true }) }, "spotify")).toMatchObject({
      state: "ready",
      status: "Spotify signed in",
    });
  });

  test("asks for Spotify sign-in and start when the player is not ready", () => {
    expect(
      step({ playback: "login_required", loginRequired: true }, "spotify"),
    ).toMatchObject({ state: "action", status: "Sign in to Spotify", action: "refresh-login" });
    expect(
      step(
        {
          state: state({ available: false, connection: "disconnected", lifecycle: { state: "stopped" } }),
          playback: "stopped",
          lifecycleState: "stopped",
        },
        "spotify",
      ),
    ).toMatchObject({ state: "action", status: "Start Spotify", action: "start-spotify" });
    expect(
      step(
        {
          state: state({ lifecycle: { state: "failed", error: "boom" } }),
          lifecycleState: "failed",
          lifecycleError: "boom",
        },
        "spotify",
      ).detail,
    ).toContain("boom");
  });

  test("Marketplace stays optional and only ready when the temporary viewer is configured and Spotify runs", () => {
    expect(step({}, "marketplace")).toMatchObject({
      optional: true,
      state: "ready",
      action: "open-desktop",
    });
    expect(
      step(
        {
          state: state({ lifecycle: { state: "unavailable" } }),
          lifecycleState: "unavailable",
          desktopBlocked: false,
        },
        "marketplace",
      ),
    ).toMatchObject({ optional: true, state: "unavailable", status: "Not configured" });
    expect(
      step(
        {
          state: state({ lifecycle: { state: "stopped" } }),
          lifecycleState: "stopped",
          desktopBlocked: true,
        },
        "marketplace",
      ).state,
    ).toBe("action");
  });

  test("Android step only reports connected from an actual paired session", () => {
    expect(step({}, "android")).toMatchObject({ state: "action", action: "open-pairing" });
    expect(step({ pairedSession: session({ role: "paired", label: "Pixel" }) }, "android")).toMatchObject({
      state: "ready",
      status: "Android connected",
      detail: "Pixel paired with this server.",
    });
  });

  test("playback check never reports audio playing without a live local audio element", () => {
    expect(step({}, "playback")).toMatchObject({
      state: "action",
      status: "Playback not started in this browser",
      action: "play-here",
    });
    expect(step({ playingLocally: true, activeTransportLabel: "WebRTC" }, "playback")).toMatchObject({
      state: "ready",
      status: "Audio playing in this browser",
    });
    expect(step({ playingLocally: true, activeTransportLabel: "WebRTC" }, "playback").detail).toContain(
      "over WebRTC",
    );
    const playingElsewhere = step({ state: state({ playing: true, playback: "playing" }) }, "playback");
    expect(playingElsewhere.state).toBe("action");
    expect(playingElsewhere.status).toContain("not playing in this browser");
    expect(playingElsewhere.action).toBeUndefined();
  });

  test("health failures are surfaced instead of claiming playback is ready", () => {
    expect(
      step({ state: state({ connection: "stale" }) }, "spotify"),
    ).toMatchObject({ state: "pending", status: "Waiting for Spotify connection" });
    expect(
      step({ health: { status: "degraded", ffmpeg: "unavailable" } }, "playback"),
    ).toMatchObject({ state: "action", status: "Server needs attention", action: "check-health" });
    expect(
      step({ health: { status: "degraded", ffmpeg: "unavailable" } }, "playback").detail,
    ).toContain("FFmpeg unavailable");
    expect(step({ health: null }, "playback").action).toBe("check-health");
    expect(step({ healthError: "Server unreachable" }, "playback")).toMatchObject({
      state: "action",
      detail: "Server unreachable",
    });
  });
});

describe("local pairing QR helpers", () => {
  test("formats a 32-character base32 grant in readable groups", () => {
    expect(formatPairingCode("abcdefghijklmnopqrstuvwxyz234567")).toBe("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
    expect(pairingHost("https://control.example:8443")).toBe("control.example:8443");
  });

  test("renders a local image data URL without fetching a QR service", () => {
    const payload = "remoteaudio-pair:v1:eyJvcmlnaW4iOiJodHRwczovL2NvbnRyb2wuZXhhbXBsZSIsImdyYW50IjoiQUFBQSJ9";
    const first = pairingQrDataUrl(payload);
    const second = pairingQrDataUrl(`${payload}x`);
    expect(first).toMatch(/^data:image\/gif;base64,/);
    expect(second).not.toBe(first);
  });
});

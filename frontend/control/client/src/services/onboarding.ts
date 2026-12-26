import type { ServerHealth, SessionInfo, StatePayload } from "../types";

export type OnboardingAction =
  | "start-spotify"
  | "refresh-login"
  | "open-desktop"
  | "open-pairing"
  | "play-here"
  | "check-health"
  | "refresh-state";

export type OnboardingStepState = "ready" | "action" | "pending" | "unavailable";

export interface OnboardingStep {
  id: "spotify" | "marketplace" | "android" | "playback";
  title: string;
  optional: boolean;
  state: OnboardingStepState;
  status: string;
  detail: string;
  action?: OnboardingAction;
  actionLabel?: string;
}

export interface OnboardingInput {
  session: SessionInfo | null;
  state: StatePayload | null;
  playback: string;
  lifecycleState: string;
  lifecycleError?: string;
  loginRequired: boolean;
  health: ServerHealth | null;
  healthBusy: boolean;
  healthError: string;
  playingLocally: boolean;
  audioStateText: string;
  activeTransportLabel?: string;
  desktopBlocked: boolean;
  pairedSession?: SessionInfo | null;
}

function spotifyStep(input: OnboardingInput): OnboardingStep {
  const base = { id: "spotify" as const, title: "Spotify", optional: false };
  const lifecycle = input.lifecycleState;
  const playback = input.playback;
  if (!input.state) {
    return {
      ...base,
      state: "pending",
      status: "Waiting for server state",
      detail: "Connecting to the control service.",
    };
  }
  if (input.loginRequired || playback === "login_required") {
    return {
      ...base,
      state: "action",
      status: "Sign in to Spotify",
      detail: "Use the Spotify login code in the sign-in panel.",
      action: "refresh-login",
      actionLabel: "Refresh login code",
    };
  }
  if (lifecycle === "starting" || playback === "starting") {
    return {
      ...base,
      state: "pending",
      status: "Starting Spotify\u2026",
      detail: "Waiting for Spotify to become ready.",
    };
  }
  if (lifecycle === "stopping" || playback === "stopping") {
    return {
      ...base,
      state: "pending",
      status: "Stopping Spotify\u2026",
      detail: "Wait for Spotify to finish stopping.",
    };
  }
  if (lifecycle === "stopped" || lifecycle === "failed" || playback === "stopped" || playback === "failed") {
    const failed = lifecycle === "failed" || playback === "failed";
    const error = (input.lifecycleError || "").trim();
    return {
      ...base,
      state: "action",
      status: failed ? "Spotify failed to start" : "Start Spotify",
      detail: failed && error ? `Last error: ${error}` : "Start Spotify before playing or opening Marketplace.",
      action: "start-spotify",
      actionLabel: failed ? "Try starting Spotify" : "Start Spotify",
    };
  }
  if (!input.state.available) {
    return {
      ...base,
      state: "unavailable",
      status: "Spotify unavailable",
      detail: "The control service cannot reach the Spotify player.",
    };
  }
  if (input.state.connection && input.state.connection !== "connected") {
    return {
      ...base,
      state: "pending",
      status: "Waiting for Spotify connection",
      detail: "The player connection is stale or disconnected.",
    };
  }
  if (playback === "unavailable") {
    return {
      ...base,
      state: "unavailable",
      status: "Spotify unavailable",
      detail: "The control service cannot reach the Spotify player.",
    };
  }
  if (input.state.sessionAuthenticated === true) {
    return {
      ...base,
      state: "ready",
      status: "Spotify signed in",
      detail: "The server confirmed an authenticated Spotify session.",
    };
  }
  if (playback === "ready" || playback === "idle" || playback === "playing" || playback === "paused") {
    return {
      ...base,
      state: "ready",
      status: "Spotify player ready",
      detail: "Playback is controllable. Account sign-in is not reported in this mode.",
    };
  }
  return {
    ...base,
    state: "pending",
    status: "Checking Spotify\u2026",
    detail: "Waiting for an authoritative player state.",
  };
}

function marketplaceStep(input: OnboardingInput): OnboardingStep {
  const base = { id: "marketplace" as const, title: "Marketplace", optional: true };
  const lifecycle = input.lifecycleState;
  if (!input.session?.capabilities?.desktop) {
    return {
      ...base,
      state: "unavailable",
      status: "Not available for this session",
      detail: "The temporary Spotify desktop requires the primary control session.",
    };
  }
  if (!input.state) {
    return {
      ...base,
      state: "pending",
      status: "Waiting for Spotify",
      detail: "Optional: the temporary desktop opens once Spotify is running.",
    };
  }
  if (lifecycle === "unavailable") {
    return {
      ...base,
      state: "unavailable",
      status: "Not configured",
      detail: "This server does not provide the temporary desktop viewer.",
    };
  }
  if (lifecycle === "stopped" || lifecycle === "failed") {
    return {
      ...base,
      state: "action",
      status: "Start Spotify first",
      detail: "Optional: the temporary desktop needs the Spotify client running.",
      action: "start-spotify",
      actionLabel: "Start Spotify",
    };
  }
  if (lifecycle === "starting" || lifecycle === "stopping") {
    return {
      ...base,
      state: "pending",
      status: "Waiting for Spotify",
      detail: "Optional: the temporary desktop opens once Spotify is ready.",
    };
  }
  if (lifecycle === "ready" && !input.desktopBlocked) {
    return {
      ...base,
      state: "ready",
      status: "Available",
      detail: "Optional: open the temporary Spotify desktop to manage Marketplace extensions.",
      action: "open-desktop",
      actionLabel: "Open Marketplace",
    };
  }
  return {
    ...base,
    state: "pending",
    status: "Waiting for Spotify",
    detail: "Optional: the temporary desktop opens once Spotify is ready.",
  };
}

function androidStep(input: OnboardingInput): OnboardingStep {
  const base = { id: "android" as const, title: "Android", optional: false };
  if (input.pairedSession) {
    const label = input.pairedSession.label || "Android device";
    return {
      ...base,
      state: "ready",
      status: "Android connected",
      detail: `${label} paired with this server.`,
      action: "open-pairing",
      actionLabel: "Pair another device",
    };
  }
  return {
    ...base,
    state: "action",
    status: "Connect Android",
    detail: "Scan a one-time QR code from the Android app. HTTPS and a manual code fallback are supported.",
    action: "open-pairing",
    actionLabel: "Show pairing code",
  };
}

function playbackStep(input: OnboardingInput): OnboardingStep {
  const base = { id: "playback" as const, title: "Playback", optional: false };
  const healthOk = Boolean(input.health && input.health.status === "ok" && input.health.ffmpeg === "ok");
  if (input.healthBusy) {
    return {
      ...base,
      state: "pending",
      status: "Checking server\u2026",
      detail: "Verifying server health and FFmpeg.",
    };
  }
  if (input.healthError) {
    return {
      ...base,
      state: "action",
      status: "Server check failed",
      detail: input.healthError,
      action: "check-health",
      actionLabel: "Retry check",
    };
  }
  if (!input.health) {
    return {
      ...base,
      state: "pending",
      status: "Server not checked",
      detail: "Run a server health check to verify the stream encoder.",
      action: "check-health",
      actionLabel: "Check server",
    };
  }
  if (!healthOk) {
    const serverStatus = input.health.status || "unknown";
    const ffmpegStatus = input.health.ffmpeg || "unknown";
    return {
      ...base,
      state: "action",
      status: "Server needs attention",
      detail: `Server ${serverStatus} \u00b7 FFmpeg ${ffmpegStatus}`,
      action: "check-health",
      actionLabel: "Check again",
    };
  }
  if (input.loginRequired || input.playback === "login_required") {
    return {
      ...base,
      state: "pending",
      status: "Waiting for Spotify sign-in",
      detail: "Sign in to Spotify before testing playback.",
    };
  }
  if (!input.state) {
    return {
      ...base,
      state: "pending",
      status: "Waiting for player state",
      detail: "Connecting to the control service.",
    };
  }
  if (input.playingLocally) {
    const transport = input.activeTransportLabel ? ` over ${input.activeTransportLabel}` : "";
    return {
      ...base,
      state: "ready",
      status: "Audio playing in this browser",
      detail: `Live audio is playing here${transport}.`,
    };
  }
  if (input.state.playing === true) {
    return {
      ...base,
      state: "action",
      status: "Audio is not playing in this browser",
      detail: "Playback is active on the server, but live audio has not been attached to this browser.",
    };
  }
  const lifecycle = input.lifecycleState;
  const playback = input.playback;
  const waitingForSpotify =
    lifecycle === "stopped" ||
    lifecycle === "failed" ||
    lifecycle === "starting" ||
    lifecycle === "stopping" ||
    playback === "stopped" ||
    playback === "failed" ||
    playback === "starting" ||
    playback === "stopping";
  if (waitingForSpotify) {
    return {
      ...base,
      state: "pending",
      status: "Waiting for Spotify",
      detail: "The playback check runs once Spotify is ready.",
    };
  }
  if (!input.state.available) {
    return {
      ...base,
      state: "unavailable",
      status: "Player unavailable",
      detail: "The control service cannot reach the Spotify player.",
    };
  }
  if (input.state.connection && input.state.connection !== "connected") {
    return {
      ...base,
      state: "pending",
      status: "Waiting for Spotify connection",
      detail: "The player connection is stale or disconnected.",
    };
  }
  if (playback === "unavailable") {
    return {
      ...base,
      state: "unavailable",
      status: "Player unavailable",
      detail: "The control service cannot reach the Spotify player.",
    };
  }
  const canPlay =
    input.state.available === true &&
    input.state.connection === "connected" &&
    input.state.capabilities?.play === true &&
    playback !== "login_required";
  const audioDetail = (input.audioStateText || "").trim();
  return {
    ...base,
    state: "action",
    status: "Playback not started in this browser",
    detail: audioDetail ? `Press Play here to test audio output. ${audioDetail}` : "Press Play here to test audio output.",
    action: canPlay ? "play-here" : undefined,
    actionLabel: canPlay ? "Play here" : undefined,
  };
}

export function buildOnboardingSteps(input: OnboardingInput): OnboardingStep[] {
  return [spotifyStep(input), marketplaceStep(input), androidStep(input), playbackStep(input)];
}

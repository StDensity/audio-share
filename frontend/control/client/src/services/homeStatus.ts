import type { StatusState } from "../types";
import { refreshAwareStatus } from "./playback";

export interface HomeStatusInput {
  playback: string;
  lifecycle: string;
  loginRequired: boolean;
  pending: boolean;
  lifecycleBusy: boolean;
  refreshing: boolean;
  stored: StatusState | null;
  startSpotifyForHome: () => void;
}

const STALE_LIFECYCLE_STATUS =
  /^(Start Spotify to load|Sign in to Spotify to load|Spotify is starting|Spotify is stopping)/;

function lifecycleCanStart(lifecycle: string, playback: string): boolean {
  if (lifecycle === "stopped" || lifecycle === "failed") return true;
  return lifecycle === "unavailable" && (playback === "stopped" || playback === "failed");
}

/**
 * Resolve the compact Home status from authoritative playback/lifecycle state.
 * Stored discovery statuses are only a fallback for ready/unavailable playback,
 * so stale lifecycle text or actions can never hide a current Start/login state.
 */
export function resolveHomeStatus(input: HomeStatusInput): StatusState | null {
  if (input.loginRequired) {
    return { text: "Sign in to Spotify to load your library.", tone: "info" };
  }
  if (input.lifecycle === "starting" || input.playback === "starting") {
    return { text: "Spotify is starting\u2026", tone: "info" };
  }
  if (input.lifecycle === "stopping" || input.playback === "stopping") {
    return { text: "Spotify is stopping\u2026", tone: "info" };
  }
  if (lifecycleCanStart(input.lifecycle, input.playback)) {
    return {
      text: "Start Spotify to load your music.",
      tone: "info",
      actions: [
        {
          label: "Start Spotify",
          disabled: input.pending || input.lifecycleBusy,
          run: input.startSpotifyForHome,
        },
      ],
    };
  }

  const stored = refreshAwareStatus(input.stored, input.refreshing);
  if (!stored || STALE_LIFECYCLE_STATUS.test(stored.text)) return null;
  const actions = stored.actions?.filter((action) => action.label !== "Start Spotify");
  return {
    ...stored,
    actions: actions && actions.length > 0 ? actions : undefined,
  };
}

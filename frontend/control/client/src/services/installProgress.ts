import type { InstallState } from "../types";

export interface InstallProgressInfo {
  state: InstallState;
  label: string;
  detail: string;
  step: number;
  total: number;
  active: boolean;
  failed: boolean;
}

export const INSTALL_PROGRESS_TOTAL = 6;

const INSTALL_PROGRESS: Record<InstallState, { label: string; detail: string; step: number }> = {
  preparing: {
    label: "Preparing first-run setup",
    detail: "Preparing the shared runtime and checking required components.",
    step: 1,
  },
  spotify: {
    label: "Starting Spotify",
    detail: "Launching Spotify Desktop inside the container.",
    step: 2,
  },
  spicetify: {
    label: "Installing Spicetify",
    detail: "Preparing the Spicetify theme and runtime.",
    step: 3,
  },
  marketplace: {
    label: "Installing Marketplace",
    detail: "Setting up the Spicetify Marketplace extension.",
    step: 4,
  },
  configuring: {
    label: "Finishing configuration",
    detail: "Waiting for Spotify and the control service to become ready.",
    step: 5,
  },
  ready: {
    label: "Ready",
    detail: "First-run setup is complete.",
    step: 6,
  },
  failed: {
    label: "Setup failed",
    detail: "First-run setup did not complete. Check the container logs, then restart the stack.",
    step: 0,
  },
};

const VALID_STATES = new Set<string>(Object.keys(INSTALL_PROGRESS));

export function parseInstallState(raw: unknown): InstallState | "" {
  if (typeof raw !== "string") return "";
  const state = raw.trim();
  return VALID_STATES.has(state) ? (state as InstallState) : "";
}

export function installProgressInfo(state: unknown): InstallProgressInfo | null {
  const parsed = parseInstallState(state);
  if (!parsed) return null;
  const meta = INSTALL_PROGRESS[parsed];
  return {
    state: parsed,
    label: meta.label,
    detail: meta.detail,
    step: meta.step,
    total: INSTALL_PROGRESS_TOTAL,
    active: parsed !== "ready" && parsed !== "failed",
    failed: parsed === "failed",
  };
}

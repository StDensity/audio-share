import type { UpdateState, UpdateStatus } from "../types";

export const RELEASE_COMPOSE_COMMAND = "docker compose up -d --pull always";
export const SOURCE_CHECKOUT_COMMAND = "git pull && docker compose up -d --build";

const UPDATE_STATES: ReadonlySet<string> = new Set([
  "disabled",
  "unknown",
  "update_available",
  "up_to_date",
  "no_release",
  "error",
]);

const STABLE_VERSION_RE = /^v?\d+\.\d+\.\d+$/;
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/;
const RELEASE_URL_BASE = "https://github.com/StDensity/audio-share/releases";

function optionalText(value: unknown, max = 300): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

export function formatVersionLabel(version: string | undefined): string {
  const trimmed = (version || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("v")) return trimmed;
  if (/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(trimmed)) return `v${trimmed}`;
  return trimmed;
}

export function isStableVersion(version: string | undefined): boolean {
  return STABLE_VERSION_RE.test((version || "").trim());
}

/**
 * Defensively normalise the update payload and only retain canonical GitHub
 * release/asset URLs for the repository. Unknown states are ignored so older
 * servers or malformed responses never show a false update claim.
 */
export function sanitizeUpdateStatus(raw: unknown): UpdateStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const rawState = typeof value.state === "string" ? value.state.trim() : "";
  if (!UPDATE_STATES.has(rawState)) return null;

  let state = rawState as UpdateState;
  const currentVersion = optionalText(value.currentVersion, 64);
  const latestVersion = optionalText(value.latestVersion, 64);
  const status: UpdateStatus = {
    enabled: value.enabled === true,
    state,
    currentVersion,
    latestVersion,
    checkedAt: optionalText(value.checkedAt, 64),
    error: optionalText(value.error, 200),
    installMethod: optionalText(value.installMethod, 32),
    updateHint: optionalText(value.updateHint, 320),
  };

  if (latestVersion && RELEASE_TAG_RE.test(latestVersion)) {
    const expectedRelease = `${RELEASE_URL_BASE}/tag/${latestVersion}`;
    if (value.releaseUrl === expectedRelease) status.releaseUrl = expectedRelease;
    const expectedApkName = `Audio-Share-${latestVersion}.apk`;
    const expectedApkUrl = `${RELEASE_URL_BASE}/download/${latestVersion}/${expectedApkName}`;
    if (value.apkName === expectedApkName && value.apkUrl === expectedApkUrl) {
      status.apkName = expectedApkName;
      status.apkUrl = expectedApkUrl;
    }
  }
  if (status.installMethod !== "release-compose" && status.installMethod !== "source-checkout") {
    status.installMethod = undefined;
  }
  if (typeof value.updateCommand === "string") {
    const command = value.updateCommand.trim();
    if (command === RELEASE_COMPOSE_COMMAND || command === SOURCE_CHECKOUT_COMMAND) {
      status.updateCommand = command;
    }
  }

  if (state === "update_available" && (!latestVersion || !RELEASE_TAG_RE.test(latestVersion))) {
    state = "error";
    status.state = state;
    status.error = "Update service returned an invalid release version.";
    status.releaseUrl = undefined;
    status.apkName = undefined;
    status.apkUrl = undefined;
  }
  return status;
}

export function updateAvailable(status: UpdateStatus | null): boolean {
  return Boolean(status && status.enabled !== false && status.state === "update_available");
}

export function updateStatusText(status: UpdateStatus | null, loading = false, error = ""): string {
  if (error) return error;
  if (!status) return loading ? "Checking for updates\u2026" : "Update status is not available.";
  switch (status.state) {
    case "disabled":
      return "Automatic update checks are turned off on this server.";
    case "unknown":
      return "This build does not report a stable release version, so update checks are unavailable.";
    case "update_available":
      return `Update available: ${formatVersionLabel(status.latestVersion) || "new release"}.`;
    case "up_to_date":
      return status.latestVersion
        ? `Server is up to date (${formatVersionLabel(status.latestVersion)}).`
        : "Server is up to date.";
    case "no_release":
      return "No published release was found on GitHub.";
    case "error":
      return status.error || "Could not check for updates.";
    default:
      return "Update status is not available.";
  }
}

export interface UpdateCommandDetails {
  method: "release-compose" | "source-checkout";
  label: string;
  command: string;
  hint: string;
}

export function updateCommandDetails(status: UpdateStatus | null): UpdateCommandDetails {
  const source =
    status?.installMethod === "source-checkout" ||
    (status?.installMethod !== "release-compose" &&
      Boolean(status?.currentVersion) &&
      !isStableVersion(status?.currentVersion));
  if (source) {
    return {
      method: "source-checkout",
      label: "Source checkout",
      command: SOURCE_CHECKOUT_COMMAND,
      hint:
        status?.updateHint ||
        "This build does not report a stable release version. In a source checkout, pull the latest source and rebuild the local images.",
    };
  }
  return {
    method: "release-compose",
    label: "Release Compose",
    command: RELEASE_COMPOSE_COMMAND,
    hint:
      status?.updateHint ||
      "Run this in the folder that contains your release Compose file. It pulls the latest images and keeps your existing data volumes.",
  };
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below when clipboard permission is unavailable.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

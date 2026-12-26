import type { Lease, PendingPause, TransportPreference } from "../types";

export const LISTENER_ID_KEY = "ra_listener_id";
export const INTENT_VERSION_KEY = "ra_intent_version";
export const PENDING_PAUSE_KEY = "ra_pending_pause";
export const LEASE_SESSION_KEY = "ra_listener_lease";
export const RECENT_SEARCHES_KEY = "ra_recent_searches";
export const CACHE_HOME_KEY = "ra_cache_home_v1";
export const CACHE_LIBRARY_KEY = "ra_cache_library_v1";
export const CACHE_HISTORY_KEY = "ra_cache_history_v1";
export const CACHE_QUEUE_KEY = "ra_cache_queue_v1";
export const TRANSPORT_PREFERENCE_KEY = "ra_transport_preference";
/** Legacy boolean WebRTC opt-in. Kept only for one-way migration to the 3-way choice. */
export const WEBRTC_PREFERENCE_KEY = "ra_webrtc_preferred";
export const ONBOARDING_DISMISSED_KEY = "ra_onboarding_dismissed_v1";

type StoreName = "localStorage" | "sessionStorage";

export function storageGet(store: StoreName, key: string): string | null {
  try {
    return window[store].getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(store: StoreName, key: string, value: string): void {
  try {
    window[store].setItem(key, value);
  } catch {
    // Storage can be disabled; the session still works in memory.
  }
}

export function storageRemove(store: StoreName, key: string): void {
  try {
    window[store].removeItem(key);
  } catch {
    // Storage can be disabled.
  }
}

export function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  try {
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
  } catch {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex.slice(0, length);
}

export function loadListenerId(): { listenerId: string; devicePrefix: string } {
  const stored = storageGet("localStorage", LISTENER_ID_KEY) || "";
  let base = /^[A-Za-z0-9_-]{16,40}$/.test(stored) ? stored : randomHex(24);
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(base)) base = randomHex(24);
  storageSet("localStorage", LISTENER_ID_KEY, base);
  // A browser profile may have several tabs. Each tab is a distinct listening
  // session so two tabs cannot rotate each other's generation; the per-tab
  // suffix survives a reload (sessionStorage) and is intentionally not shared
  // across tabs or after the tab closes. Keep the suffix even when a stored
  // profile id is at the maximum length.
  let tab = storageGet("sessionStorage", "ra_listener_tab") || "";
  if (!/^[A-Za-z0-9]{4,12}$/.test(tab)) {
    tab = randomHex(8);
    storageSet("sessionStorage", "ra_listener_tab", tab);
  }
  const prefix = base.slice(0, 39 - tab.length);
  return { listenerId: `${prefix}-${tab}`, devicePrefix: prefix };
}

export function persistLease(lease: Lease | null): void {
  if (!lease) {
    storageRemove("sessionStorage", LEASE_SESSION_KEY);
    return;
  }
  storageSet(
    "sessionStorage",
    LEASE_SESSION_KEY,
    JSON.stringify({
      leaseId: lease.leaseId,
      generation: lease.generation,
      streamPath: lease.streamPath,
      state: lease.state,
      recovery: lease.recovery,
    }),
  );
}

export function restoreLease(): { lease: Lease | null; state: string } {
  const raw = storageGet("sessionStorage", LEASE_SESSION_KEY);
  if (!raw) return { lease: null, state: "none" };
  try {
    const data = JSON.parse(raw) as Partial<Lease> | null;
    if (!data || typeof data.leaseId !== "string" || !data.leaseId) {
      return { lease: null, state: "none" };
    }
    return {
      lease: {
        leaseId: data.leaseId,
        generation: Number(data.generation) || 0,
        streamPath: typeof data.streamPath === "string" ? data.streamPath : "",
        state: data.state || "active",
        recovery: (data.recovery as { windowMs?: number } | null) || null,
      },
      state: data.state || "none",
    };
  } catch {
    storageRemove("sessionStorage", LEASE_SESSION_KEY);
    return { lease: null, state: "none" };
  }
}

export function readIntentVersion(): number {
  const stored = Number(storageGet("localStorage", INTENT_VERSION_KEY));
  return Number.isFinite(stored) && stored > 0 ? Math.floor(stored) : 0;
}

export function persistIntentVersion(version: number): void {
  storageSet("localStorage", INTENT_VERSION_KEY, String(version));
}

export function readPendingPause(): PendingPause | null {
  const raw = storageGet("localStorage", PENDING_PAUSE_KEY);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as { version?: unknown; at?: unknown } | null;
    if (!data || !Number.isFinite(Number(data.version))) return null;
    return { version: Math.floor(Number(data.version)), at: Number(data.at) || 0 };
  } catch {
    return null;
  }
}

export function persistPendingPause(pendingPause: PendingPause | null): void {
  if (pendingPause) {
    storageSet("localStorage", PENDING_PAUSE_KEY, JSON.stringify(pendingPause));
  } else {
    storageRemove("localStorage", PENDING_PAUSE_KEY);
  }
}

export function readLocalVolume(): string {
  return storageGet("localStorage", "ra_local_volume") || "100";
}

export function writeLocalVolume(value: string): void {
  storageSet("localStorage", "ra_local_volume", value);
}

function isTransportPreference(value: string | null): value is TransportPreference {
  return value === "auto" || value === "http" || value === "webrtc";
}

/**
 * Per-browser playback transport preference. Absent storage means Auto
 * (WebRTC first). The legacy boolean opt-in ("1" or "true") maps to explicit
 * WebRTC while HTTP stays explicitly distinct from Auto.
 */
export function readTransportPreference(): TransportPreference {
  const stored = storageGet("localStorage", TRANSPORT_PREFERENCE_KEY);
  if (isTransportPreference(stored)) return stored;
  const legacy = storageGet("localStorage", WEBRTC_PREFERENCE_KEY);
  if (legacy === "1" || legacy === "true") return "webrtc";
  if (isTransportPreference(legacy)) return legacy;
  return "auto";
}

export function writeTransportPreference(value: TransportPreference): void {
  storageSet("localStorage", TRANSPORT_PREFERENCE_KEY, value);
  // Legacy readers only understand "1" as the WebRTC opt-in; remove it for
  // Auto and HTTP instead of writing a value the old toggle cannot read.
  if (value === "webrtc") storageSet("localStorage", WEBRTC_PREFERENCE_KEY, "1");
  else storageRemove("localStorage", WEBRTC_PREFERENCE_KEY);
}

/** Backwards-compatible boolean view: true only for the explicit WebRTC option. */
export function readWebRtcPreferred(): boolean {
  return readTransportPreference() === "webrtc";
}

/** Backwards-compatible boolean writer: true selects explicit WebRTC, false HTTP only. */
export function writeWebRtcPreferred(value: boolean): void {
  writeTransportPreference(value ? "webrtc" : "http");
}

/** Recent searches are plain non-secret UI preferences; cap at six unique entries. */
export function readRecentSearches(): string[] {
  const raw = storageGet("localStorage", RECENT_SEARCHES_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().replace(/\s+/g, " ").slice(0, 120);
      const key = trimmed.toLocaleLowerCase();
      if (!trimmed || seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
      if (result.length >= 6) break;
    }
    return result;
  } catch {
    storageRemove("localStorage", RECENT_SEARCHES_KEY);
    return [];
  }
}

export function writeRecentSearches(list: string[]): void {
  storageSet("localStorage", RECENT_SEARCHES_KEY, JSON.stringify(list.slice(0, 6)));
}

/** Last successful discovery snapshots shown instantly on open and refreshed in the background. */
export function readCachedData<T>(key: string): T | null {
  const raw = storageGet("localStorage", key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    storageRemove("localStorage", key);
    return null;
  }
}

export function writeCachedData(key: string, data: unknown): void {
  if (data === null || data === undefined) {
    storageRemove("localStorage", key);
    return;
  }
  try {
    storageSet("localStorage", key, JSON.stringify(data));
  } catch {
    // Quota or disabled storage: caching is best effort.
  }
}

export function clearDiscoveryCaches(): void {
  storageRemove("localStorage", CACHE_HOME_KEY);
  storageRemove("localStorage", CACHE_LIBRARY_KEY);
  storageRemove("localStorage", CACHE_HISTORY_KEY);
  storageRemove("localStorage", CACHE_QUEUE_KEY);
}

export function readOnboardingDismissed(): boolean {
  return storageGet("localStorage", ONBOARDING_DISMISSED_KEY) === "1";
}

export function writeOnboardingDismissed(dismissed: boolean): void {
  if (dismissed) storageSet("localStorage", ONBOARDING_DISMISSED_KEY, "1");
  else storageRemove("localStorage", ONBOARDING_DISMISSED_KEY);
}

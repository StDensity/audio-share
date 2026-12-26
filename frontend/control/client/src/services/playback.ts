import type {
  DiscoveryAlbum,
  DiscoveryArtist,
  DiscoveryPlaylist,
  DiscoveryTrack,
  LifecycleStatus,
  MediaItem,
  RecommendationItem,
  SearchResults,
  ServerHealth,
  SleepTimerMode,
  StatePayload,
  StatusState,
  StreamInfo,
  Track,
  ViewName,
} from "../types";

export const VIEW_TITLES: Record<ViewName, string> = {
  home: "Home",
  search: "Search",
  library: "Library",
  queue: "Queue",
  settings: "Settings",
  player: "Now Playing",
};

export const INTENT_SOURCE_USER = "user";
export const LOGIN_QR_REFRESH_MS = 5000;
export const LOGIN_QR_RETRY_MS = 10000;
export const LOGIN_REQUIRED_HINT =
  "Spotify is not signed in. Scan the login code or open the official login page.";
export const DEFAULT_SEARCH_EMPTY = "Search for a song, artist, album or playlist.";
export const PLAYLIST_URI_RE = /^spotify:playlist:[A-Za-z0-9]+$/;
const TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]+$/;
const MPRIS_TRACK_PATH_RE = /^\/com\/spotify\/track\/([A-Za-z0-9]{22})$/;

/** Strict Spotify track URI from a track's uri/trackId, or empty when unavailable. */
export function trackUriOf(track?: Track | null): string {
  const item = track || {};
  const uri = typeof item.uri === "string" ? item.uri.trim() : "";
  if (uri && uri.length <= 180 && TRACK_URI_RE.test(uri)) return uri;
  const trackId = typeof item.trackId === "string" ? item.trackId.trim() : "";
  if (trackId && trackId.length <= 180 && TRACK_URI_RE.test(trackId)) return trackId;
  const path = MPRIS_TRACK_PATH_RE.exec(trackId);
  if (path) return `spotify:track:${path[1]}`;
  return "";
}

export const MAX_RECENT_SEARCHES = 6;

export const SLEEP_TIMER_OPTIONS: ReadonlyArray<{ mode: SleepTimerMode; label: string }> = [
  { mode: "off", label: "Off" },
  { mode: "15", label: "15 min" },
  { mode: "30", label: "30 min" },
  { mode: "60", label: "60 min" },
  { mode: "end", label: "End of track" },
];

export function normalizeRecentSearch(query: string): string {
  return String(query || "").trim().replace(/\s+/g, " ").slice(0, 120);
}

/** Add a search to the front of a six-entry, case-insensitively unique list. */
export function addRecentSearch(list: readonly string[], query: string): string[] {
  const term = normalizeRecentSearch(query);
  if (!term) return list.slice(0, MAX_RECENT_SEARCHES);
  const key = term.toLocaleLowerCase();
  return [
    term,
    ...list.filter((item) => normalizeRecentSearch(item).toLocaleLowerCase() !== key),
  ]
    .filter((item) => item.trim().length > 0)
    .slice(0, MAX_RECENT_SEARCHES);
}

export function sleepTimerDurationMs(mode: SleepTimerMode, remainingTrackMs: number): number {
  if (mode === "15") return 15 * 60_000;
  if (mode === "30") return 30 * 60_000;
  if (mode === "60") return 60 * 60_000;
  if (mode === "end") return Math.max(1000, Math.round(remainingTrackMs));
  return 0;
}

export function sleepTimerSummary(mode: SleepTimerMode, endsAt: number | null, now: number): string {
  if (mode === "off" || endsAt === null) return "Sleep timer off.";
  const remaining = Math.max(0, endsAt - now);
  if (mode === "end") {
    return remaining > 0
      ? `Pausing at the end of this track (${formatTime(remaining)}).`
      : "Pausing when this track ends.";
  }
  return `Pausing in ${formatTime(remaining)}.`;
}

/** Hide transient loading/searching status text while pull-to-refresh is showing. */
export function refreshAwareStatus(status: StatusState | null, refreshing: boolean): StatusState | null {
  if (!status || !refreshing) return status;
  if (status.tone === "error") return status;
  return /^(Loading|Searching|Connecting)/.test(status.text) ? null : status;
}

export function formatUptime(seconds: unknown): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

export function healthSummary(health: ServerHealth | null, error: string, busy: boolean): string {
  if (busy) return "Checking server\u2026";
  if (error) return error;
  if (!health) return "Not checked yet.";
  const parts = [`Server ${health.status || "unknown"}`];
  if (health.version) parts.push(`v${health.version}`);
  parts.push(`FFmpeg ${health.ffmpeg || "unknown"}`);
  if (health.uptimeSeconds !== undefined && Number.isFinite(Number(health.uptimeSeconds))) {
    parts.push(`up ${formatUptime(health.uptimeSeconds)}`);
  }
  return parts.join(" \u00b7 ");
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatTime(ms: number): string {
  let value = ms;
  if (!Number.isFinite(value) || value < 0) value = 0;
  const total = Math.floor(value / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function durationOf(data: StatePayload | null): number {
  const raw = data && data.track && data.track.durationMs;
  return Number.isFinite(raw) && Number(raw) > 0 ? Number(raw) : 0;
}

export function trackKeyOf(track: Track | undefined, data?: StatePayload | null): string {
  if (data && typeof data.trackKey === "string" && data.trackKey) return data.trackKey;
  const item = track || (data && data.track) || {};
  if (item.uri) return String(item.uri);
  if (item.trackId) return String(item.trackId);
  return `${item.title || ""}\u0000${item.artist || ""}`;
}

export function capitalize(value: unknown): string {
  return typeof value === "string" && value ? value.charAt(0).toUpperCase() + value.slice(1) : "Opus";
}

// A live MPRIS name is not enough, the player must also report that playback
// can be controlled. Used for older payloads and browser-side test fixtures.
export function derivePlayback(data: StatePayload | null | undefined, lifecycle?: LifecycleStatus | null): string {
  const lifecycleState = (lifecycle && lifecycle.state) || "unavailable";
  if (lifecycleState === "starting") return "starting";
  if (lifecycleState === "stopping") return "stopping";
  if (lifecycleState === "failed") return "failed";
  if (lifecycleState === "stopped") return "stopped";
  if (!data || !data.available) return "unavailable";
  if (data.playing) return "playing";
  const caps = (data && data.capabilities) || {};
  const stopped = typeof data.stopped === "boolean" ? data.stopped : true;
  if (!caps.play && !caps.pause && stopped && data.sessionAuthenticated !== true) {
    return "login_required";
  }
  const track = (data && data.track) || {};
  const noTrack = !track.trackId && !(track.title || "").trim();
  return noTrack ? "ready" : "idle";
}

// The server already reconciles the cold-start session probe; do not add a
// client-side "starting" grace here. SSE publishes state only on change, so a
// time-based override would leave the UI stuck on "Spotify starting".
export function resolvePlayback(data: StatePayload, lifecycle?: LifecycleStatus | null): string {
  return typeof data.playback === "string" && data.playback
    ? data.playback
    : derivePlayback(data, lifecycle);
}

export function lifecycleLabel(playback: string): string {
  const labels: Record<string, string> = {
    stopped: "Spotify stopped",
    starting: "Spotify starting\u2026",
    stopping: "Spotify stopping\u2026",
    failed: "Spotify failed",
    unavailable: "Spotify lifecycle unavailable",
    login_required: "Login required",
    ready: "Spotify ready",
    idle: "Nothing playing",
    playing: "Playback active",
  };
  return labels[playback] || playback;
}

export function lifecycleClasses(playback: string): string[] {
  const classes: string[] = ["lifecycle-row"];
  if (playback === "ready" || playback === "idle" || playback === "playing") classes.push("ready");
  if (playback === "starting" || playback === "stopping") classes.push("starting");
  if (playback === "failed") classes.push("failed");
  if (playback === "login_required") classes.push("login_required");
  if (playback === "playing") classes.push("playing");
  return classes;
}

export function connectionForPlayback(
  data: StatePayload,
  playback: string,
): { kind: string; label: string } {
  const available = Boolean(data.available);
  if (playback === "login_required") return { kind: "stale", label: "Player reachable \u2014 login required" };
  if (playback === "stopped") return { kind: "disconnected", label: "Spotify stopped" };
  if (playback === "starting") return { kind: "starting", label: "Spotify starting\u2026" };
  if (playback === "stopping") return { kind: "stopping", label: "Spotify stopping\u2026" };
  if (playback === "failed") return { kind: "disconnected", label: "Spotify failed" };
  if (!available) return { kind: "disconnected", label: "Spotify unavailable" };
  if (data.connection === "connected") return { kind: "connected", label: "Connected to Spotify" };
  if (data.connection === "stale") return { kind: "stale", label: "Reconnecting\u2026" };
  return { kind: "disconnected", label: "Disconnected" };
}

export function streamInfoText(stream?: StreamInfo): string {
  const info = stream || {};
  return `${capitalize(info.codec)} \u00b7 ${info.bitrateKbps || 128} kbps \u00b7 Private connection`;
}

export function trackDisplay(
  playback: string,
  track: Track | undefined | null,
): { title: string; artist: string; album: string } {
  const item = track || {};
  if (playback === "login_required") {
    return { title: "Login required", artist: "Sign in with Spotify to continue", album: "" };
  }
  if (playback === "stopped") {
    return { title: "Spotify stopped", artist: "Press Start Spotify to launch it", album: "" };
  }
  if (playback === "starting") {
    return { title: "Spotify starting\u2026", artist: "Waiting for Spotify to become ready", album: "" };
  }
  if (playback === "stopping") {
    return { title: "Spotify stopping\u2026", artist: "Playback will end when it has stopped", album: "" };
  }
  if (playback === "failed") {
    return { title: "Spotify failed", artist: "Check the lifecycle error and container logs", album: "" };
  }
  if (playback === "unavailable") {
    return { title: "Spotify unavailable", artist: "Start Spotify to control playback", album: "" };
  }
  if (playback === "ready") {
    return { title: "Nothing playing", artist: "Choose something to play in Spotify", album: "" };
  }
  const title = item.title || "Nothing playing";
  const artist = item.artist || "Unknown artist";
  const album = item.album && item.album !== item.title ? item.album : "";
  return { title, artist, album };
}

export function discoveryErrorText(error: unknown, label: string): string {
  const err = error as {
    status?: number;
    retryAfter?: number | string;
    name?: string;
    message?: string;
  } | null;
  if (!err) return `${label} failed.`;
  if (err.status === 429) {
    const seconds = Number(err.retryAfter) || 1;
    return `Too many requests. Try again in ${Math.max(1, Math.ceil(seconds))}s.`;
  }
  if (err.status === 503) return "Discovery is unavailable. Basic playback still works.";
  if (err.status === 504) return "Discovery timed out. Try again.";
  if (err.status === 409) return "Spotify did not accept that item.";
  if (err.name === "AbortError") return "";
  return `${label} failed: ${err.message || "unknown error"}`;
}

export function playlistMeta(item: DiscoveryPlaylist, total?: number): string {
  const owner = (item && item.owner) || "Playlist";
  const count = Number.isFinite(total) && Number(total) >= 0 ? Number(total) : 0;
  if (count > 0) return `${owner} \u00b7 ${count} track${count === 1 ? "" : "s"}`;
  return owner;
}

export function mediaCardMeta(item: MediaItem, type: "artist" | "album" | "playlist"): string {
  if (type === "artist") return "Artist";
  if (type === "album") return (item.artists || []).join(", ") || "Album";
  return `${item.owner || "Playlist"}${item.tracks ? ` \u00b7 ${item.tracks} tracks` : ""}`;
}

export function recommendationMeta(item: RecommendationItem): string {
  const artists = (item.artists || []).join(", ");
  switch (item.kind) {
    case "artist":
      return "Artist";
    case "album":
      return artists || "Album";
    case "playlist":
      return `${item.owner || "Playlist"}${item.tracks ? ` \u00b7 ${item.tracks} tracks` : ""}`;
    case "episode":
      return artists || item.album || "Episode";
    case "track":
      return artists || item.album || "Track";
    default:
      return artists || item.owner || item.album || "Spotify";
  }
}

export function isPlayableRecommendationKind(kind: unknown): boolean {
  return kind === "track" || kind === "episode" || kind === "album" || kind === "playlist" || kind === "artist";
}

export function filterLibrary(
  tab: "liked" | "playlists" | "history",
  data: {
    liked?: DiscoveryTrack[];
    playlists?: DiscoveryPlaylist[];
    recent?: DiscoveryTrack[];
    items?: DiscoveryTrack[];
  } | null,
  filter: string,
): Array<DiscoveryTrack | DiscoveryPlaylist> {
  const source: Array<DiscoveryTrack | DiscoveryPlaylist> =
    tab === "history"
      ? data?.items ?? data?.recent ?? []
      : tab === "liked"
        ? data?.liked || []
        : data?.playlists || [];
  const query = filter.trim().toLocaleLowerCase();
  if (!query) return source;
  return source.filter((raw) => {
    const item = raw as DiscoveryTrack & DiscoveryPlaylist;
    return [item.name, item.album, item.owner, ...(item.artists || [])].some(
      (value) => typeof value === "string" && value.toLocaleLowerCase().includes(query),
    );
  });
}

export function searchTotal(data: SearchResults | null): number {
  return (
    ((data && data.tracks) || []).length +
    ((data && data.artists) || []).length +
    ((data && data.albums) || []).length +
    ((data && data.playlists) || []).length
  );
}

export function searchEmptyText(data: SearchResults | null, hasQuery: boolean): string {
  if (!hasQuery && !searchTotal(data)) return DEFAULT_SEARCH_EMPTY;
  if (data && data.query) return `No results for \u201c${data.query}\u201d.`;
  return DEFAULT_SEARCH_EMPTY;
}

export function artistNames(track: DiscoveryTrack): string {
  return (track.artists || []).join(", ");
}

export type CardType = "artist" | "album" | "playlist";
export function isPlaylistItem(item: MediaItem): item is DiscoveryPlaylist {
  return typeof item.uri === "string" && item.uri.startsWith("spotify:playlist:");
}

export function searchSections(data: SearchResults | null): Array<{
  key: string;
  title: string;
  kind: "tracks" | CardType;
  items: Array<DiscoveryTrack | DiscoveryArtist | DiscoveryAlbum | DiscoveryPlaylist>;
}> {
  const result: Array<{
    key: string;
    title: string;
    kind: "tracks" | CardType;
    items: Array<DiscoveryTrack | DiscoveryArtist | DiscoveryAlbum | DiscoveryPlaylist>;
  }> = [];
  const tracks = (data && data.tracks) || [];
  const artists = (data && data.artists) || [];
  const albums = (data && data.albums) || [];
  const playlists = (data && data.playlists) || [];
  if (tracks.length) result.push({ key: "tracks", title: "Tracks", kind: "tracks", items: tracks });
  if (artists.length) result.push({ key: "artists", title: "Artists", kind: "artist", items: artists });
  if (albums.length) result.push({ key: "albums", title: "Albums", kind: "album", items: albums });
  if (playlists.length) result.push({ key: "playlists", title: "Playlists", kind: "playlist", items: playlists });
  return result;
}

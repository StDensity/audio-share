export type RepeatMode = "none" | "track" | "context";

export interface Track {
  title?: string;
  artist?: string;
  album?: string;
  artworkUrl?: string;
  durationMs?: number;
  trackId?: string;
  uri?: string;
}

export interface Capabilities {
  play?: boolean;
  pause?: boolean;
  next?: boolean;
  previous?: boolean;
  seek?: boolean;
  volume?: boolean;
  repeat?: boolean;
}

export interface LifecycleStatus {
  state?: string;
  error?: string;
  idleTimeoutMs?: number;
  coldStartMs?: number;
}

export interface ListenerInfo {
  state?: string;
  listenerId?: string;
  held?: boolean;
  windowMs?: number;
  graceMs?: number;
  requiresExplicitPlay?: boolean;
  pausedByRecovery?: boolean;
  recoveryDeadline?: string;
}

export interface IntentPayload {
  kind?: string;
  version?: number;
  source?: string;
}

export interface AudioPayload {
  leaseId?: string;
  generation?: number;
  streamPath?: string;
  latencyHintMs?: number;
}

export interface StreamInfo {
  container?: string;
  codec?: string;
  bitrateKbps?: number;
  sampleRate?: number;
  channels?: number;
}

export interface StatePayload {
  available?: boolean;
  connection?: string;
  updatedAt?: string;
  serverTime?: string;
  playing?: boolean;
  stopped?: boolean;
  playback?: string;
  track?: Track;
  positionMs?: number;
  volume?: number;
  repeat?: RepeatMode | string;
  capabilities?: Capabilities;
  stream?: StreamInfo;
  lifecycle?: LifecycleStatus;
  reconciled?: boolean;
  warning?: string;
  listener?: ListenerInfo;
  intent?: IntentPayload;
  intentVersion?: number;
  audio?: AudioPayload;
  sessionAuthenticated?: boolean;
  /** Seconds until the server will accept the next user-activity renewal. */
  sessionRenewAfterSeconds?: number;
  trackKey?: string;
}

export interface DiscoveryTrack {
  uri?: string;
  queueUid?: string;
  name?: string;
  artists?: string[];
  album?: string;
  image?: string;
  durationMs?: number;
  playable?: boolean;
}

export interface DiscoveryArtist {
  uri?: string;
  name?: string;
  image?: string;
}

export interface DiscoveryAlbum {
  uri?: string;
  name?: string;
  artists?: string[];
  image?: string;
  year?: number;
  albumType?: string;
}

export interface ArtistDetailData {
  source?: string;
  available?: boolean;
  error?: string;
  reason?: string;
  uri?: string;
  name?: string;
  image?: string;
  monthlyListeners?: number;
  topTracks?: DiscoveryTrack[];
  topTracksDegraded?: boolean;
  albums?: DiscoveryAlbum[];
  relatedArtists?: DiscoveryArtist[];
}

export interface AlbumDetailData {
  source?: string;
  available?: boolean;
  error?: string;
  reason?: string;
  uri?: string;
  name?: string;
  image?: string;
  artists?: DiscoveryArtist[];
  releaseDate?: string;
  year?: number;
  albumType?: string;
  copyrights?: string[];
  tracks?: DiscoveryTrack[];
  offset?: number;
  limit?: number;
  total?: number;
  hasMore?: boolean;
}

export interface DiscoveryPlaylist {
  uri?: string;
  name?: string;
  owner?: string;
  tracks?: number;
  image?: string;
}

export type MediaItem = DiscoveryTrack & DiscoveryArtist & DiscoveryAlbum & DiscoveryPlaylist;

export interface SearchResults {
  query?: string;
  tracks?: DiscoveryTrack[];
  artists?: DiscoveryArtist[];
  albums?: DiscoveryAlbum[];
  playlists?: DiscoveryPlaylist[];
}

export interface HomeData {
  available?: boolean;
  error?: string;
  recent?: DiscoveryTrack[];
  liked?: DiscoveryTrack[];
  playlists?: DiscoveryPlaylist[];
}

export interface HistoryData {
  available?: boolean;
  error?: string;
  source?: string;
  items?: DiscoveryTrack[];
  offset?: number;
  limit?: number;
  total?: number;
  hasMore?: boolean;
}

export type RecommendationKind = "track" | "episode" | "album" | "playlist" | "artist";

export interface RecommendationItem {
  kind?: RecommendationKind | string;
  uri?: string;
  name?: string;
  artists?: string[];
  album?: string;
  owner?: string;
  tracks?: number;
  durationMs?: number;
  image?: string;
}

export interface RecommendationSection {
  title?: string;
  items?: RecommendationItem[];
}

export interface RecommendationsData {
  available?: boolean;
  error?: string;
  sections?: RecommendationSection[];
}

export interface LibraryData {
  available?: boolean;
  error?: string;
  liked?: DiscoveryTrack[];
  playlists?: DiscoveryPlaylist[];
}

export interface QueueData {
  available?: boolean;
  error?: string;
  current?: DiscoveryTrack | null;
  nextUp?: DiscoveryTrack[];
  queue?: DiscoveryTrack[];
}

export interface PlaylistTracksResponse {
  items?: DiscoveryTrack[];
  offset?: number;
  limit?: number;
  total?: number;
  hasMore?: boolean;
}

export interface ListenerClaimResult {
  leaseId?: string;
  generation?: number;
  streamPath?: string;
  state?: string;
  recovery?: { windowMs?: number } | null;
  listener?: ListenerInfo;
  requiresExplicitPlay?: boolean;
  resumable?: boolean;
  playing?: boolean;
}

export interface Lease {
  leaseId: string;
  generation: number;
  streamPath: string;
  state: string;
  recovery: { windowMs?: number } | null;
}

export interface PendingPause {
  version: number;
  at: number;
}

export interface StatusAction {
  label: string;
  run: () => void;
  disabled?: boolean;
}

export interface StatusState {
  text: string;
  tone: "" | "error" | "info";
  actions?: StatusAction[];
}

export type ViewName = "home" | "search" | "library" | "queue" | "settings" | "player";
export type TransportKind = "http" | "webrtc";
export type TransportPreference = "auto" | "http" | "webrtc";
export type ConnectionMetricState = "value" | "measuring" | "unavailable" | "stale" | "http" | "idle";

export interface ConnectionMetric {
  state: ConnectionMetricState;
  value: number | null;
}

export interface ConnectionDetails {
  preference: TransportPreference;
  preferenceLabel: string;
  transport: TransportKind | "none";
  transportState: "live" | "connecting" | "trouble" | "idle";
  transportLabel: string;
  fallbackActive: boolean;
  fallbackReason: string;
  troubleKind: "" | "degraded" | "failed" | "unavailable";
  summary: string;
  statsStatus: "http" | "idle" | "unavailable" | "live" | "stale";
  statsAgeMs: number | null;
  loss: ConnectionMetric;
  jitter: ConnectionMetric;
  buffer: ConnectionMetric;
  concealment: ConnectionMetric;
  canSwitchToHttp: boolean;
}
export type LibraryTab = "liked" | "playlists" | "history";

export interface TrackSheetOptions {
  hideQueue?: boolean;
  queue?: boolean;
}

export interface TrackSheetState {
  track: DiscoveryTrack;
  options: TrackSheetOptions;
}

export interface PlaylistDialogState {
  item: DiscoveryPlaylist;
  items: DiscoveryTrack[];
  status: StatusState;
  loading: boolean;
  loadedAny: boolean;
  hasMore: boolean;
  nextOffset: number;
  total: number;
  pageError: boolean;
}

export type DetailKind = "artist" | "album";
export type DetailStatus = "loading" | "ready" | "unavailable" | "failed";

interface DetailPageBase {
  key: string;
  kind: DetailKind;
  uri: string;
  name: string;
  image?: string;
  status: DetailStatus;
  error?: string;
  reason?: string;
  scrollTop: number;
}

export interface ArtistDetailPage extends DetailPageBase {
  kind: "artist";
  artist?: ArtistDetailData;
}

export interface AlbumDetailPage extends DetailPageBase {
  kind: "album";
  album?: AlbumDetailData;
  tracks: DiscoveryTrack[];
  total: number;
  hasMore: boolean;
  nextOffset: number;
  loadingMore: boolean;
}

export type DetailPage = ArtistDetailPage | AlbumDetailPage;

export interface LoginQRState {
  image: string;
  status: string;
  loginUrl: string;
  retryVisible: boolean;
}

export interface TakeoverState {
  open: boolean;
  title: string;
  text: string;
  confirm: (() => void) | null;
}

export interface ListenerNoticeState {
  text: string;
  actionLabel: string;
  action: (() => void) | null;
  tone: string;
}

export interface TrackLikedResponse {
  uri?: string;
  liked?: boolean;
}

export type TrackLikeStatus = "unavailable" | "loading" | "ready" | "busy" | "failed";

export interface TrackLikeState {
  uri: string;
  liked: boolean;
  status: TrackLikeStatus;
}

export interface LyricsLine {
  startTimeMs: number;
  text: string;
}

export interface LyricsResponse {
  uri?: string;
  available?: boolean;
  synced?: boolean;
  lines?: LyricsLine[];
  reason?: string;
}

export type LyricsStatus = "idle" | "loading" | "ready" | "unavailable" | "failed";

export interface LyricsState {
  uri: string;
  trackKey: string;
  status: LyricsStatus;
  synced: boolean;
  lines: LyricsLine[];
  reason: string;
}

export type SleepTimerMode = "off" | "15" | "30" | "60" | "end";

export interface ServerHealth {
  status?: string;
  version?: string;
  uptimeSeconds?: number;
  ffmpeg?: string;
}

export type UpdateState =
  | "disabled"
  | "unknown"
  | "update_available"
  | "up_to_date"
  | "no_release"
  | "error";

export interface UpdateStatus {
  enabled?: boolean;
  state: UpdateState;
  currentVersion?: string;
  latestVersion?: string;
  releaseUrl?: string;
  apkName?: string;
  apkUrl?: string;
  checkedAt?: string;
  error?: string;
  installMethod?: "release-compose" | "source-checkout" | string;
  updateCommand?: string;
  updateHint?: string;
}

export type InstallState =
  | "preparing"
  | "spotify"
  | "spicetify"
  | "marketplace"
  | "configuring"
  | "ready"
  | "failed";

export interface SessionCapabilities {
  playback?: boolean;
  pairing?: boolean;
  sessions?: boolean;
  desktop?: boolean;
  loginQr?: boolean;
  lifecycleStart?: boolean;
  lifecycleStop?: boolean;
}

export interface SessionInfo {
  id: string;
  role: "primary" | "paired" | string;
  label: string;
  createdAt?: string;
  lastUsedAt?: string;
  expiresAt?: string;
  renewAfterSeconds?: number;
  current?: boolean;
  capabilities?: SessionCapabilities;
}

export interface SessionsPayload {
  sessions?: SessionInfo[];
}

export interface PairingGrant {
  id: string;
  grant: string;
  origin: string;
  payload: string;
  expiresAt: string;
  ttlSeconds: number;
}

export interface PairingPairedSession {
  id?: string;
  label?: string;
  createdAt?: string;
}

export type PairingStatus = "idle" | "creating" | "pending" | "exchanged" | "expired" | "error";

export interface PairingState {
  open: boolean;
  status: PairingStatus;
  grant: PairingGrant | null;
  error: string;
  pairedSession: PairingPairedSession | null;
}

export interface PairingGrantStatusResponse {
  id?: string;
  state?: string;
  expiresAt?: string;
  pairedSession?: PairingPairedSession;
}

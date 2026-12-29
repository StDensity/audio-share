import { ApiClient, ApiError, csrfToken, type ApiRequestOptions } from "../services/api";
import {
  DEFAULT_SEARCH_EMPTY,
  INTENT_SOURCE_USER,
  LOGIN_QR_REFRESH_MS,
  LOGIN_QR_RETRY_MS,
  LOGIN_REQUIRED_HINT,
  PLAYLIST_URI_RE,
  VIEW_TITLES,
  addRecentSearch,
  clampNumber,
  discoveryErrorText,
  durationOf,
  filterLibrary,
  resolvePlayback,
  sleep,
  sleepTimerDurationMs,
  trackKeyOf,
  trackUriOf,
} from "../services/playback";
import { parseLyricsResponse } from "../services/lyrics";
import { installProgressInfo, parseInstallState } from "../services/installProgress";
import {
  sanitizeUpdateStatus,
  updateAvailable as computeUpdateAvailable,
} from "../services/updates";
import {
  ALBUM_URI_RE,
  ARTIST_URI_RE,
  detailHashFor,
  detailUnavailableCanRetry,
  parseDetailHash,
  unavailableDetailMessage,
} from "../services/details";
import {
  CACHE_HISTORY_KEY,
  CACHE_HOME_KEY,
  CACHE_LIBRARY_KEY,
  CACHE_QUEUE_KEY,
  clearDiscoveryCaches,
  loadListenerId,
  persistIntentVersion,
  persistLease,
  persistPendingPause,
  readCachedData,
  readIntentVersion,
  readLocalVolume,
  readOnboardingDismissed,
  readPendingPause,
  readRecentSearches,
  readTransportPreference,
  restoreLease,
  storageGet,
  storageRemove,
  storageSet,
  writeCachedData,
  writeLocalVolume as writeLocalVolumeSafe,
  writeOnboardingDismissed,
  writeRecentSearches,
  writeTransportPreference,
} from "../services/storage";
import {
  WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS,
  WEBRTC_AUTO_RETRY_MAX_COOLDOWN_MS,
  WEBRTC_AUTO_RETRY_STABLE_MS,
  WEBRTC_DEGRADE_WINDOW_MS,
  WEBRTC_DEGRADE_WINDOW_SLACK_MS,
  WEBRTC_OFFER_PATH,
  WEBRTC_SILENCE_TIMEOUT_MS,
  WEBRTC_STATS_STALE_MS,
  WEBRTC_STATUS_PATH,
  WebRtcPlaybackSession,
  WebRtcStaleError,
  evaluateWebRtcWindow,
  readWebRtcStatus,
  webRtcDegradationReason,
  type WebRtcFailureReason,
  type WebRtcStatsSample,
  type WebRtcStatsSummary,
  type WebRtcWindowMetrics,
} from "../services/webrtc";
import type {
  AlbumDetailData,
  ArtistDetailData,
  AudioPayload,
  ConnectionDetails,
  ConnectionMetric,
  ConnectionMetricState,
  DetailKind,
  DetailPage,
  DiscoveryArtist,
  DiscoveryPlaylist,
  DiscoveryTrack,
  HistoryData,
  HomeData,
  InstallState,
  IntentPayload,
  Lease,
  LibraryData,
  LibraryTab,
  LifecycleStatus,
  ListenerClaimResult,
  ListenerInfo,
  ListenerNoticeState,
  LoginQRState,
  LyricsState,
  PairingGrant,
  PairingGrantStatusResponse,
  PairingState,
  PendingPause,
  PlaylistDialogState,
  PlaylistTracksResponse,
  QueueData,
  RecommendationSection,
  RecommendationsData,
  RepeatMode,
  SearchResults,
  ServerHealth,
  SessionInfo,
  SessionsPayload,
  SleepTimerMode,
  StatePayload,
  StatusAction,
  StatusState,
  StreamInfo,
  TakeoverState,
  Track,
  TrackLikedResponse,
  TrackLikeState,
  TrackSheetOptions,
  TrackSheetState,
  TransportKind,
  TransportPreference,
  UpdateStatus,
  ViewName,
} from "../types";

const LIVE_SWITCH_CONFIRM_MS = 1500;
const LIVE_EDGE_MARGIN_S = 0.5;
const LIVE_STALE_GUARD_S = LIVE_EDGE_MARGIN_S + 0.1;
const LIVE_STALE_GUARD_MS = 2000;
const LIVE_SWITCH_MAX_MS = 4000;
const PAGE_SIZE = 50;
const HISTORY_PAGE_SIZE = 20;
const HISTORY_MAX_LIMIT = 500;
// Keep a local volume choice visible until the server confirms it (or the
// stale-snapshot window expires) so delayed remote snapshots never jump the
// slider backwards.
const VOLUME_HOLD_MS = 2500;
const VOLUME_CONFIRM_PERCENT_TOLERANCE = 1.1;
const PAIRING_POLL_MS = 1500;
const PAIRING_POLL_TIMEOUT_MS = 4000;

const EMPTY_PAIRING: PairingState = {
  open: false,
  status: "idle",
  grant: null,
  error: "",
  pairedSession: null,
};

function legacyPrimaryCapabilities() {
  return {
    playback: true,
    pairing: true,
    sessions: true,
    desktop: true,
    loginQr: true,
    lifecycleStart: true,
    lifecycleStop: true,
  };
}

const TRANSPORT_PREFERENCE_LABELS: Record<TransportPreference, string> = {
  auto: "Auto (WebRTC first)",
  http: "HTTP only",
  webrtc: "WebRTC",
};

function finiteHistoryNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function historyWindowLimit(data: HistoryData | null): number {
  const rawLimit = finiteHistoryNumber(data?.limit);
  const limit = rawLimit != null && rawLimit > 0 ? Math.floor(rawLimit) : HISTORY_PAGE_SIZE;
  const count = Array.isArray(data?.items) ? data.items.length : 0;
  return Math.min(HISTORY_MAX_LIMIT, Math.max(HISTORY_PAGE_SIZE, limit, count));
}

function normalizeHistoryPage(
  data: HistoryData | null,
  fallbackOffset: number,
  fallbackLimit: number,
): HistoryData {
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const items = rawItems.filter(
    (item): item is DiscoveryTrack => Boolean(item) && typeof item === "object",
  );
  const rawOffset = finiteHistoryNumber(data?.offset);
  const rawLimit = finiteHistoryNumber(data?.limit);
  const rawTotal = finiteHistoryNumber(data?.total);
  const offset =
    rawOffset != null && rawOffset >= 0 ? Math.floor(rawOffset) : fallbackOffset;
  const limit =
    rawLimit != null && rawLimit > 0 ? Math.floor(rawLimit) : fallbackLimit;
  const total =
    rawTotal != null && rawTotal >= 0 ? Math.floor(rawTotal) : offset + items.length;
  return {
    available: data?.available === true,
    error: typeof data?.error === "string" ? data.error : undefined,
    source: typeof data?.source === "string" ? data.source : undefined,
    items,
    offset,
    limit,
    total,
    hasMore: data?.hasMore === true,
  };
}

function transportReasonText(reason: string): string {
  switch (reason) {
    case "packet-loss":
      return "packet loss";
    case "concealment":
    case "high-concealment":
      return "audio glitches";
    case "connection-timeout":
      return "a connection timeout";
    case "offer-request-failed":
      return "signaling trouble";
    case "media-stalled":
      return "stalled audio";
    case "track-ended":
      return "the audio track ending";
    case "unsupported":
      return "WebRTC being unsupported";
    case "unavailable":
      return "WebRTC being unavailable";
    case "connection-failed":
      return "a connection failure";
    default:
      return "trouble";
  }
}

function fallbackBannerText(reason: string): string {
  const why =
    reason === "packet-loss"
      ? "WebRTC packet loss"
      : reason === "concealment"
        ? "WebRTC audio glitches"
        : reason === "media-stalled"
          ? "WebRTC audio stalled"
          : reason === "connection-timeout"
            ? "WebRTC timed out"
            : "WebRTC connection failed";
  return `${why} \u2014 switched to HTTP. Will retry when stable.`;
}

interface AudioAnchor {
  audioTime: number;
  trackPos: number;
  monotonicMs?: number;
}

interface LiveSwitchContext {
  token: number;
  preKey: string;
  src: string;
  leaseId: string;
  generation: number;
}

interface LiveSwitchSurface {
  write(value: boolean): void;
}

interface HttpGestureContext {
  token: number;
  src: string;
  leaseId: string;
  generation: number;
}

export class ControlStore {
  version = 0;
  private listeners = new Set<() => void>();
  private initialized = false;
  private disposed = false;
  private resumeVolume?: () => void;
  private intervals: Array<ReturnType<typeof setInterval>> = [];
  private cleanups: Array<() => void> = [];

  // Reactive fields read by React.
  state: StatePayload | null = null;
  activeView: ViewName = "home";
  previousView: ViewName = "home";
  queueOrigin: ViewName = "home";

  get contentView(): ViewName {
    return this.activeView === "queue" ? this.queueOrigin : this.activeView;
  }

  closeQueue(): void {
    if (this.activeView !== "queue") return;
    this.activeView = this.queueOrigin;
    this.viewTitle = VIEW_TITLES[this.activeView];
    document.title = this.viewTitle + " \u00b7 Remote Audio";
    history.replaceState(null, "", "#" + this.activeView);
    this.notify();
  }
  playerOrigin: ViewName = "home";
  settingsReturnView: ViewName = "home";
  viewTitle = "Home";
  pending = false;
  lifecycleBusy = false;
  repeatMode: RepeatMode = "none";
  lastVolume = 0.8;
  banner: { text: string; kind: string } | null = null;
  listenerNotice: ListenerNoticeState | null = null;
  takeover: TakeoverState = { open: false, title: "", text: "", confirm: null };
  liveStatusVisible = false;
  audioStateText = "Tap play to start audio";
  audioStateKind = "";
  connectionKind = "connecting";
  connectionText = "Connecting\u2026";
  elapsedMs = 0;
  durationMs = 0;
  progressPositionMs = 0;
  progressDurationMs = 0;
  seekPreviewMs: number | null = null;
  volumePreview: number | null = null;
  private volumeDragging = false;
  private volumeTargetPercent: number | null = null;
  private volumeHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private volumeServerFraction: number | null = null;
  private volumeLoopPromise: Promise<void> | null = null;
  private volumeLoopTarget: number | null = null;
  private volumeQueuedPercent: number | null = null;
  menuVersion = "";
  menuOpen = false;
  loginQR: LoginQRState = {
    image: "",
    status: "Preparing login code\u2026",
    loginUrl: "",
    retryVisible: false,
  };
  historyCache: HistoryData | null = readCachedData<HistoryData>(CACHE_HISTORY_KEY);
  historyStatus: StatusState | null = null;
  historyLoadingMore = false;

  get historyCanLoadMore(): boolean {
    const cache = this.historyCache;
    return Boolean(
      cache &&
        cache.available === true &&
        cache.hasMore === true &&
        historyWindowLimit(cache) < HISTORY_MAX_LIMIT,
    );
  }
  homeCache: HomeData | null = readCachedData<HomeData>(CACHE_HOME_KEY);
  homeStatus: StatusState | null = null;
  recommendations: RecommendationSection[] = [];
  recommendationsBusy = false;
  private recommendationsLoaded = false;
  libraryCache: LibraryData | null = readCachedData<LibraryData>(CACHE_LIBRARY_KEY);
  libraryStatus: StatusState | null = null;
  libraryTab: LibraryTab = "playlists";
  libraryFilter = "";
  libraryEmptyVisible = false;
  libraryEmptyText = "This library section is empty.";
  libraryFocusNonce = 0;
  queueCache: QueueData | null = readCachedData<QueueData>(CACHE_QUEUE_KEY);
  queueStatus: StatusState | null = null;
  queueClearing = false;
  private historyCacheStale = this.historyCache !== null;
  private homeCacheStale = this.homeCache !== null;
  private libraryCacheStale = this.libraryCache !== null;
  private queueCacheStale = this.queueCache !== null;
  recentSearches: string[] = readRecentSearches();
  sleepTimerMode: SleepTimerMode = "off";
  sleepTimerEndsAt: number | null = null;
  searchQuery = "";
  searchResults: SearchResults | null = null;
  searchStatus: StatusState | null = null;
  searchEmptyVisible = true;
  searchEmptyText = DEFAULT_SEARCH_EMPTY;
  searchFocusNonce = 0;
  playlistDialog: PlaylistDialogState | null = null;
  trackSheet: TrackSheetState | null = null;
  trackSheetPending = "";
  playlistReturnFocusId: string | null = null;
  detailStack: DetailPage[] = [];

  get activeDetail(): DetailPage | null {
    return this.detailStack.length ? this.detailStack[this.detailStack.length - 1] : null;
  }

  get detailOpen(): boolean {
    return this.detailStack.length > 0;
  }
  pullRefreshing = false;
  trackLike: TrackLikeState = { uri: "", liked: false, status: "unavailable" };
  lyricsOpen = false;
  lyrics: LyricsState = {
    uri: "",
    trackKey: "",
    status: "idle",
    synced: false,
    lines: [],
    reason: "",
  };
  health: ServerHealth | null = null;
  healthBusy = false;
  healthError = "";
  updateStatus: UpdateStatus | null = null;
  updateBusy = false;
  updateError = "";
  updateNotice = "";
  updateUnsupported = false;
  updateDialogOpen = false;
  private updateLoaded = false;
  private updatePromise: Promise<void> | null = null;
  installStatus: InstallState | "" = "";
  private installStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private installStatusBusy = false;
  private installStatusPolls = 0;
  private installStatusSupported = true;
  private installStatusSawActive = false;
  sessionInfo: SessionInfo | null = null;
  sessionLoaded = false;
  sessions: SessionInfo[] = [];
  sessionsBusy = false;
  sessionsError = "";
  onboardingDismissed = readOnboardingDismissed();
  pairing: PairingState = { ...EMPTY_PAIRING };

  // Per-browser playback transport. Auto (WebRTC first) is the default;
  // HTTP-only never touches WebRTC; explicit WebRTC never silently changes
  // transport, it offers an actionable switch to HTTP instead.
  transportPreference: TransportPreference = readTransportPreference();
  get webrtcPreferred(): boolean {
    return this.transportPreference === "webrtc";
  }
  webrtcSupported = typeof RTCPeerConnection === "function";
  webrtcServerEnabled: boolean | null = null;
  webrtcStatusBusy = false;
  webrtcStatusError: "" | "transient" | "expired" | "unsupported" = "";
  webrtcStatusRetryable = false;
  /** Auto fell back to HTTP and is waiting for stability/cooldown or a retry. */
  webrtcFallback = false;
  activeTransport: TransportKind = "http";
  webrtcStats: WebRtcStatsSummary | null = null;
  webrtcStatsAt = 0;
  webrtcWindow: WebRtcWindowMetrics | null = null;
  transportTroubleKind: "" | "degraded" | "failed" | "unavailable" = "";
  transportNotice: ListenerNoticeState | null = null;

  // Engine internals ported from the tested control app.
  private apiClient: ApiClient;
  private audio: HTMLAudioElement | null = null;
  private audioCleanup: (() => void) | null = null;
  private webrtcStatusPromise: Promise<boolean> | null = null;
  private webrtcSession: WebRtcPlaybackSession | null = null;
  private webrtcToken = 0;
  private rtcGesturePending = false;
  private httpPlaybackToken = 0;
  private httpGesture: HttpGestureContext | null = null;
  private webrtcProgressAt = 0;
  private webrtcLastPackets = -1;
  private webrtcLastBytes = -1;
  private webrtcSamples: WebRtcStatsSample[] = [];
  private webrtcFallbackReason = "";
  private autoRetryAt = 0;
  private autoRetryAttempts = 0;
  private autoRetryStartedAt = 0;
  private autoRetryInFlight = false;
  private networkChangeAt = 0;
  private transportTroubleReason = "";
  private transportTroubleKey = "";
  private pendingTrackBoundary: { previousKey: string; nextKey: string } | null = null;

  private anchorPositionMs = 0;
  private anchorAt = 0;
  private draggingSeek = false;
  private pendingOwner = 0;
  private playCallsActive = 0;
  private lifecycleErrorShown = "";
  private leaving = false;
  private bannerTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollBusy = false;

  private loginQRTimer: ReturnType<typeof setTimeout> | null = null;
  private loginQRBusy = false;
  private loginQRGeneration = 0;
  private sessionInfoPromise: Promise<void> | null = null;
  private sessionRenewAfterAt: number | null = null;
  private sessionRenewalPromise: Promise<void> | null = null;
  private sessionRenewalToken = 0;
  private pairingSequence = 0;
  private pairingPollBusy = false;
  private pairingPollTimer: ReturnType<typeof setTimeout> | null = null;
  private pairingExpiryTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingViewLoad = "";
  private historyBusy = false;
  private historySeq = 0;
  private historyIdle: Promise<void> | null = null;
  private resolveHistoryIdle: (() => void) | null = null;
  private homeBusy = false;
  private libraryBusy = false;
  private queueBusy = false;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchAbort: AbortController | null = null;
  private searchSeq = 0;
  private searchBusy = false;
  private searchCooldownUntil = 0;
  private playlistAbort: AbortController | null = null;
  private detailSeq = 0;
  private detailRequests = new Map<string, AbortController>();
  private detailReturnScroll = 0;
  private detailReturnFocusEl: HTMLElement | null = null;
  private detailOriginView: ViewName = "home";
  private pendingDetailKey = "";
  private trackLikeSeq = 0;
  private sheetLookupSeq = 0;
  private lyricsSeq = 0;
  private lyricsAbort: AbortController | null = null;

  private listenerId = "";
  private listenerDevicePrefix = "";
  private lastListenerOwnerId = "";
  private lease: Lease | null = null;
  private listenerState = "none";
  private superseded = false;
  private supersedeGraceUntil = 0;
  private leaseCheckedOnLoad = false;
  private lastClaimAt = 0;
  private claimChain: Promise<unknown> = Promise.resolve();
  private leaseRefreshPromise: Promise<void> | null = null;
  private lastError = "";
  private lastWarning = "";
  private serverIntentVersion = 0;
  private intentVersion = 0;
  private pendingPause: PendingPause | null = null;
  private pendingPauseBusy = false;
  private needsExplicitPlay = false;
  private phase3 = false;

  private sse: EventSource | null = null;
  private sseState = "connecting";
  private sseEvents = 0;
  private lastEventId = "";
  private reconnects = 0;
  private sseFailedSince = 0;
  private sseFailed = false;
  private sseDisabled = false;
  private forcePolling = false;
  private sseNeedsResync = false;
  private sseProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private sseProbed = false;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogResumeUntil = 0;
  private remotePlayPending = false;

  private audioWanted = false;
  private audioLive = false;
  get playingLocally(): boolean {
    return this.audioLive;
  }
  private liveSwitchToken = 0;
  private liveSwitchWaitingToken = 0;
  private liveSwitchWaitingOwner = 0;
  private liveSwitchCapTimer: ReturnType<typeof setTimeout> | null = null;
  private audioStartedAt = 0;
  private streamStartPositionMs = 0;
  private streamAnchorPending = false;
  private audioInterrupted = false;
  private audioAnchor: AudioAnchor | null = null;
  private audioTrackKey = "";
  private suppressAudioEvents = false;
  private suppressTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAudioProgressAt = 0;
  private lastProgressCurrentTime = 0;
  private lastBufferedEnd = 0;
  private interruptionTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private pauseProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempts = 0;
  private lastRecoveryAttemptAt = 0;
  private recoveryWindowStart = 0;
  private recoveryWindowMs = 30000;
  private recoveryWindowKnown = false;
  private frozenPositionMs: number | null = null;
  private latencyHintMs = 0;
  private anchorServerTime = "";

  displayedTrack: import("../types").Track | null = null;
  displayedTrackKey = "";
  private stateTrackKey = "";
  private trackDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private ensureSpotifyPromise: Promise<boolean> | null = null;
  private playerReturnScroll = 0;

  constructor() {
    this.apiClient = new ApiClient({
      getLeaseHeaders: () => this.listenerHeaders(),
      onUnauthorized: () => {
        this.leaving = true;
        location.replace("/login");
      },
      onListenerSuperseded: () => {
        this.handleSuperseded();
      },
      onError: (message) => {
        this.lastError = message;
      },
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get playbackState(): string {
    if (!this.state) return "unavailable";
    return this.state.playback || resolvePlayback(this.state, this.state.lifecycle);
  }

  get isPlaying(): boolean {
    return Boolean(this.state && this.state.playing) && !this.pendingPause && !this.needsExplicitPlay;
  }

  get pendingPauseActive(): boolean {
    return Boolean(this.pendingPause);
  }

  get explicitPlayRequired(): boolean {
    return this.needsExplicitPlay;
  }

  get loginRequired(): boolean {
    return this.playbackState === "login_required";
  }

  get canStartLifecycle(): boolean {
    const lifecycleState = (this.state && this.state.lifecycle && this.state.lifecycle.state) || "unavailable";
    return lifecycleState === "stopped" || lifecycleState === "failed";
  }

  get canStopLifecycle(): boolean {
    const lifecycleState = (this.state && this.state.lifecycle && this.state.lifecycle.state) || "unavailable";
    return lifecycleState === "ready" || lifecycleState === "starting" || lifecycleState === "failed";
  }

  get lifecycleState(): string {
    return (this.state && this.state.lifecycle && this.state.lifecycle.state) || "unavailable";
  }

  get isPairedSession(): boolean {
    return this.sessionInfo?.role === "paired";
  }

  get isPrimarySession(): boolean {
    return this.sessionInfo?.role === "primary";
  }

  get canUseDesktop(): boolean {
    return !this.isPairedSession && this.sessionInfo?.capabilities?.desktop !== false;
  }

  get canManagePairing(): boolean {
    return !this.isPairedSession && this.sessionInfo?.capabilities?.pairing !== false;
  }

  get onboardingVisible(): boolean {
    return this.isPrimarySession && !this.onboardingDismissed && !this.leaving;
  }

  get updateAvailable(): boolean {
    return computeUpdateAvailable(this.updateStatus);
  }

  get installProgress(): ReturnType<typeof installProgressInfo> {
    return installProgressInfo(this.installStatus);
  }

  get installProgressVisible(): boolean {
    const info = this.installProgress;
    return Boolean(info && (info.active || info.failed));
  }

  get pairedSession(): SessionInfo | null {
    return this.sessions.find((session) => session && session.role === "paired") || null;
  }

  get liveUpdatesText(): string {
    if (this.forcePolling || this.sseDisabled) return "Polling";
    if (this.sseState === "open") return "Live";
    if (this.sseState === "error") return "Reconnecting\u2026";
    return "Connecting\u2026";
  }

  get listenerLeaseText(): string {
    if (this.lease) {
      return `Active \u00b7 generation ${this.lease.generation || 0}`;
    }
    if (this.listenerState && this.listenerState !== "none") {
      return this.listenerState.charAt(0).toUpperCase() + this.listenerState.slice(1);
    }
    return "None";
  }

  get volumePercent(): number {
    if (this.volumePreview !== null) return this.volumePreview;
    const volume = this.state && Number.isFinite(this.state.volume) ? Number(this.state.volume) : 0;
    return Math.round(volume * 100);
  }

  get webrtcAvailable(): boolean {
    return this.webrtcSupported && this.webrtcServerEnabled === true;
  }

  get activeTransportLabel(): string {
    if (this.activeTransport === "webrtc") {
      if (this.transportPreference === "webrtc" && this.transportTroubleKind && !this.audioLive) {
        return "WebRTC (not connected)";
      }
      return this.audioLive ? "WebRTC" : "WebRTC (connecting)";
    }
    if (this.transportPreference === "webrtc" && this.transportTroubleKind && !this.audioLive) {
      return "WebRTC (not connected)";
    }
    return "HTTP";
  }

  get transportLatencyMs(): number {
    const extra =
      this.activeTransport === "webrtc" && this.webrtcStats
        ? Math.max(0, this.webrtcStats.jitterBufferMs ?? 0)
        : 0;
    return Math.max(0, Math.round(this.serverLatencyMs() + extra));
  }

  get transportLatencyText(): string {
    return `~${this.transportLatencyMs} ms`;
  }

  get webrtcAvailabilityText(): string {
    if (!this.webrtcSupported) return "WebRTC is not supported in this browser.";
    if (this.webrtcStatusBusy) return "Checking WebRTC availability\u2026";
    if (this.webrtcStatusError === "transient") return "Could not check WebRTC availability.";
    if (this.webrtcStatusError === "expired") return "Session expired. Sign in again.";
    if (this.webrtcServerEnabled === false || this.webrtcStatusError === "unsupported") {
      return this.transportPreference === "webrtc"
        ? "WebRTC is selected but unavailable. Choose Auto to play over HTTP."
        : "WebRTC is unavailable on this server. Auto uses HTTP here.";
    }
    if (this.webrtcServerEnabled === null) return "Checking WebRTC availability\u2026";
    if (this.transportPreference === "http") {
      return "HTTP only is selected. WebRTC is available but will not be used.";
    }
    if (this.transportPreference === "webrtc") {
      return this.transportTroubleKind
        ? "WebRTC is selected but having trouble. Switch to HTTP to continue."
        : "Uses WebRTC only. It stays selected if trouble occurs; you choose whether to switch to HTTP.";
    }
    if (this.webrtcFallback) {
      return "WebRTC had trouble, so HTTP is playing while it recovers.";
    }
    return "Starts with WebRTC and switches to HTTP only if playback degrades.";
  }

  get connectionDetails(): ConnectionDetails {
    return this.buildConnectionDetails();
  }

  get playDisabled(): boolean {
    if (this.pending || this.lifecycleBusy || !this.state) return true;
    const lifecycleState = this.lifecycleState;
    if (lifecycleState === "starting" || lifecycleState === "stopping") return true;
    if (this.canStartLifecycle) return false;
    const connected = this.state.connection === "connected";
    const available = Boolean(this.state.available);
    const managedNotReady = lifecycleState !== "unavailable" && lifecycleState !== "ready";
    const caps = this.state.capabilities || {};
    const playing = this.isPlaying;
    const disabled = this.pending || !available || !connected || managedNotReady || this.loginRequired;
    return disabled || (playing ? !caps.pause : !caps.play);
  }

  get transportDisabled(): boolean {
    if (!this.state || this.pending) return true;
    const connected = this.state.connection === "connected";
    const available = Boolean(this.state.available);
    const managedNotReady = this.lifecycleState !== "unavailable" && this.lifecycleState !== "ready";
    return !available || !connected || managedNotReady || this.loginRequired;
  }

  get queueLoading(): boolean {
    return this.queueBusy;
  }

  /** True only while the first Home payload is still missing. */
  get homeInitialLoading(): boolean {
    return this.homeBusy && !this.homeCache;
  }

  /** True only while the active Library tab has no loaded payload yet. */
  get libraryInitialLoading(): boolean {
    if (this.libraryTab === "history") {
      return this.historyBusy && !this.historyCache;
    }
    return this.libraryBusy && !this.libraryCache;
  }

  /** True only while the first queue payload is still missing. */
  get queueInitialLoading(): boolean {
    return this.queueBusy && !this.queueCache;
  }

  /** True only for an in-flight search with no previous results on screen. */
  get searchInitialLoading(): boolean {
    return this.searchBusy && this.searchResults === null;
  }

  get miniPlayDisabled(): boolean {
    if (!this.state || this.pending || this.lifecycleBusy) return true;
    if (this.lifecycleState === "starting" || this.lifecycleState === "stopping") return true;
    if (this.canStartLifecycle) return false;
    const caps = this.state.capabilities || {};
    const playing = this.isPlaying;
    return this.transportDisabled || (playing ? !caps.pause : !caps.play);
  }

  notify(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  // ---- infrastructure -----------------------------------------------------

  private api<T = StatePayload>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    return this.apiClient.request<T>(path, options).catch((error: unknown) => {
      if (error instanceof ApiError) {
        if (error.intentVersion !== undefined) this.absorbIntentVersion(error.intentVersion);
      }
      throw error;
    });
  }

  private listenerHeaders(): Record<string, string> | null {
    if (!this.lease || !this.lease.leaseId) return null;
    return {
      "X-Listener-Lease": this.lease.leaseId,
      "X-Listener-Generation": String(this.lease.generation || 0),
    };
  }

  private raLog(event: string, detail?: string): void {
    try {
      console.info(`[ra] ${event}${detail ? ` ${detail}` : ""}`);
    } catch {
      // Logging is best effort.
    }
  }

  private noteError(error: unknown): void {
    const message = error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message || "")
      : "";
    this.lastError = message ? message.slice(0, 180) : "unknown error";
  }

  private setPending(value: boolean): void {
    this.pending = value;
    if (!value) this.resumeVolume?.();
    this.notify();
    if (!value) this.maybeAutoRetryAtTrackBoundary();
  }

  private beginPending(): number {
    this.pendingOwner += 1;
    this.playCallsActive += 1;
    this.pending = true;
    this.notify();
    return this.pendingOwner;
  }

  private finishPending(owner: number): void {
    void owner;
    if (this.playCallsActive > 0) this.playCallsActive -= 1;
    if (this.playCallsActive > 0 && this.pending) return;
    this.setPending(false);
  }

  // ---- persistence helpers ------------------------------------------------

  private absorbIntentVersion(value: unknown): void {
    const number = Number(value);
    if (Number.isFinite(number) && number > this.intentVersion) {
      this.intentVersion = Math.floor(number);
      persistIntentVersion(this.intentVersion);
    }
  }

  private nextIntentVersion(): number {
    this.intentVersion = Math.max(this.intentVersion, this.serverIntentVersion) + 1;
    persistIntentVersion(this.intentVersion);
    return this.intentVersion;
  }

  private readServerIntentVersion(value: unknown): void {
    const number = Number(value);
    if (Number.isFinite(number) && number > this.serverIntentVersion) {
      this.serverIntentVersion = Math.floor(number);
    }
  }

  private setPendingPause(version: number): void {
    this.pendingPause = { version: Math.floor(Number(version) || 0), at: Date.now() };
    persistPendingPause(this.pendingPause);
  }

  private clearPendingPause(): void {
    if (!this.pendingPause) return;
    this.pendingPause = null;
    persistPendingPause(null);
  }

  private getListenerId(): string {
    if (!this.listenerId) {
      const loaded = loadListenerId();
      this.listenerId = loaded.listenerId;
      this.listenerDevicePrefix = loaded.devicePrefix;
    }
    return this.listenerId;
  }

  private persistLease(): void {
    persistLease(this.lease);
  }

  private clearLease(): void {
    const hadSession = this.webrtcSession !== null;
    this.lease = null;
    this.persistLease();
    if (hadSession) {
      // A cleared lease invalidates any in-flight RTC peer immediately.
      this.discardAudio();
    }
  }

  // ---- UI notices and dialogs --------------------------------------------

  showBanner(text: string, kind = ""): void {
    if (!text) return;
    if (this.bannerTimer) clearTimeout(this.bannerTimer);
    this.banner = { text, kind };
    this.notify();
    this.bannerTimer = setTimeout(() => {
      this.bannerTimer = null;
      this.banner = null;
      this.notify();
    }, 9000);
  }

  hideBanner(): void {
    if (this.bannerTimer) {
      clearTimeout(this.bannerTimer);
      this.bannerTimer = null;
    }
    if (!this.banner) return;
    this.banner = null;
    this.notify();
  }

  private hideBannerIfText(text: string): void {
    if (this.banner && this.banner.text === text) this.hideBanner();
  }

  private setAudioState(text: string, kind = ""): void {
    this.audioStateText = text;
    this.audioStateKind = kind;
    this.notify();
  }

  private setConnection(kind: string, label: string): void {
    this.connectionKind = kind;
    this.connectionText = label;
  }

  private setListenerNotice(
    text: string,
    actionLabel = "",
    onAction: (() => void) | null = null,
    tone = "info",
  ): void {
    this.listenerNotice = {
      text,
      actionLabel: actionLabel || "",
      action: typeof onAction === "function" ? onAction : null,
      tone,
    };
    this.notify();
  }

  private hideListenerNotice(): void {
    if (!this.listenerNotice) return;
    this.listenerNotice = null;
    this.notify();
  }

  private listenerScope(ownerId: string): "self" | "tab" | "device" {
    const owner = String(ownerId || "");
    if (!owner) return "device";
    if (this.listenerId && owner === this.listenerId) return "self";
    if (this.listenerDevicePrefix && owner.startsWith(`${this.listenerDevicePrefix}-`)) return "tab";
    return "device";
  }

  private busyNoticeText(ownerId: string): string {
    const scope = this.listenerScope(ownerId || this.lastListenerOwnerId);
    if (scope === "self") return "This tab already controls audio.";
    if (scope === "tab") return "Another tab in this browser controls audio.";
    return "Another device controls audio.";
  }

  private takeoverCopy(ownerId: string): { title: string; text: string } {
    const scope = this.listenerScope(ownerId || this.lastListenerOwnerId);
    if (scope === "self") {
      return { title: "Reconnect audio?", text: "Reconnect playback in this tab." };
    }
    if (scope === "tab") {
      return {
        title: "Move audio from another tab?",
        text: "Taking over moves audio to this tab and may stop playback in the other tab.",
      };
    }
    return {
      title: "Move audio from another device?",
      text: "Taking over moves audio to this device and may stop playback on the other device.",
    };
  }

  openTakeoverDialog(onConfirm: (() => void) | null, message?: string): void {
    const copy = this.takeoverCopy(this.lastListenerOwnerId);
    this.takeover = {
      open: true,
      title: copy.title,
      text: message || copy.text,
      confirm: typeof onConfirm === "function" ? onConfirm : null,
    };
    this.notify();
  }

  closeTakeoverDialog(): void {
    if (!this.takeover.open) return;
    this.takeover = { open: false, title: "", text: "", confirm: null };
    this.notify();
  }

  confirmTakeover(): void {
    const action = this.takeover.confirm;
    this.closeTakeoverDialog();
    if (typeof action === "function") {
      try {
        const result = action() as unknown;
        if (result && typeof (result as Promise<unknown>).catch === "function") {
          (result as Promise<unknown>).catch(() => {});
        }
      } catch {
        // The action reports its own errors.
      }
    }
  }

  triggerNoticeAction(): void {
    const action = this.listenerNotice && this.listenerNotice.action;
    if (!action) return;
    try {
      const result = action() as unknown;
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch(() => {});
      }
    } catch {
      // The action reports its own errors.
    }
  }

  triggerTransportAction(): void {
    const action = this.transportNotice && this.transportNotice.action;
    if (!action) return;
    try {
      const result = action() as unknown;
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch(() => {});
      }
    } catch {
      // The action reports its own errors.
    }
  }

  // ---- listener lease -----------------------------------------------------

  private adoptLease(audioInfo: AudioPayload | undefined): void {
    if (!audioInfo || !audioInfo.leaseId) return;
    const generation = Number(audioInfo.generation) || 0;
    if (this.lease) {
      // While a lease is held, only the matching lease may update it. A stale
      // SSE snapshot from before a claim must not roll back the generation.
      if (String(audioInfo.leaseId) !== this.lease.leaseId) return;
      if (generation && this.lease.generation && generation < this.lease.generation) return;
    }
    const previous = this.lease;
    this.lease = {
      leaseId: String(audioInfo.leaseId),
      generation,
      streamPath:
        typeof audioInfo.streamPath === "string" && audioInfo.streamPath
          ? audioInfo.streamPath
          : this.lease
            ? this.lease.streamPath
            : "",
      state: this.lease ? this.lease.state : "active",
      recovery: this.lease ? this.lease.recovery : null,
    };
    this.leaseCheckedOnLoad = true;
    this.persistLease();
    this.handleLeaseChange(previous);
  }

  private applyClaimResult(data: ListenerClaimResult): void {
    if (!data || !data.leaseId) return;
    const previous = this.lease;
    this.lease = {
      leaseId: String(data.leaseId),
      generation: Number(data.generation) || 0,
      streamPath: typeof data.streamPath === "string" ? data.streamPath : "",
      state: data.state || "active",
      recovery: data.recovery || null,
    };
    this.listenerState = this.lease.state;
    this.lastListenerOwnerId = "";
    this.superseded = false;
    this.supersedeGraceUntil = Date.now() + 2000;
    this.leaseCheckedOnLoad = true;
    this.hideListenerNotice();
    this.persistLease();
    this.handleLeaseChange(previous);
  }

  private handleLeaseChange(previous: Lease | null): void {
    if (!this.webrtcSession) return;
    const next = this.lease;
    if (
      previous &&
      next &&
      previous.leaseId === next.leaseId &&
      previous.generation === next.generation
    ) {
      return;
    }
    if (this.audioWanted && !this.pendingPause && !this.superseded && !this.leaving && next) {
      // Never keep streaming under an old lease generation: close the stale
      // peer and start a fresh transport with the new lease (or HTTP fallback).
      this.raLog("lease change", "restart webrtc");
      this.startAudio({ recovery: this.audioLive });
    } else {
      this.discardAudio();
      this.notify();
    }
  }

  private async claimListenerNow(options: {
    takeover?: boolean;
    gapMs?: number;
    expectedLease?: string;
    expectedGeneration?: number;
  } = {}): Promise<ListenerClaimResult> {
    if (this.leaving) throw new Error("Page is closing");
    const { takeover = false, gapMs = 0, expectedLease = "", expectedGeneration = 0 } = options;
    if (
      expectedLease &&
      (!this.lease || this.lease.leaseId !== expectedLease || this.lease.generation !== expectedGeneration)
    ) {
      const changed = new Error("lease changed before refresh") as ApiError;
      changed.code = "lease-changed";
      throw changed;
    }
    this.getListenerId();
    const body: Record<string, unknown> = {
      listenerId: this.listenerId,
      takeover: Boolean(takeover),
      gapMs: Math.round(clampNumber(gapMs, 0, 600000, 0)),
    };
    if (this.lease && this.lease.leaseId && this.lease.generation) {
      // Proof that this tab actually holds the current listening lease; a bare
      // listener id is public and cannot rotate a live session.
      body.leaseId = this.lease.leaseId;
      body.generation = this.lease.generation;
    }
    this.lastClaimAt = Date.now();
    try {
      const data = await this.api<ListenerClaimResult>("/api/listener/claim", {
        method: "POST",
        timeoutMs: 12000,
        body: JSON.stringify(body),
      });
      this.applyClaimResult(data);
      this.raLog("claim", `state=${this.lease ? this.lease.state : ""} gen=${this.lease ? this.lease.generation : 0}`);
      return data;
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (err && (err.status === 404 || err.status === 405 || err.status === 501)) {
        err.unsupported = true;
      }
      if (err && err.status === 409 && /busy/i.test(err.message || "")) {
        err.listenerBusy = true;
        if (err.listener && err.listener.listenerId) this.lastListenerOwnerId = String(err.listener.listenerId);
        if (err.listener && err.listener.state) this.listenerState = err.listener.state;
        // Another listener owns the lease; the stored lease is no longer ours.
        this.clearLease();
      }
      if (err && err.status === 409 && /superseded/i.test(err.message || "")) {
        const owner = err.listener && err.listener.listenerId;
        if (!takeover && owner && owner === this.listenerId) {
          // The server lease belongs to this same listener (for example the
          // claim response was lost). Reclaim it explicitly instead of showing
          // a bogus "another listener" notice.
          return this.claimListenerNow({ takeover: true, gapMs });
        }
        if (owner) this.lastListenerOwnerId = String(owner);
        this.handleSuperseded(owner);
      }
      throw error;
    }
  }

  private claimListener(options: {
    takeover?: boolean;
    gapMs?: number;
    expectedLease?: string;
    expectedGeneration?: number;
  } = {}): Promise<ListenerClaimResult> {
    const run = () => this.claimListenerNow(options);
    const next = this.claimChain.then(run, run);
    this.claimChain = next.catch(() => {});
    return next;
  }

  private showListenerBusy(
    onTakeover?: () => void | Promise<void>,
    listener?: ListenerInfo | null,
  ): void {
    if (listener && listener.listenerId) this.lastListenerOwnerId = String(listener.listenerId);
    this.setListenerNotice(
      this.busyNoticeText(this.lastListenerOwnerId),
      "Take over",
      () =>
        this.openTakeoverDialog(() =>
          onTakeover ? onTakeover() : this.takeOverAndListen({ sendPlay: true }),
        ),
    );
    this.raLog("listener busy");
  }

  private handleSuperseded(ownerId?: string): void {
    if (ownerId) this.lastListenerOwnerId = String(ownerId);
    if (this.leaving) {
      this.clearLease();
      return;
    }
    if (this.superseded) return;
    this.superseded = true;
    this.audioWanted = false;
    this.audioInterrupted = true;
    this.needsExplicitPlay = true;
    this.pendingTrackBoundary = null;
    this.clearPendingPause();
    this.cancelRecovery();
    this.recoveryWindowStart = 0;
    this.discardAudio();
    this.clearTransportTrouble(false);
    this.clearLease();
    const scope = this.listenerScope(this.lastListenerOwnerId);
    const where = scope === "tab" ? "another tab" : scope === "self" ? "this tab" : "another device";
    this.setAudioState(`Audio moved to ${where}. Press play or take over.`, "error");
    this.setListenerNotice(
      scope === "tab"
        ? "Audio moved to another tab."
        : scope === "self"
          ? "Listener session changed in this tab."
          : "Audio moved to another device.",
      "Take over",
      () => this.openTakeoverDialog(() => this.takeOverAndListen({ sendPlay: true })),
    );
    this.raLog("superseded");
    this.notify();
  }

  private async releaseClaimedLease(expectedLeaseId: string, reason: string): Promise<void> {
    if (!expectedLeaseId || !this.lease || this.lease.leaseId !== expectedLeaseId) return;
    const generation = Number(this.lease.generation) || 0;
    if (!generation) return;
    try {
      await this.api("/api/listener/release", {
        method: "POST",
        timeoutMs: 3000,
        body: JSON.stringify({ leaseId: expectedLeaseId, generation, reason: reason || "start-failed" }),
      });
    } catch {
      // Best effort; the server also expires active claims that never attach.
    }
    if (this.lease && this.lease.leaseId === expectedLeaseId && Number(this.lease.generation) === generation) {
      this.clearLease();
      if (!this.superseded) this.listenerState = "none";
    }
  }

  private async takeOverAndListen({ sendPlay = false }: { sendPlay?: boolean } = {}): Promise<void> {
    if (this.pending) return;
    let claimedLeaseId = "";
    this.setPending(true);
    try {
      await this.claimListener({ takeover: true, gapMs: 0 });
      claimedLeaseId = this.lease && this.lease.leaseId ? this.lease.leaseId : "";
      this.hideListenerNotice();
      if (sendPlay) {
        const version = this.nextIntentVersion();
        this.clearPendingPause();
        const data = await this.api<StatePayload>("/api/play", {
          method: "POST",
          body: JSON.stringify({ intent: { version, source: INTENT_SOURCE_USER } }),
        });
        this.applyState(data);
        if (this.superseded) return;
      }
      this.superseded = false;
      this.needsExplicitPlay = false;
      this.audioWanted = true;
      this.audioInterrupted = false;
      this.frozenPositionMs = null;
      if (this.transportPreference !== "http" && this.webrtcServerEnabled === null) {
        await this.loadWebRtcStatus();
        if (!this.audioWanted || this.superseded) return;
      }
      this.startAudio();
      this.raLog("claim", "takeover");
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (
        claimedLeaseId &&
        !this.audioLive &&
        !(err && (err.status === 401 || err.status === 409))
      ) {
        await this.releaseClaimedLease(claimedLeaseId, "takeover-failed");
      }
      this.handleCommandError(error, "Take over");
    } finally {
      this.setPending(false);
    }
  }

  private async ensureListenerForPlay(): Promise<{ ready: boolean; claimed: boolean }> {
    if (!this.phase3) return { ready: true, claimed: false };
    if (this.leaseRefreshPromise) {
      try {
        await this.leaseRefreshPromise;
      } catch {
        // A failed refresh leaves the stored lease for Play to re-claim.
      }
    }
    if (this.lease && !this.superseded && this.listenerState === "active") {
      return { ready: true, claimed: false };
    }
    try {
      await this.claimListener({ takeover: false, gapMs: 0 });
      return { ready: true, claimed: true };
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (err && err.unsupported) {
        this.phase3 = false;
        this.sseDisabled = true;
        this.clearLease();
        this.stopEvents();
        this.schedulePoll();
        return { ready: true, claimed: false };
      }
      if (err && err.status === 401) return { ready: false, claimed: false };
      if (err && err.status === 409 && /superseded/i.test(err.message || "")) {
        return { ready: false, claimed: false };
      }
      if (err && err.status === 409 && /busy/i.test(err.message || "")) {
        this.showListenerBusy(() => this.takeOverAndListen({ sendPlay: true }), err.listener);
        return { ready: false, claimed: false };
      }
      this.setAudioState("Could not start listening. Press play to retry.", "error");
      return { ready: false, claimed: false };
    }
  }

  private async refreshLeaseOnLoad(): Promise<void> {
    if (!this.lease || this.superseded || this.leaving || !this.phase3) return;
    const expectedLease = this.lease.leaseId;
    const expectedGeneration = this.lease.generation;
    if (!expectedLease || !expectedGeneration) return;
    // The lease may have been replaced by a Play claim while this async refresh
    // was queued; never rotate a lease this refresh did not start with.
    if (this.lease.leaseId !== expectedLease || this.lease.generation !== expectedGeneration) return;
    const run = this.claimListener({
      takeover: false,
      gapMs: 600000,
      expectedLease,
      expectedGeneration,
    }).then(() => undefined);
    this.leaseRefreshPromise = run;
    try {
      // A large gap suppresses server-side auto-resume; audio still only
      // starts on an explicit Play after a reload.
      await run;
    } catch (error) {
      const err = error as ApiError;
      if (err && err.unsupported) {
        this.phase3 = false;
        this.sseDisabled = true;
        this.clearLease();
        this.stopEvents();
        this.schedulePoll();
      }
      // Busy/network failures are silent here; Play shows the takeover UI.
    } finally {
      if (this.leaseRefreshPromise === run) this.leaseRefreshPromise = null;
    }
  }

  // ---- SSE ----------------------------------------------------------------

  private renderLiveStatus(): void {
    const show = this.phase3 && !this.leaving && !this.sseDisabled && this.sseState === "error";
    if (this.liveStatusVisible !== show) {
      this.liveStatusVisible = show;
      this.notify();
    }
  }

  private stopEvents(): void {
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (!this.sse) return;
    try {
      this.sse.close();
    } catch {
      // Ignore.
    }
    this.sse = null;
  }

  private handleSseEvent(name: string, event: MessageEvent): void {
    this.sseEvents += 1;
    if (event && event.lastEventId) this.lastEventId = event.lastEventId;
    let payload: unknown = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (name === "state") {
      this.sseState = "open";
      this.sseFailedSince = 0;
      this.sseProbed = false;
      this.renderLiveStatus();
      if (this.sseNeedsResync) {
        const staleWarning = this.banner && this.banner.text;
        this.sseNeedsResync = false;
        if (staleWarning) this.hideBannerIfText(staleWarning);
        this.hideBannerIfText("Connection problem. Retrying\u2026");
        this.hideBannerIfText("Live updates reconnecting\u2026");
      }
      this.applyState(payload as StatePayload);
      void this.retryPendingPause();
    } else if (name === "position") {
      this.applyPositionPayload(payload as Record<string, unknown>);
    } else if (name === "listener") {
      this.applyListenerPayload(payload as Record<string, unknown>);
    }
  }

  private applyPositionPayload(payload: Record<string, unknown> | null): void {
    if (!payload || typeof payload !== "object") return;
    if (Date.parse(String(payload.serverTime)) < Date.parse(this.anchorServerTime)) return;
    const key = String(payload.trackKey || "");
    if (key && this.stateTrackKey && key !== this.stateTrackKey && key !== this.displayedTrackKey) {
      // A late position event for the previous track must not move the bar
      // backwards after the UI has switched.
      return;
    }
    if (Number.isFinite(Number(payload.positionMs))) {
      // The position belongs to serverTime, not receipt time. Compensate for
      // transport age (bounded) before starting interpolation.
      let age = 0;
      if (payload.serverTime) {
        const sent = Date.parse(String(payload.serverTime));
        if (Number.isFinite(sent)) age = clampNumber(Date.now() - sent, 0, 5000, 0);
      }
      this.anchorPositionMs = Number(payload.positionMs) + (payload.playing ? age : 0);
      this.anchorAt = performance.now();
    }
    if (Number.isFinite(Number(payload.latencyHintMs))) {
      this.latencyHintMs = Math.round(
        clampNumber(payload.latencyHintMs, 0, 5000, this.latencyHintMs),
      );
    }
    if (payload.serverTime) this.anchorServerTime = String(payload.serverTime);
    this.notify();
  }

  private applyListenerPayload(payload: Record<string, unknown> | null): void {
    if (!payload || typeof payload !== "object") return;
    const listener =
      payload.listener && typeof payload.listener === "object"
        ? (payload.listener as ListenerInfo)
        : (payload as ListenerInfo);
    if (listener.state) this.listenerState = listener.state;
    if (listener.listenerId) this.lastListenerOwnerId = String(listener.listenerId);
    else if (listener.state === "none") this.lastListenerOwnerId = "";
    const intentSource =
      payload.intent && typeof payload.intent === "object"
        ? (payload.intent as IntentPayload)
        : (listener as { intent?: IntentPayload }).intent;
    if (intentSource && intentSource.kind) {
      const version = Number.isFinite(Number(intentSource.version))
        ? Number(intentSource.version)
        : Number(payload.intentVersion);
      this.absorbIntentVersion(version);
      if (this.pauseIntentSatisfied(intentSource)) {
        this.clearPendingPause();
        this.setAudioState("Paused", "");
      }
      if (
        intentSource.kind === "pause" &&
        this.audioWanted &&
        !this.pendingPause &&
        String(intentSource.source || "") === INTENT_SOURCE_USER &&
        (!Number.isFinite(version) || version >= this.intentVersion)
      ) {
        this.pauseLocallyFromServer();
      }
      if (
        intentSource.kind === "play" &&
        String(intentSource.source || "") === INTENT_SOURCE_USER &&
        !this.audioWanted
      ) {
        this.resumeFromRemotePlayIntent();
      }
    }
    this.absorbIntentVersion(payload.intentVersion);
    if (
      this.lease &&
      listener.listenerId &&
      this.listenerId &&
      listener.listenerId !== this.listenerId &&
      listener.state === "active" &&
      Date.now() > this.supersedeGraceUntil
    ) {
      this.handleSuperseded(listener.listenerId);
      return;
    }
    if (listener.state === "expired" && this.audioWanted && !this.pendingPause) {
      this.stopForExpired();
    }
    this.renderLiveStatus();
    this.notify();
  }

  private startEvents(): void {
    if (this.sse || this.sseDisabled || this.forcePolling || this.leaving || !this.phase3) return;
    if (typeof window.EventSource !== "function") {
      this.sseDisabled = true;
      this.sseState = "error";
      this.renderLiveStatus();
      this.schedulePoll();
      return;
    }
    this.sseState = "connecting";
    this.sseFailedSince = 0;
    this.renderLiveStatus();
    try {
      this.sse = new window.EventSource("/api/events");
    } catch {
      this.sse = null;
      this.sseState = "error";
      this.sseFailedSince = Date.now();
      this.renderLiveStatus();
      this.schedulePoll();
      return;
    }

    this.sse.onopen = () => {
      this.sseState = "open";
      this.sseNeedsResync = true;
      this.sseProbed = false;
      if (this.sseFailed) {
        this.reconnects += 1;
        this.sseFailed = false;
      }
      this.sseFailedSince = 0;
      if (this.pollTimer) {
        clearTimeout(this.pollTimer);
        this.pollTimer = null;
      }
      this.renderLiveStatus();
      this.notify();
      this.raLog("sse open");
      void this.retryPendingPause();
      if (
        this.audioWanted &&
        !this.audioLive &&
        !this.pendingPause &&
        !this.superseded &&
        !this.rtcGesturePending &&
        !this.httpGesture
      ) {
        this.beginRecoveryEpisode();
        this.recoveryAttempts = 0;
        this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
        this.scheduleRecovery();
      }
    };

    this.sse.onerror = () => {
      if (this.leaving) return;
      this.sseState = "error";
      this.sseFailed = true;
      this.sseNeedsResync = true;
      if (!this.sseFailedSince) this.sseFailedSince = Date.now();
      this.renderLiveStatus();
      this.notify();
      this.raLog("sse error");
      this.lastError = "sse error";
      // SSE failure is not an audio failure: the media element is untouched.
      if (!this.sseProbeTimer && !this.sseProbed) {
        this.sseProbed = true;
        this.sseProbeTimer = setTimeout(() => {
          this.sseProbeTimer = null;
          void this.pollState();
        }, 1500);
      }
      this.schedulePoll();
      // A network error leaves EventSource in CONNECTING and it retries on its
      // own. An HTTP error or a closed stream leaves it CLOSED (fatal per the
      // EventSource algorithm), so recreate it explicitly.
      if (this.sse && this.sse.readyState === 2 && !this.sseReconnectTimer) {
        this.stopEvents();
        const delay = 3000 + Math.floor(Math.random() * 2000);
        this.sseReconnectTimer = setTimeout(() => {
          this.sseReconnectTimer = null;
          if (!this.leaving && !this.sseDisabled) this.startEvents();
        }, delay);
      }
    };

    this.sse.addEventListener("state", (event) => this.handleSseEvent("state", event as MessageEvent));
    this.sse.addEventListener("position", (event) =>
      this.handleSseEvent("position", event as MessageEvent),
    );
    this.sse.addEventListener("listener", (event) =>
      this.handleSseEvent("listener", event as MessageEvent),
    );
  }

  diagSnapshot(): Record<string, unknown> {
    return {
      listenerId: this.listenerId,
      leaseId: this.lease ? this.lease.leaseId : "",
      generation: this.lease ? this.lease.generation : 0,
      listenerState: this.listenerState,
      superseded: this.superseded,
      sseState: this.sseState,
      sseEvents: this.sseEvents,
      lastEventId: this.lastEventId,
      audioWanted: this.audioWanted,
      audioLive: this.audioLive,
      audioInterrupted: this.audioInterrupted,
      audioCurrentTime: this.audio ? Number(this.audio.currentTime) || 0 : 0,
      audioBufferedEnd: this.bufferedEnd(),
      audioPaused: this.audio ? Boolean(this.audio.paused) : true,
      audioSrc: this.audio ? this.audio.currentSrc || this.audio.getAttribute("src") || "" : "",
      lastAudioProgressAt: this.lastAudioProgressAt,
      recoveryWindowStart: this.recoveryWindowStart,
      recoveryGapMs: this.recoveryWindowStart ? this.recoveryGapMs() : 0,
      recoveryAttempts: this.recoveryAttempts,
      estimatedLatencyMs: this.serverLatencyMs(),
      displayedPositionMs: this.currentDisplayedPosition(),
      serverPositionMs: this.anchorPositionMs,
      trackKey: this.displayedTrackKey || this.stateTrackKey,
      intentVersion: this.intentVersion,
      pendingPause: this.pendingPause
        ? { version: this.pendingPause.version, at: this.pendingPause.at }
        : null,
      reconnects: this.reconnects,
      lastClaimAt: this.lastClaimAt,
      lastError: this.lastError,
      transport: this.activeTransport,
      transportPreference: this.transportPreference,
      webrtcPreferred: this.webrtcPreferred,
      webrtcEnabledOnServer: this.webrtcServerEnabled,
      webrtcFallback: this.webrtcFallback,
      webrtcFallbackReason: this.webrtcFallbackReason,
      webrtcPeerOpen: this.webrtcSession !== null,
      webrtcLatencyMs: this.transportLatencyMs,
      webrtcStatsAt: this.webrtcStatsAt,
      webrtcLossPercent: this.webrtcWindow ? this.webrtcWindow.lossPercent : null,
      webrtcConcealmentPercent: this.webrtcWindow ? this.webrtcWindow.concealmentPercent : null,
      transportTrouble: this.transportTroubleKind,
      networkChangedAt: this.networkChangeAt,
    };
  }

  // ---- lifecycle / login QR ----------------------------------------------

  private syncLifecycle(lifecycle: LifecycleStatus, _playback: string): void {
    if (lifecycle && lifecycle.error && lifecycle.error !== this.lifecycleErrorShown) {
      this.lifecycleErrorShown = lifecycle.error;
      this.showBanner(`Lifecycle: ${lifecycle.error}`, "error");
    }
  }

  applyLifecycle(status: LifecycleStatus): void {
    if (!status || !status.state) return;
    if (this.state) {
      this.state.lifecycle = status;
      this.state.playback = resolvePlayback(this.state, status);
    }
    const playback = (this.state && this.state.playback) || status.state;
    this.syncLifecycle(status, playback);
    this.syncLoginPanel(playback);
    this.notify();
  }

  private stopLoginQR(): void {
    if (this.loginQRTimer) {
      clearTimeout(this.loginQRTimer);
      this.loginQRTimer = null;
    }
    this.loginQRBusy = false;
    this.loginQRGeneration += 1;
  }

  private clearLoginQR(): void {
    if (
      this.loginQR.image === "" &&
      this.loginQR.status === "Preparing login code\u2026" &&
      this.loginQR.loginUrl === "" &&
      !this.loginQR.retryVisible
    ) {
      return;
    }
    this.loginQR = {
      image: "",
      status: "Preparing login code\u2026",
      loginUrl: "",
      retryVisible: false,
    };
    this.notify();
  }

  setMenuOpen(open: boolean): void {
    if (this.menuOpen === open) return;
    this.menuOpen = open;
    this.notify();
  }

  closeMenu(): void {
    this.setMenuOpen(false);
  }

  private syncLoginPanel(playback: string): void {
    const login = playback === "login_required";
    if (login && this.menuOpen) this.setMenuOpen(false);
    if (!login) {
      this.stopLoginQR();
      this.clearLoginQR();
      return;
    }
    if (!this.loginQRTimer && !this.loginQRBusy) void this.loadLoginQR();
  }

  private scheduleLoginQR(delay: number, stateChecks = 0): void {
    if (this.loginQRTimer) clearTimeout(this.loginQRTimer);
    const generation = this.loginQRGeneration;
    this.loginQRTimer = setTimeout(async () => {
      if (!this.state || this.state.playback !== "login_required") return;
      if (document.hidden) {
        this.scheduleLoginQR(LOGIN_QR_REFRESH_MS);
        return;
      }
      if (stateChecks > 0) {
        if (await this.stillNeedsLoginQR(generation)) this.scheduleLoginQR(1000, stateChecks - 1);
        return;
      }
      this.loginQRTimer = null;
      void this.loadLoginQR();
    }, delay);
  }

  // Spotify can remove the code before the next playback event arrives.
  // Only a fresh server state can distinguish approval from a QR outage.
  private checkLoginAfterQR(): void {
    this.loginQR = { image: "", loginUrl: "", status: "Checking Spotify sign-in…", retryVisible: false };
    // Check once a second until the next regular QR refresh.
    this.scheduleLoginQR(1000, 4);
    this.notify();
  }

  private async stillNeedsLoginQR(generation: number): Promise<boolean> {
    const state = await this.api<StatePayload>("/api/state").catch(() => null);
    if (generation !== this.loginQRGeneration || !this.loginRequired) return false;
    if (state?.playback && state.playback !== "login_required") {
      this.applyState(state);
      return false;
    }
    return true;
  }

  async loadLoginQR(): Promise<void> {
    if (this.loginQRBusy || !this.state || this.state.playback !== "login_required") return;
    this.loginQRBusy = true;
    const generation = ++this.loginQRGeneration;
    if (this.loginQRTimer) {
      clearTimeout(this.loginQRTimer);
      this.loginQRTimer = null;
    }
    try {
      const data = await this.api<{ image?: string; loginUrl?: string; capturedAt?: string }>(
        "/api/login/qr",
        { timeoutMs: 12000 },
      );
      if (generation !== this.loginQRGeneration || !this.state || this.state.playback !== "login_required") {
        return;
      }
      if (data && data.image) {
        this.loginQR = {
          image: `data:image/png;base64,${data.image}`,
          status: "Scan with the Spotify app.",
          loginUrl: data.loginUrl || "",
          retryVisible: false,
        };
      } else {
        if (!(await this.stillNeedsLoginQR(generation))) return;
        if (this.loginQR.image) return this.checkLoginAfterQR();
        this.loginQR = {
          image: "",
          status: "Login code unavailable. Retrying\u2026",
          loginUrl: (data && data.loginUrl) || "",
          retryVisible: true,
        };
      }
      this.notify();
      this.scheduleLoginQR(LOGIN_QR_REFRESH_MS);
    } catch (error) {
      if (generation !== this.loginQRGeneration || !this.state || this.state.playback !== "login_required") {
        return;
      }
      const err = error as ApiError;
      if (err && err.status === 401) {
        this.scheduleLoginQR(LOGIN_QR_REFRESH_MS);
        return;
      }
      if (err?.status !== 429 && !(await this.stillNeedsLoginQR(generation))) return;
      if (this.loginQR.image && (err?.status === 503 || err?.status === 409)) {
        return this.checkLoginAfterQR();
      }
      let text = "Could not read the Spotify login code. Retrying\u2026";
      if (err && err.name === "AbortError") {
        text = "The login code took too long. Retrying\u2026";
      } else if (err && err.status === 429) {
        text = "Waiting for the next login code\u2026";
      } else if (err && err.status === 503) {
        text = "The login code is not available yet. Retrying\u2026";
      }
      this.loginQR = {
        loginUrl: "",
        image: "",
        status: text,
        retryVisible: true,
      };
      this.notify();
      this.scheduleLoginQR(LOGIN_QR_RETRY_MS);
    } finally {
      if (generation === this.loginQRGeneration) this.loginQRBusy = false;
    }
  }

  retryLoginQR(): void {
    if (this.state && this.state.playback === "login_required") void this.loadLoginQR();
  }

  // ---- discovery: home ----------------------------------------------------

  private setHomeStatus(text: string, tone: StatusState["tone"] = "", actions?: StatusAction[]): void {
    this.homeStatus = text ? { text, tone, actions } : null;
  }

  private renderHome(): void {
    if (!this.homeCache || !this.homeCache.available) {
      const message =
        (this.homeCache && this.homeCache.error) || "Discovery is unavailable. Basic playback still works.";
      const actions: StatusAction[] = [
        { label: "Retry", run: () => void this.loadHome(true) },
      ];
      if (this.state && this.state.lifecycle && this.state.lifecycle.state !== "ready") {
        actions.push({
          label: "Start Spotify",
          run: () => void this.startSpotifyForHome(),
        });
      }
      this.setHomeStatus(message, "error", actions);
      this.notify();
      return;
    }
    this.setHomeStatus("", "");
    this.notify();
  }

  async loadHome(force = false): Promise<void> {
    if (!this.state) {
      this.setHomeStatus("Connecting\u2026", "");
      this.notify();
      return;
    }
    const lifecycle = this.state.lifecycle ? this.state.lifecycle.state : "unavailable";
    if (this.state.playback === "login_required") {
      this.setHomeStatus("Sign in to Spotify to load your library.", "info");
      this.notify();
      return;
    }
    if (lifecycle === "starting" || this.state.playback === "starting") {
      this.setHomeStatus("Spotify is starting\u2026", "info");
      this.notify();
      return;
    }
    if (lifecycle === "stopping") {
      this.setHomeStatus("Spotify is stopping\u2026", "info");
      this.notify();
      return;
    }
    if (lifecycle === "stopped" || lifecycle === "failed") {
      this.setHomeStatus("Start Spotify to load your music.", "info", [
        { label: "Start Spotify", run: () => void this.startSpotifyForHome() },
      ]);
      this.notify();
      return;
    }
    if (this.homeCache && this.homeCache.available === true && !force) {
      this.renderHome();
      if (this.homeCacheStale) {
        this.homeCacheStale = false;
        void this.loadHome(true);
      } else {
        void this.loadRecommendations(false);
      }
      return;
    }
    if (this.homeBusy) return;
    this.homeBusy = true;
    this.setHomeStatus("Loading your music\u2026", "");
    this.notify();
    try {
      const data = await this.api<HomeData>("/api/home", { timeoutMs: 25000 });
      this.homeCache = data;
      if (data.available === true) writeCachedData(CACHE_HOME_KEY, data);
      this.renderHome();
      if (data.available === true) void this.loadRecommendations(force);
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.homeCache = { available: false, error: discoveryErrorText(error, "Home") };
      this.renderHome();
    } finally {
      this.homeBusy = false;
      this.homeCacheStale = false;
    }
  }

  // ---- discovery: listening history --------------------------------------

  private setHistoryStatus(
    text: string,
    tone: StatusState["tone"] = "",
    actions?: StatusAction[],
  ): void {
    this.historyStatus = text ? { text, tone, actions } : null;
  }

  private renderHistory(): void {
    if (!this.historyCache || !this.historyCache.available) {
      const message =
        (this.historyCache && this.historyCache.error) ||
        "Discovery is unavailable. Basic playback still works.";
      const actions: StatusAction[] = [
        { label: "Retry", run: () => void this.loadHistory(true) },
      ];
      if (this.state && this.state.lifecycle && this.state.lifecycle.state !== "ready") {
        actions.push({
          label: "Start Spotify",
          run: () => void this.ensureSpotifyReady().then(() => this.loadHistory(true)),
        });
      }
      this.setHistoryStatus(message, "error", actions);
      this.notify();
      return;
    }
    this.setHistoryStatus("", "");
    this.notify();
  }

  private finishHistoryIdle(): void {
    const resolve = this.resolveHistoryIdle;
    this.resolveHistoryIdle = null;
    this.historyIdle = null;
    if (resolve) resolve();
  }

  async loadHistory(force = false): Promise<void> {
    if (this.historyBusy) {
      const idle = this.historyIdle;
      if (idle) await idle;
      return;
    }
    if (!this.state) {
      this.setHistoryStatus("Connecting\u2026", "");
      this.notify();
      return;
    }
    const lifecycle = this.state.lifecycle ? this.state.lifecycle.state : "unavailable";
    if (this.state.playback === "login_required") {
      this.setHistoryStatus("Sign in to Spotify to load your history.", "info");
      this.notify();
      return;
    }
    if (lifecycle === "starting") {
      this.setHistoryStatus("Spotify is starting\u2026", "info");
      this.notify();
      return;
    }
    if (lifecycle === "stopping") {
      this.setHistoryStatus("Spotify is stopping\u2026", "info");
      this.notify();
      return;
    }
    if (lifecycle === "stopped" || lifecycle === "failed") {
      this.setHistoryStatus("Start Spotify to load your history.", "info", [
        {
          label: "Start Spotify",
          run: () => void this.ensureSpotifyReady().then(() => this.loadHistory(true)),
        },
      ]);
      this.notify();
      return;
    }
    if (this.historyCache && this.historyCache.available && !force) {
      if (this.historyCacheStale) {
        if (this.historyStatus?.tone === "error") return;
        return this.loadHistory(true);
      }
      this.renderHistory();
      return;
    }
    const existing =
      this.historyCache && this.historyCache.available ? this.historyCache : null;
    const targetLimit = existing ? historyWindowLimit(existing) : HISTORY_PAGE_SIZE;
    this.historyBusy = true;
    this.historySeq += 1;
    const seq = this.historySeq;
    this.historyLoadingMore = false;
    this.historyIdle = new Promise<void>((resolve) => {
      this.resolveHistoryIdle = resolve;
    });
    this.setHistoryStatus("Loading history\u2026", "");
    this.notify();
    try {
      const data = await this.api<HistoryData>(
        `/api/history?offset=0&limit=${targetLimit}`,
        { timeoutMs: 25000 },
      );
      if (seq !== this.historySeq) return;
      const page = normalizeHistoryPage(data, 0, targetLimit);
      if (!page.available) {
        const message = page.error || "Discovery is unavailable. Basic playback still works.";
        if (this.historyCache && this.historyCache.available) {
          this.setHistoryStatus(message, "error", [
            { label: "Retry", run: () => void this.loadHistory(true) },
          ]);
          this.notify();
        } else {
          this.historyCache = { available: false, error: message };
          this.renderHistory();
        }
        return;
      }
      this.historyCache = page;
      this.historyCacheStale = false;
      writeCachedData(CACHE_HISTORY_KEY, page);
      this.renderHistory();
    } catch (error) {
      if (seq !== this.historySeq) return;
      const err = error as ApiError;
      if (err && err.status === 401) return;
      const message = discoveryErrorText(error, "History");
      if (this.historyCache && this.historyCache.available) {
        this.setHistoryStatus(message, "error", [
          { label: "Retry", run: () => void this.loadHistory(true) },
        ]);
        this.notify();
      } else {
        this.historyCache = { available: false, error: message };
        this.renderHistory();
      }
    } finally {
      if (seq === this.historySeq) {
        this.historyBusy = false;
        this.finishHistoryIdle();
      }
    }
  }

  async loadMoreHistory(): Promise<void> {
    if (this.historyLoadingMore) return;
    if (this.historyBusy) {
      const idle = this.historyIdle;
      if (idle) await idle;
    }
    if (this.historyLoadingMore || this.historyBusy) return;
    const current = this.historyCache;
    if (
      !current ||
      current.available !== true ||
      !current.hasMore
    ) {
      return;
    }
    const windowLimit = historyWindowLimit(current);
    if (windowLimit >= HISTORY_MAX_LIMIT) return;
    const targetLimit = Math.min(HISTORY_MAX_LIMIT, windowLimit + HISTORY_PAGE_SIZE);
    const seq = this.historySeq;
    this.historyLoadingMore = true;
    this.setHistoryStatus("", "");
    this.notify();
    try {
      const data = await this.api<HistoryData>(
        `/api/history?offset=0&limit=${targetLimit}`,
        { timeoutMs: 25000 },
      );
      if (seq !== this.historySeq) return;
      const page = normalizeHistoryPage(data, 0, targetLimit);
      if (!page.available) {
        this.setHistoryStatus(
          page.error || "Discovery is unavailable. Basic playback still works.",
          "error",
          [{ label: "Retry", run: () => void this.loadMoreHistory() }],
        );
        this.notify();
        return;
      }
      this.historyCache = page;
      this.historyCacheStale = false;
      writeCachedData(CACHE_HISTORY_KEY, page);
      this.setHistoryStatus("", "");
      this.notify();
    } catch (error) {
      if (seq !== this.historySeq) return;
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.setHistoryStatus(discoveryErrorText(error, "History"), "error", [
        { label: "Retry", run: () => void this.loadMoreHistory() },
      ]);
      this.notify();
    } finally {
      if (seq === this.historySeq) {
        this.historyLoadingMore = false;
        this.notify();
      }
    }
  }

  async loadRecommendations(force = false): Promise<void> {
    if (this.recommendationsBusy) return;
    if (this.recommendationsLoaded && !force) return;
    if (!this.state) return;
    const lifecycle = this.state.lifecycle ? this.state.lifecycle.state : "unavailable";
    if (this.state.playback === "login_required") return;
    if (lifecycle === "starting" || lifecycle === "stopping" || lifecycle === "stopped" || lifecycle === "failed") {
      return;
    }
    this.recommendationsBusy = true;
    try {
      const data = await this.api<RecommendationsData>("/api/recommendations", { timeoutMs: 25000 });
      if (this.disposed) return;
      if (data && data.available === true) {
        const sections = Array.isArray(data.sections) ? data.sections : [];
        this.recommendations = sections;
        this.recommendationsLoaded = true;
        this.notify();
      }
      // Unavailable shelves leave the retry latch open so a later Home visit
      // can try again; only a successful response is marked loaded.
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      // Shelf failures degrade silently and remain retryable on a later visit.
    } finally {
      this.recommendationsBusy = false;
    }
  }

  // ---- discovery: search --------------------------------------------------

  private renderSearch(data: SearchResults): void {
    this.searchResults = data;
    const tracks = (data && data.tracks) || [];
    const artists = (data && data.artists) || [];
    const albums = (data && data.albums) || [];
    const playlists = (data && data.playlists) || [];
    const total = tracks.length + artists.length + albums.length + playlists.length;
    this.searchEmptyVisible = total === 0;
    if (!total) {
      this.searchEmptyText = data && data.query
        ? `No results for \u201c${data.query}\u201d.`
        : DEFAULT_SEARCH_EMPTY;
    } else {
      this.searchEmptyText = DEFAULT_SEARCH_EMPTY;
    }
    this.searchStatus = null;
    this.notify();
  }

  private async runSearch(query: string, seq: number): Promise<void> {
    if (seq !== this.searchSeq) return;
    if (Date.now() < this.searchCooldownUntil) {
      const seconds = Math.ceil((this.searchCooldownUntil - Date.now()) / 1000);
      this.searchBusy = false;
      this.searchStatus = { text: `Too many searches. Try again in ${seconds}s.`, tone: "error" };
      this.notify();
      return;
    }
    this.searchBusy = true;
    this.searchStatus = { text: "Searching\u2026", tone: "" };
    this.searchEmptyVisible = false;
    this.notify();
    const ready = await this.ensureDiscovery();
    if (seq !== this.searchSeq) return;
    if (!ready) {
      this.searchBusy = false;
      this.searchStatus = {
        text:
          this.state && this.state.playback === "login_required"
            ? "Sign in to Spotify to search."
            : "Spotify is not ready.",
        tone: "error",
        actions: [{ label: "Retry", run: () => void this.runSearch(query, seq) }],
      };
      this.notify();
      return;
    }
    const controller = new AbortController();
    this.searchAbort = controller;
    try {
      const data = await this.api<SearchResults>(`/api/search?q=${encodeURIComponent(query)}`, {
        signal: controller.signal,
        timeoutMs: 25000,
      });
      if (seq !== this.searchSeq) return;
      this.searchBusy = false;
      this.renderSearch(data);
    } catch (error) {
      if (seq !== this.searchSeq || (error instanceof DOMException && error.name === "AbortError")) return;
      this.searchBusy = false;
      const err = error as ApiError;
      if (err && err.status === 401) return;
      if (err && err.status === 429) {
        const seconds = Math.max(1, Math.ceil(Number(err.retryAfter) || 1));
        this.searchCooldownUntil = Date.now() + seconds * 1000;
      }
      const nextSeq = ++this.searchSeq;
      this.searchStatus = {
        text: discoveryErrorText(error, "Search"),
        tone: "error",
        actions: [{ label: "Retry", run: () => void this.runSearch(query, nextSeq) }],
      };
      this.notify();
    } finally {
      if (this.searchAbort === controller) this.searchAbort = null;
    }
  }

  onSearchInputValue(value: string): void {
    this.searchQuery = value;
    const query = value.trim();
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.searchSeq += 1;
    this.searchBusy = false;
    const seq = this.searchSeq;
    if (this.searchAbort) {
      this.searchAbort.abort();
      this.searchAbort = null;
    }
    if (!query) {
      this.searchResults = null;
      this.searchEmptyVisible = true;
      this.searchEmptyText = DEFAULT_SEARCH_EMPTY;
      this.searchStatus = null;
      this.notify();
      return;
    }
    if (Date.now() < this.searchCooldownUntil) {
      const seconds = Math.ceil((this.searchCooldownUntil - Date.now()) / 1000);
      this.searchStatus = { text: `Too many searches. Try again in ${seconds}s.`, tone: "error" };
      this.notify();
      return;
    }
    this.notify();
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.runSearch(query, seq);
    }, 350);
  }

  submitSearch(): void {
    const query = this.searchQuery.trim();
    if (!query) return;
    if (Date.now() < this.searchCooldownUntil) {
      const seconds = Math.ceil((this.searchCooldownUntil - Date.now()) / 1000);
      this.searchStatus = { text: `Too many searches. Try again in ${seconds}s.`, tone: "error" };
      this.notify();
      return;
    }
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.rememberSearch(query);
    this.searchSeq += 1;
    this.searchBusy = false;
    void this.runSearch(query, this.searchSeq);
  }

  submitRecentSearch(value: string): void {
    const query = value.trim();
    if (!query) return;
    this.searchQuery = query;
    if (Date.now() < this.searchCooldownUntil) {
      const seconds = Math.ceil((this.searchCooldownUntil - Date.now()) / 1000);
      this.searchStatus = { text: `Too many searches. Try again in ${seconds}s.`, tone: "error" };
      this.notify();
      return;
    }
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.rememberSearch(query);
    this.searchSeq += 1;
    this.searchBusy = false;
    void this.runSearch(query, this.searchSeq);
    this.notify();
  }

  clearRecentSearches(): void {
    this.recentSearches = [];
    writeRecentSearches([]);
    this.notify();
  }

  private rememberSearch(query: string): void {
    const next = addRecentSearch(this.recentSearches, query);
    const changed =
      next.length !== this.recentSearches.length ||
      next.some((item, index) => item !== this.recentSearches[index]);
    if (!changed) return;
    this.recentSearches = next;
    writeRecentSearches(next);
  }

  clearSearch(): void {
    this.onSearchInputValue("");
    this.searchFocusNonce += 1;
    this.notify();
  }

  private searchForArtist(name: string): void {
    this.showView("search");
    this.searchQuery = name;
    this.onSearchInputValue(name);
    this.searchFocusNonce += 1;
    this.notify();
  }

  // ---- discovery: library -------------------------------------------------

  private renderLibrary(): void {
    if (this.libraryTab === "history") {
      this.notify();
      return;
    }
    if (!this.libraryCache || !this.libraryCache.available) {
      const actions: StatusAction[] = [
        { label: "Retry", run: () => void this.loadLibrary(true) },
      ];
      if (this.state && this.state.lifecycle && this.state.lifecycle.state !== "ready") {
        actions.push({ label: "Start Spotify", run: () => void this.loadLibrary(true) });
      }
      this.setLibraryStatus(
        (this.libraryCache && this.libraryCache.error) ||
          "Discovery is unavailable. Basic playback still works.",
        "error",
        actions,
      );
      this.libraryEmptyVisible = false;
      this.notify();
      return;
    }
    this.setLibraryStatus("", "");
    const query = this.libraryFilter.trim().toLocaleLowerCase();
    const items = filterLibrary(this.libraryTab, this.libraryCache, this.libraryFilter);
    this.libraryEmptyText = query ? "No matches in this list." : "This library section is empty.";
    this.libraryEmptyVisible = items.length === 0;
    this.notify();
  }

  private setLibraryStatus(text: string, tone: StatusState["tone"] = "", actions?: StatusAction[]): void {
    this.libraryStatus = text ? { text, tone, actions } : null;
  }

  async loadLibrary(force = false): Promise<void> {
    if (!this.state) {
      this.setLibraryStatus("Connecting\u2026", "");
      this.notify();
      return;
    }
    if (this.state.playback === "login_required") {
      this.setLibraryStatus("Sign in to Spotify to load your library.", "info");
      this.notify();
      return;
    }
    if (this.libraryCache && !force) this.renderLibrary();
    const ready = await this.ensureDiscovery();
    if (!ready) {
      this.setLibraryStatus("Spotify is not ready.", "error", [
        { label: "Retry", run: () => void this.loadLibrary(true) },
      ]);
      this.notify();
      return;
    }
    if (this.libraryCache && !force) {
      if (this.libraryCacheStale) {
        this.libraryCacheStale = false;
        void this.loadLibrary(true);
      } else {
        this.renderLibrary();
      }
      return;
    }
    if (this.libraryBusy) return;
    this.libraryBusy = true;
    this.setLibraryStatus("Loading your library\u2026", "");
    this.notify();
    try {
      const data = await this.api<LibraryData>("/api/library", { timeoutMs: 25000 });
      this.libraryCache = data;
      if (data.available === true) writeCachedData(CACHE_LIBRARY_KEY, data);
      this.renderLibrary();
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.libraryCache = { available: false, error: discoveryErrorText(error, "Library") };
      this.renderLibrary();
    } finally {
      this.libraryBusy = false;
      this.libraryCacheStale = false;
    }
  }

  setLibraryTab(tab: LibraryTab): void {
    if (tab === "history") void this.loadHistory(false);
    const changed = this.libraryTab !== tab;
    this.libraryTab = tab;
    if (changed) this.libraryFilter = "";
    this.renderLibrary();
  }

  setLibraryFilter(value: string): void {
    this.libraryFilter = value;
    this.renderLibrary();
  }

  clearLibraryFilter(): void {
    this.libraryFilter = "";
    this.renderLibrary();
    this.libraryFocusNonce += 1;
    this.notify();
  }

  // ---- discovery: queue ---------------------------------------------------

  private setQueueStatus(text: string, tone: StatusState["tone"] = "", actions?: StatusAction[]): void {
    this.queueStatus = text ? { text, tone, actions } : null;
  }

  private renderQueue(): void {
    if (!this.queueCache) {
      this.setQueueStatus("Connecting\u2026", "");
      this.notify();
      return;
    }
    if (!this.queueCache.available) {
      this.setQueueStatus(
        this.queueCache.error || "Discovery is unavailable. Basic playback still works.",
        "error",
        [{ label: "Retry", run: () => void this.loadQueue(true) }],
      );
      this.notify();
      return;
    }
    this.setQueueStatus("", "");
    this.notify();
  }

  async loadQueue(force = false): Promise<void> {
    if (!this.state) {
      this.setQueueStatus("Connecting\u2026", "");
      this.notify();
      return;
    }
    if (this.state.playback === "login_required") {
      this.setQueueStatus("Sign in to Spotify to load the queue.", "info");
      this.notify();
      return;
    }
    if (this.queueCache && !force) this.renderQueue();
    const ready = await this.ensureDiscovery();
    if (!ready) {
      this.setQueueStatus("Spotify is not ready.", "error", [
        { label: "Retry", run: () => void this.loadQueue(true) },
      ]);
      this.notify();
      return;
    }
    if (this.queueCache && !force) {
      if (this.queueCacheStale) {
        this.queueCacheStale = false;
        void this.loadQueue(true);
      } else {
        this.renderQueue();
      }
      return;
    }
    if (this.queueBusy) return;
    this.queueBusy = true;
    this.setQueueStatus("Loading the queue\u2026", "");
    this.notify();
    try {
      const data = await this.api<QueueData>("/api/queue", { timeoutMs: 25000 });
      this.queueCache = { ...data, available: true };
      writeCachedData(CACHE_QUEUE_KEY, this.queueCache);
      this.renderQueue();
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.queueCache = { available: false, error: discoveryErrorText(error, "Queue") };
      this.renderQueue();
    } finally {
      this.queueBusy = false;
      this.queueCacheStale = false;
    }
  }

  async refreshCurrent(): Promise<void> {
    this.noteUserActivity();
    if (this.pullRefreshing) return;
    const view = this.activeView;
    if (view === "player" || view === "settings" || this.detailOpen) return;
    this.pullRefreshing = true;
    this.notify();
    try {
      const stateTask = this.pollState();
      let listTask: Promise<void> = Promise.resolve();
      if (view === "home") {
        listTask = this.loadHome(true);
      } else if (view === "search") {
        const query = this.searchQuery.trim();
        if (!query) {
          listTask = this.loadHome(true);
        } else if (Date.now() < this.searchCooldownUntil) {
          const seconds = Math.ceil((this.searchCooldownUntil - Date.now()) / 1000);
          this.searchStatus = { text: `Too many searches. Try again in ${seconds}s.`, tone: "error" };
        } else {
          if (this.searchTimer) {
            clearTimeout(this.searchTimer);
            this.searchTimer = null;
          }
          this.searchSeq += 1;
          listTask = this.runSearch(query, this.searchSeq);
        }
      } else if (view === "library") {
        listTask = this.libraryTab === "history" ? this.loadHistory(true) : this.loadLibrary(true);
      } else if (view === "queue") {
        listTask = this.loadQueue(true);
      }
      await Promise.allSettled([stateTask, listTask]);
    } finally {
      this.pullRefreshing = false;
      this.notify();
    }
  }

  // ---- transport preference / WebRTC signaling ----------------------------

  private detectWebRtcSupport(): boolean {
    this.webrtcSupported =
      typeof globalThis !== "undefined" &&
      typeof (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === "function";
    return this.webrtcSupported;
  }

  private resetTransportSelectionState(): void {
    this.webrtcFallback = false;
    this.webrtcFallbackReason = "";
    this.autoRetryAt = 0;
    this.autoRetryAttempts = 0;
    this.autoRetryStartedAt = 0;
    this.autoRetryInFlight = false;
    this.networkChangeAt = 0;
    this.webrtcSamples = [];
    this.webrtcWindow = null;
    this.webrtcStats = null;
    this.webrtcStatsAt = 0;
    this.transportTroubleKind = "";
    this.transportTroubleReason = "";
    this.transportTroubleKey = "";
    this.transportNotice = null;
    this.pendingTrackBoundary = null;
  }

  async loadWebRtcStatus(force = false): Promise<boolean> {
    this.webrtcSupported =
      typeof globalThis !== "undefined" &&
      typeof (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === "function";
    if (!force && this.webrtcServerEnabled !== null) return this.webrtcServerEnabled;
    if (this.webrtcStatusPromise) return this.webrtcStatusPromise;
    this.webrtcStatusBusy = true;
    this.notify();
    const run = (async () => {
      try {
        const data = await this.api<unknown>(WEBRTC_STATUS_PATH, { timeoutMs: 5000 });
        const enabled = readWebRtcStatus(data);
        if (enabled === null) {
          this.webrtcServerEnabled = null;
          this.webrtcStatusError = "transient";
          this.webrtcStatusRetryable = true;
          return false;
        }
        this.webrtcServerEnabled = enabled;
        this.webrtcStatusError = enabled ? "" : "unsupported";
        this.webrtcStatusRetryable = false;
        return enabled;
      } catch (error) {
        const err = error as ApiError;
        const status = Number(err && err.status) || 0;
        if (status === 401) {
          // ApiClient has already routed to login; do not loop retries.
          this.webrtcServerEnabled = null;
          this.webrtcStatusError = "expired";
          this.webrtcStatusRetryable = false;
          return false;
        }
        if (status === 403 || status === 404 || status === 405 || status === 501) {
          this.webrtcServerEnabled = false;
          this.webrtcStatusError = "unsupported";
          this.webrtcStatusRetryable = false;
          return false;
        }
        // Network/timeout/5xx/429 are retryable from Settings.
        this.webrtcServerEnabled = null;
        this.webrtcStatusError = "transient";
        this.webrtcStatusRetryable = true;
        return false;
      } finally {
        this.webrtcStatusBusy = false;
        this.notify();
      }
    })();
    this.webrtcStatusPromise = run;
    try {
      return await run;
    } finally {
      if (this.webrtcStatusPromise === run) this.webrtcStatusPromise = null;
    }
  }

  async setTransportPreference(mode: TransportPreference): Promise<void> {
    if (mode !== "auto" && mode !== "http" && mode !== "webrtc") return;
    if (mode === this.transportPreference) return;
    if (mode === "webrtc") {
      if (!this.detectWebRtcSupport()) {
        this.showBanner("WebRTC is not supported in this browser.", "info");
        this.notify();
        return;
      }
      const available =
        this.webrtcServerEnabled === true ? true : await this.loadWebRtcStatus(true);
      if (!available) {
        this.showBanner(
          this.webrtcStatusError === "transient"
            ? "Could not check WebRTC availability."
            : this.webrtcStatusError === "expired"
              ? "Session expired. Sign in again."
              : "WebRTC is not enabled on this server.",
          "info",
        );
        this.notify();
        return;
      }
    }
    this.transportPreference = mode;
    writeTransportPreference(mode);
    this.resetTransportSelectionState();
    this.notify();
    if (this.leaving || this.superseded || this.pendingPause) return;

    const resumeTrouble = Boolean(
      this.state && this.state.playing && (this.needsExplicitPlay || this.audioInterrupted),
    );
    if (mode === "http") {
      if (
        this.audioWanted &&
        (this.audioLive || this.webrtcSession || this.activeTransport === "webrtc")
      ) {
        // Already on HTTP means no interruption at all; only switch when the
        // outgoing transport is WebRTC (or a peer is still negotiating).
        if (this.activeTransport !== "http" || this.webrtcSession) {
          this.startAudio({ forceHttp: true, recovery: this.audioLive });
        }
      } else if (resumeTrouble) {
        this.audioWanted = true;
        this.needsExplicitPlay = false;
        this.audioInterrupted = false;
        this.frozenPositionMs = null;
        this.startAudio({ forceHttp: true });
      }
      return;
    }

    const active = this.audioWanted || resumeTrouble;
    if (!active) return;
    if (mode === "auto" && !this.canUseWebRtc()) {
      // Auto without usable WebRTC is HTTP. Keep an already-active HTTP
      // stream untouched; otherwise start HTTP so an explicit-trouble state
      // does not silently leave playback stopped after switching to Auto.
      const alreadyOnHttp =
        this.audioWanted &&
        this.activeTransport === "http" &&
        !this.webrtcSession &&
        !this.needsExplicitPlay &&
        !this.audioInterrupted;
      if (alreadyOnHttp) return;
      this.audioWanted = true;
      this.needsExplicitPlay = false;
      this.audioInterrupted = false;
      this.frozenPositionMs = null;
      this.startAudio({ forceHttp: true, recovery: this.audioLive });
      return;
    }
    if (
      this.audioWanted &&
      this.activeTransport === "webrtc" &&
      this.webrtcSession &&
      !this.needsExplicitPlay
    ) {
      return;
    }
    // Apply a user-selected transport to active playback without creating a
    // second player: the outgoing transport is discarded before the new one
    // starts, and the same lease stays in use.
    this.audioWanted = true;
    this.needsExplicitPlay = false;
    this.audioInterrupted = false;
    this.frozenPositionMs = null;
    this.startAudio({ recovery: this.audioLive });
  }

  /** Backwards-compatible helper: true = explicit WebRTC, false = HTTP only. */
  async setWebRtcPreferred(enabled: boolean): Promise<void> {
    await this.setTransportPreference(enabled ? "webrtc" : "http");
  }

  async checkHealth(): Promise<void> {
    if (this.healthBusy) return;
    this.healthBusy = true;
    this.healthError = "";
    this.notify();
    try {
      const response = await fetch("/healthz", { cache: "no-store", credentials: "same-origin" });
      let data: ServerHealth | null = null;
      try {
        data = (await response.json()) as ServerHealth;
      } catch {
        data = null;
      }
      if (data && typeof data === "object") {
        this.health = data;
        if (data.version) this.menuVersion = `v${data.version}`;
        if (!response.ok && data.status !== "degraded" && data.status !== "unavailable") {
          this.healthError = `Server reported ${response.status}.`;
        }
      } else {
        this.health = null;
        this.healthError = `Health check failed (${response.status}).`;
      }
    } catch {
      this.health = null;
      this.healthError = "Health check failed. Server unreachable.";
    } finally {
      this.healthBusy = false;
      this.notify();
    }
  }

  // ---- updates and first-run progress -------------------------------------

  async loadUpdateStatus(force = false): Promise<void> {
    if (this.updateUnsupported && !force) return;
    if (this.updateBusy || this.updatePromise) return;
    if (this.updateLoaded && !force && this.updateStatus && this.updateStatus.state !== "error") return;
    const run = (async () => {
      this.updateBusy = true;
      this.updateError = "";
      this.notify();
      try {
        const data = await this.api<unknown>("/api/update", { timeoutMs: 12000 });
        const status = sanitizeUpdateStatus(data);
        this.updateLoaded = true;
        if (status) {
          this.updateStatus = status;
          this.updateUnsupported = false;
        } else {
          this.updateStatus = null;
          this.updateError = "Update status is not available.";
        }
      } catch (error) {
        const err = error as ApiError;
        if (err && err.status === 401) return;
        if (err && (err.status === 404 || err.status === 405 || err.status === 501)) {
          this.updateUnsupported = true;
          this.updateStatus = null;
          this.updateError = "";
        } else if (!(err && err.name === "AbortError")) {
          this.updateError = (err && err.message) || "Could not check for updates.";
        }
      } finally {
        this.updateBusy = false;
        this.notify();
      }
    })();
    this.updatePromise = run;
    try {
      await run;
    } finally {
      if (this.updatePromise === run) this.updatePromise = null;
    }
  }

  async checkForUpdates(): Promise<void> {
    if (this.updateBusy) return;
    this.updateBusy = true;
    this.updateError = "";
    this.updateNotice = "";
    this.notify();
    try {
      const data = await this.api<unknown>("/api/update/check", { method: "POST", timeoutMs: 12000 });
      const status = sanitizeUpdateStatus(data);
      this.updateLoaded = true;
      if (status) {
        this.updateStatus = status;
        this.updateUnsupported = false;
        this.updateNotice = "Update status refreshed.";
      } else {
        this.updateError = "Update status is not available.";
      }
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      if (err && (err.status === 404 || err.status === 405 || err.status === 501)) {
        this.updateUnsupported = true;
        this.updateStatus = null;
        this.updateError = "";
      } else if (err && err.name === "AbortError") {
        this.updateError = "Update check timed out.";
      } else if (err && err.status === 429) {
        this.updateNotice = err.message || "Update checks are throttled. Try again shortly.";
      } else {
        this.updateError = (err && err.message) || "Could not check for updates.";
      }
    } finally {
      this.updateBusy = false;
      this.notify();
    }
  }

  openUpdateDialog(): void {
    if (this.updateDialogOpen) return;
    this.updateDialogOpen = true;
    this.notify();
  }

  closeUpdateDialog(): void {
    if (!this.updateDialogOpen) return;
    this.updateDialogOpen = false;
    this.notify();
  }

  async loadInstallStatus(): Promise<void> {
    if (this.installStatusBusy || !this.installStatusSupported || this.disposed) return;
    this.installStatusBusy = true;
    const previous = this.installStatus;
    try {
      const response = await fetch("/api/install-status", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (this.disposed) return;
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        this.installStatusSupported = false;
        this.stopInstallStatusPolling();
        return;
      }
      if (!response.ok) {
        this.stopInstallStatusPolling();
        return;
      }
      const data = (await response.json()) as { state?: unknown; known?: unknown } | null;
      if (this.disposed) return;
      if (!data || data.known === false) {
        this.handleUnknownInstallStatus(previous);
        return;
      }
      const state = parseInstallState(data.state);
      if (state) {
        this.installStatus = state;
        if (state === "ready" || state === "failed") {
          this.stopInstallStatusPolling();
          if (state === "ready" && previous !== "ready") {
            void this.pollState();
          }
        } else {
          this.installStatusSawActive = true;
          this.installStatusPolls = 0;
          this.scheduleInstallStatusPoll();
        }
        if (previous !== state) this.notify();
      } else {
        this.handleUnknownInstallStatus(previous);
      }
    } catch {
      this.stopInstallStatusPolling();
    } finally {
      this.installStatusBusy = false;
    }
  }

  private handleUnknownInstallStatus(previous: InstallState | ""): void {
    this.installStatus = "";
    if (!this.installStatusSawActive && this.installStatusPolls < 10) {
      this.installStatusPolls += 1;
      this.scheduleInstallStatusPoll();
    } else {
      this.stopInstallStatusPolling();
    }
    if (previous !== "") this.notify();
  }

  private scheduleInstallStatusPoll(): void {
    if (this.disposed || !this.installStatusSupported || this.installStatusTimer) return;
    this.installStatusTimer = setTimeout(() => {
      this.installStatusTimer = null;
      void this.loadInstallStatus();
    }, 2000);
  }

  private stopInstallStatusPolling(): void {
    if (this.installStatusTimer) {
      clearTimeout(this.installStatusTimer);
      this.installStatusTimer = null;
    }
  }

  // ---- playlist browser ---------------------------------------------------

  openPlaylist(item: DiscoveryPlaylist, returnFocusId: string | null = null): void {
    if (!item || typeof item.uri !== "string") return;
    if (!PLAYLIST_URI_RE.test(item.uri)) {
      void this.playURI(item.uri);
      return;
    }
    this.closePlaylist();
    this.playlistReturnFocusId = returnFocusId;
    this.playlistDialog = {
      item,
      items: [],
      status: { text: "", tone: "" },
      loading: false,
      loadedAny: false,
      hasMore: false,
      nextOffset: 0,
      total: Number(item.tracks) || 0,
      pageError: false,
    };
    this.notify();
    void this.loadPlaylistPage(true);
  }

  closePlaylist(): void {
    if (this.playlistAbort) {
      this.playlistAbort.abort();
      this.playlistAbort = null;
    }
    if (!this.playlistDialog) return;
    this.playlistDialog = null;
    this.playlistReturnFocusId = null;
    this.notify();
  }

  private async loadPlaylistPage(reset: boolean): Promise<void> {
    const current = this.playlistDialog;
    if (!current || current.loading) return;
    const offset = reset ? 0 : current.nextOffset;
    current.loading = true;
    current.pageError = false;
    if (reset) {
      current.items = [];
      current.total = Number(current.item.tracks) || 0;
      current.hasMore = false;
      current.nextOffset = 0;
    }
    const controller = new AbortController();
    this.playlistAbort = controller;
    current.status = { text: reset ? "Loading playlist\u2026" : "Loading more\u2026", tone: "" };
    this.notify();
    try {
      if (typeof this.ensureDiscovery === "function") {
        const ready = await this.ensureDiscovery();
        if (this.playlistDialog !== current || controller.signal.aborted) return;
        if (!ready) {
          current.pageError = true;
          current.status = {
            text: "Spotify is not ready.",
            tone: "error",
            actions: [{ label: "Retry", run: () => void this.loadPlaylistPage(reset) }],
          };
          this.notify();
          return;
        }
      }
      const url =
        `/api/playlist?uri=${encodeURIComponent(current.item.uri || "")}` +
        `&offset=${offset}&limit=${PAGE_SIZE}`;
      const data = await this.api<PlaylistTracksResponse>(url, {
        timeoutMs: 25000,
        signal: controller.signal,
      });
      if (this.playlistDialog !== current || controller.signal.aborted) return;
      const items: DiscoveryTrack[] = Array.isArray(data?.items)
        ? (data?.items as DiscoveryTrack[])
        : [];
      const existing: DiscoveryTrack[] = current.items || [];
      current.items = [...existing, ...items];
      const responseOffset = Number(data && data.offset);
      const responseLimit = Number(data && data.limit);
      const nextBase = Number.isFinite(responseOffset) && responseOffset >= 0 ? responseOffset : offset;
      const nextLimit = Number.isFinite(responseLimit) && responseLimit > 0 ? responseLimit : PAGE_SIZE;
      current.nextOffset = nextBase + nextLimit;
      const total = Number(data && data.total);
      if (Number.isFinite(total) && total >= 0) current.total = total;
      current.hasMore = Boolean(data && data.hasMore);
      current.loadedAny = true;
      current.pageError = false;
      current.status = { text: "", tone: "" };
      this.notify();
    } catch (error) {
      if (this.playlistDialog !== current || controller.signal.aborted) return;
      const err = error as ApiError;
      if (err && (err.name === "AbortError" || err.status === 401)) return;
      current.pageError = true;
      current.status = {
        text: discoveryErrorText(error, "Playlist"),
        tone: "error",
        actions: [{ label: "Retry", run: () => void this.loadPlaylistPage(reset) }],
      };
      this.notify();
    } finally {
      if (this.playlistDialog === current) {
        current.loading = false;
        if (this.playlistAbort === controller) this.playlistAbort = null;
        this.notify();
      }
    }
  }

  loadMorePlaylist(): void {
    void this.loadPlaylistPage(false);
  }

  // ---- artist and album detail pages -------------------------------------

  openArtist(item: DiscoveryArtist): void {
    const uri = item && typeof item.uri === "string" ? item.uri.trim() : "";
    if (!uri || !ARTIST_URI_RE.test(uri)) return;
    this.pushDetail("artist", uri, item.name || "Artist", item.image);
  }

  openAlbum(item: { uri?: string; name?: string; image?: string; artists?: string[] }): void {
    const uri = item && typeof item.uri === "string" ? item.uri.trim() : "";
    if (!uri || !ALBUM_URI_RE.test(uri)) return;
    this.pushDetail("album", uri, item.name || "Album", item.image);
  }

  backDetail(): void {
    const stack = this.detailStack;
    if (!stack.length) return;
    const top = stack[stack.length - 1];
    const currentHash = detailHashFor(top.kind, top.uri);
    const hasMarker = Boolean(
      typeof history !== "undefined" &&
        history.state &&
        typeof history.state === "object" &&
        "raDetail" in history.state,
    );
    this.abortDetailRequests([top.key]);
    if (stack.length > 1) {
      this.detailStack = stack.slice(0, -1);
      this.updateDetailTitle();
      this.notify();
      const next = this.activeDetail;
      if (!next) return;
      const nextHash = detailHashFor(next.kind, next.uri);
      if (location.hash === currentHash && hasMarker) history.back();
      else if (location.hash !== nextHash) history.replaceState(null, "", nextHash);
      return;
    }
    this.detailStack = [];
    this.updateDetailTitle();
    this.notify();
    this.restoreDetailReturn();
    if (location.hash === currentHash && hasMarker) history.back();
    else if (location.hash === currentHash) {
      const origin =
        this.detailOriginView ||
        (this.activeView === "queue" ? this.queueOrigin : this.activeView);
      history.replaceState(null, "", "#" + origin);
    }
  }

  closeDetail(): void {
    this.backDetail();
  }

  retryDetail(): void {
    const page = this.activeDetail;
    if (!page) return;
    if (page.reason && !detailUnavailableCanRetry(page.reason)) return;
    if (page.kind === "album" && page.status === "ready" && page.hasMore && page.tracks.length > 0) {
      void this.loadDetailPage(page.key, false);
    } else {
      void this.loadDetailPage(page.key, true);
    }
  }

  loadMoreAlbum(): void {
    const page = this.activeDetail;
    if (!page || page.kind !== "album" || !page.hasMore || page.loadingMore || page.status !== "ready") {
      return;
    }
    if (page.reason && !detailUnavailableCanRetry(page.reason)) return;
    void this.loadDetailPage(page.key, false);
  }

  setDetailScroll(top: number): void {
    const page = this.activeDetail;
    if (!page) return;
    page.scrollTop = Number.isFinite(top) && top > 0 ? Math.round(top) : 0;
  }

  private dismissQueueForDetail(): void {
    if (this.activeView !== "queue") return;
    this.activeView = this.queueOrigin;
    this.viewTitle = VIEW_TITLES[this.activeView];
  }

  private detailOriginViewForRestore(): ViewName {
    if (this.activeView === "player") {
      return this.previousView && this.previousView !== "player" ? this.previousView : "home";
    }
    return this.activeView === "queue" ? this.queueOrigin : this.activeView;
  }

  private pushDetail(kind: DetailKind, uri: string, name: string, image?: string): void {
    const top = this.activeDetail;
    if (top && top.kind === kind && top.uri === uri) return;
    if (!this.detailStack.length) {
      this.dismissQueueForDetail();
      this.detailOriginView = this.detailOriginViewForRestore();
      this.detailReturnScroll = typeof window !== "undefined" ? window.scrollY || 0 : 0;
      this.detailReturnFocusEl =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
    const key = `${kind}-${kind === "artist" ? "a" : "b"}-${++this.detailSeq}`;
    const base = {
      key,
      uri,
      name: name || (kind === "artist" ? "Artist" : "Album"),
      image,
      status: "loading" as const,
      scrollTop: 0,
    };
    const page: DetailPage =
      kind === "artist"
        ? { ...base, kind: "artist" }
        : {
            ...base,
            kind: "album",
            tracks: [],
            total: 0,
            hasMore: false,
            nextOffset: 0,
            loadingMore: false,
          };
    this.detailStack = [...this.detailStack, page];
    if (typeof history !== "undefined") {
      const hash = detailHashFor(kind, uri);
      if (location.hash !== hash) history.pushState({ raDetail: key }, "", hash);
    }
    this.updateDetailTitle();
    this.notify();
    void this.loadDetailPage(key, true);
  }

  private syncDetailHash(target: { kind: DetailKind; uri: string }): void {
    const existingIndex = this.detailStack.findIndex(
      (page) => page.kind === target.kind && page.uri === target.uri,
    );
    if (existingIndex >= 0) {
      if (existingIndex < this.detailStack.length - 1) {
        const removed = this.detailStack.slice(existingIndex + 1);
        this.abortDetailRequests(removed.map((page) => page.key));
        this.detailStack = this.detailStack.slice(0, existingIndex + 1);
        this.updateDetailTitle();
        this.notify();
      }
      return;
    }
    if (!this.detailStack.length) {
      this.dismissQueueForDetail();
      this.detailOriginView = this.detailOriginViewForRestore();
      this.detailReturnScroll = typeof window !== "undefined" ? window.scrollY || 0 : 0;
      this.detailReturnFocusEl = null;
    }
    const key = `${target.kind}-${target.kind === "artist" ? "a" : "b"}-${++this.detailSeq}`;
    const base = {
      key,
      uri: target.uri,
      name: target.kind === "artist" ? "Artist" : "Album",
      status: "loading" as const,
      scrollTop: 0,
    };
    const page: DetailPage =
      target.kind === "artist"
        ? { ...base, kind: "artist" }
        : {
            ...base,
            kind: "album",
            tracks: [],
            total: 0,
            hasMore: false,
            nextOffset: 0,
            loadingMore: false,
          };
    this.detailStack = [...this.detailStack, page];
    this.updateDetailTitle();
    this.notify();
    void this.loadDetailPage(key, true);
  }

  private closeDetailFromHistory(targetView: ViewName | null): void {
    if (!this.detailStack.length) return;
    this.abortDetailRequests();
    this.detailStack = [];
    this.updateDetailTitle();
    if (targetView && targetView !== this.activeView && VIEW_TITLES[targetView]) {
      this.showView(targetView);
      return;
    }
    this.notify();
    this.restoreDetailReturn();
  }

  private abortDetailRequests(keys?: string[]): void {
    if (!keys) {
      for (const controller of this.detailRequests.values()) controller.abort();
      this.detailRequests.clear();
      return;
    }
    for (const key of keys) {
      const controller = this.detailRequests.get(key);
      if (controller) {
        controller.abort();
        this.detailRequests.delete(key);
      }
    }
  }

  private updateDetailPage(key: string, updater: (page: DetailPage) => DetailPage): void {
    let changed = false;
    this.detailStack = this.detailStack.map((page) => {
      if (page.key !== key) return page;
      const next = updater(page);
      if (next !== page) changed = true;
      return next;
    });
    if (changed) this.updateDetailTitle();
  }

  private detailPageAlive(key: string): boolean {
    return this.detailStack.some((page) => page.key === key);
  }

  private updateDetailTitle(): void {
    const page = this.activeDetail;
    if (page) {
      const label = page.name || (page.kind === "artist" ? "Artist" : "Album");
      document.title = `${label} \u00b7 Remote Audio`;
    } else {
      document.title = `${this.viewTitle} \u00b7 Remote Audio`;
    }
  }

  private restoreDetailReturn(): void {
    const top = this.detailReturnScroll;
    const focusEl = this.detailReturnFocusEl;
    this.detailReturnFocusEl = null;
    this.detailReturnScroll = 0;
    const apply = () => {
      try {
        window.scrollTo({ top });
      } catch {
        // Scrolling is best effort in non-browser test environments.
      }
      if (focusEl && focusEl.isConnected) {
        try {
          focusEl.focus({ preventScroll: true });
        } catch {
          try {
            focusEl.focus();
          } catch {
            // Focus restoration is best effort.
          }
        }
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
    else setTimeout(apply, 0);
  }

  private async loadDetailPage(key: string, reset: boolean): Promise<void> {
    const page = this.detailStack.find((item) => item.key === key);
    if (!page) return;
    if (!this.state) {
      this.pendingDetailKey = key;
      return;
    }
    if (page.kind === "album" && !reset) {
      if (page.loadingMore || page.status !== "ready" || !page.hasMore) return;
    }
    const existing = this.detailRequests.get(key);
    if (existing) existing.abort();
    const controller = new AbortController();
    this.detailRequests.set(key, controller);
    const offset = page.kind === "album" && !reset ? page.nextOffset : 0;
    this.updateDetailPage(key, (current) => {
      if (current.kind === "album") {
        if (!reset) {
          return { ...current, loadingMore: true, error: undefined };
        }
        return {
          ...current,
          status: "loading",
          error: undefined,
          reason: undefined,
          tracks: [],
          loadingMore: false,
          hasMore: false,
          nextOffset: 0,
        };
      }
      return { ...current, status: "loading", error: undefined, reason: undefined };
    });
    this.notify();
    try {
      const ready = await this.ensureDiscovery();
      if (!this.detailPageAlive(key) || controller.signal.aborted) return;
      if (!ready) {
        this.updateDetailPage(key, (current) => {
          if (current.kind === "album") {
            return {
              ...current,
              status: current.tracks.length > 0 ? "ready" : "failed",
              loadingMore: false,
              error: "Spotify is not ready.",
            };
          }
          return { ...current, status: "failed", error: "Spotify is not ready." };
        });
        this.notify();
        return;
      }
      if (page.kind === "artist") {
        const data = await this.api<ArtistDetailData>(
          `/api/artist?uri=${encodeURIComponent(page.uri)}`,
          { timeoutMs: 25000, signal: controller.signal },
        );
        if (!this.detailPageAlive(key) || controller.signal.aborted) return;
        if (!data || data.available !== true) {
          const reason = typeof data?.reason === "string" ? data.reason : "unavailable";
          const message =
            typeof data?.error === "string" && data.error.trim()
              ? data.error
              : unavailableDetailMessage("artist", reason);
          this.updateDetailPage(key, (current) =>
            current.kind === "artist"
              ? { ...current, status: "unavailable", reason, error: message }
              : current,
          );
        } else {
          this.updateDetailPage(key, (current) =>
            current.kind === "artist"
              ? {
                  ...current,
                  status: "ready",
                  error: undefined,
                  reason: undefined,
                  name: data.name || current.name,
                  image: data.image || current.image,
                  artist: data,
                }
              : current,
          );
        }
        this.notify();
        return;
      }
      const data = await this.api<AlbumDetailData>(
        `/api/album?uri=${encodeURIComponent(page.uri)}&offset=${offset}&limit=${PAGE_SIZE}`,
        { timeoutMs: 25000, signal: controller.signal },
      );
      if (!this.detailPageAlive(key) || controller.signal.aborted) return;
      if (!data || data.available !== true) {
        const reason = typeof data?.reason === "string" ? data.reason : "unavailable";
        const message =
          typeof data?.error === "string" && data.error.trim()
            ? data.error
            : unavailableDetailMessage("album", reason);
        this.updateDetailPage(key, (current) => {
          if (current.kind !== "album") return current;
          return {
            ...current,
            status: current.tracks.length > 0 ? "ready" : "unavailable",
            reason,
            error: message,
            loadingMore: false,
          };
        });
      } else {
        const tracks = Array.isArray(data.tracks) ? data.tracks : [];
        const responseOffset = Number(data.offset);
        const responseLimit = Number(data.limit);
        const nextBase = Number.isFinite(responseOffset) && responseOffset >= 0 ? responseOffset : offset;
        const nextLimit = Number.isFinite(responseLimit) && responseLimit > 0 ? responseLimit : PAGE_SIZE;
        const total = Number(data.total);
        this.updateDetailPage(key, (current) => {
          if (current.kind !== "album") return current;
          return {
            ...current,
            status: "ready",
            error: undefined,
            reason: undefined,
            name: data.name || current.name,
            image: data.image || current.image,
            album: { ...data, tracks: undefined },
            tracks: reset ? tracks : [...current.tracks, ...tracks],
            total: Number.isFinite(total) && total >= 0 ? Math.floor(total) : current.total,
            nextOffset: nextBase + nextLimit,
            hasMore: data.hasMore === true,
            loadingMore: false,
          };
        });
      }
      this.notify();
    } catch (error) {
      if (!this.detailPageAlive(key) || controller.signal.aborted) return;
      const err = error as ApiError;
      if (err && (err.name === "AbortError" || err.status === 401)) return;
      const message = discoveryErrorText(error, page.kind === "artist" ? "Artist" : "Album");
      this.updateDetailPage(key, (current) => {
        if (current.kind === "album") {
          return {
            ...current,
            status: current.tracks.length > 0 ? "ready" : "failed",
            error: message,
            loadingMore: false,
          };
        }
        return { ...current, status: "failed", error: message };
      });
      this.notify();
    } finally {
      if (this.detailRequests.get(key) === controller) this.detailRequests.delete(key);
    }
  }

  // ---- track sheet --------------------------------------------------------

  openTrackSheet(track: DiscoveryTrack, options: TrackSheetOptions = {}): void {
    this.sheetLookupSeq += 1;
    this.trackSheetPending = "";
    this.trackSheet = { track, options };
    this.notify();
  }

  closeTrackSheet(): void {
    if (!this.trackSheet && !this.trackSheetPending) return;
    this.sheetLookupSeq += 1;
    this.trackSheetPending = "";
    this.trackSheet = null;
    this.notify();
  }

  sheetPlay(track: DiscoveryTrack): void {
    this.closeTrackSheet();
    void this.playURI(track.uri || "");
  }

  sheetQueueAction(track: DiscoveryTrack, options: TrackSheetOptions): void {
    this.closeTrackSheet();
    if (options.queue) void this.removeFromQueue(track.uri || "", track.queueUid);
    else void this.addToQueue(track.uri || "");
  }

  sheetSearchArtist(track: DiscoveryTrack): void {
    this.closeTrackSheet();
    const artist = track.artists && track.artists[0];
    if (artist) this.searchForArtist(artist);
  }

  private searchForQuery(query: string): void {
    this.showView("search");
    this.searchQuery = query;
    this.onSearchInputValue(query);
    this.searchFocusNonce += 1;
    this.notify();
  }

  private showSearchData(query: string, data: SearchResults): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    if (this.searchAbort) {
      this.searchAbort.abort();
      this.searchAbort = null;
    }
    this.searchSeq += 1;
    this.searchBusy = false;
    this.showView("search");
    this.searchQuery = query;
    this.rememberSearch(query);
    this.searchFocusNonce += 1;
    this.renderSearch({ ...data, query: data.query || query });
  }

  private isStaleSheetLookup(
    seq: number,
    originView: ViewName,
    originDetailKey: string,
    originSearchSeq: number,
  ): boolean {
    return (
      seq !== this.sheetLookupSeq ||
      this.activeView !== originView ||
      (this.activeDetail?.key || "") !== originDetailKey ||
      this.searchSeq !== originSearchSeq ||
      this.loginRequired
    );
  }

  private settleStaleSheetLookup(seq: number): void {
    if (seq !== this.sheetLookupSeq) return;
    if (!this.trackSheetPending) return;
    this.trackSheetPending = "";
    this.notify();
  }

  private takeSheetForResolution(seq: number): boolean {
    if (seq !== this.sheetLookupSeq) return false;
    this.trackSheetPending = "";
    this.trackSheet = null;
    return true;
  }

  /**
   * Resolve the track's first credited artist through the existing discovery
   * search and open its detail page. If no exact match exists, fall back to the
   * actual Search view instead of guessing.
   */
  async sheetOpenArtist(track: DiscoveryTrack): Promise<void> {
    const artistName = ((track.artists || []).map((name) => String(name || "").trim()).find(Boolean)) || "";
    if (!artistName || this.trackSheetPending) return;
    const seq = ++this.sheetLookupSeq;
    const originView = this.activeView;
    const originDetailKey = this.activeDetail?.key || "";
    const originSearchSeq = this.searchSeq;
    this.trackSheetPending = "Opening artist\u2026";
    this.notify();
    const stale = () => this.isStaleSheetLookup(seq, originView, originDetailKey, originSearchSeq);
    let data: SearchResults | null = null;
    try {
      data = await this.api<SearchResults>(`/api/search?q=${encodeURIComponent(artistName)}`, {
        timeoutMs: 15000,
      });
    } catch (error) {
      if (stale()) {
        this.settleStaleSheetLookup(seq);
        return;
      }
      const err = error as ApiError;
      if (err && err.status === 401) {
        this.settleStaleSheetLookup(seq);
        return;
      }
      if (this.takeSheetForResolution(seq)) this.searchForQuery(artistName);
      return;
    }
    if (stale()) {
      this.settleStaleSheetLookup(seq);
      return;
    }
    const wanted = artistName.toLocaleLowerCase();
    const match = (data?.artists || []).find(
      (artist) =>
        typeof artist.uri === "string" &&
        ARTIST_URI_RE.test(artist.uri) &&
        String(artist.name || "").trim().toLocaleLowerCase() === wanted,
    );
    if (!this.takeSheetForResolution(seq)) return;
    if (match) {
      this.openArtist({ ...match, name: match.name || artistName });
      return;
    }
    if (data) this.showSearchData(artistName, data);
    else this.searchForQuery(artistName);
  }

  /** Same resolution flow as the artist action; exact album + artist match only. */
  async sheetOpenAlbum(track: DiscoveryTrack): Promise<void> {
    const albumName = String(track.album || "").trim();
    if (!albumName || this.trackSheetPending) return;
    const artistName = ((track.artists || []).map((name) => String(name || "").trim()).find(Boolean)) || "";
    const query = [artistName, albumName].filter(Boolean).join(" ");
    const seq = ++this.sheetLookupSeq;
    const originView = this.activeView;
    const originDetailKey = this.activeDetail?.key || "";
    const originSearchSeq = this.searchSeq;
    this.trackSheetPending = "Opening album\u2026";
    this.notify();
    const stale = () => this.isStaleSheetLookup(seq, originView, originDetailKey, originSearchSeq);
    let data: SearchResults | null = null;
    try {
      data = await this.api<SearchResults>(`/api/search?q=${encodeURIComponent(query)}`, {
        timeoutMs: 15000,
      });
    } catch (error) {
      if (stale()) {
        this.settleStaleSheetLookup(seq);
        return;
      }
      const err = error as ApiError;
      if (err && err.status === 401) {
        this.settleStaleSheetLookup(seq);
        return;
      }
      if (this.takeSheetForResolution(seq)) this.searchForQuery(query);
      return;
    }
    if (stale()) {
      this.settleStaleSheetLookup(seq);
      return;
    }
    const wantedAlbum = albumName.toLocaleLowerCase();
    const wantedArtist = artistName.toLocaleLowerCase();
    const match = (data?.albums || []).find((album) => {
      if (
        typeof album.uri !== "string" ||
        !ALBUM_URI_RE.test(album.uri) ||
        String(album.name || "").trim().toLocaleLowerCase() !== wantedAlbum
      ) {
        return false;
      }
      if (!wantedArtist) return true;
      return (album.artists || []).some(
        (name) => String(name || "").trim().toLocaleLowerCase() === wantedArtist,
      );
    });
    if (!this.takeSheetForResolution(seq)) return;
    if (match) {
      this.openAlbum({
        uri: match.uri,
        name: match.name || albumName,
        image: match.image,
        artists: match.artists,
      });
      return;
    }
    if (data) this.showSearchData(query, data);
    else this.searchForQuery(query);
  }

  // ---- discovery ensure / spotify lifecycle -------------------------------

  /** Start Spotify from the Home status affordance, then reload discovery when settled. */
  async startSpotifyForHome(): Promise<void> {
    if (this.pending || this.lifecycleBusy) return;
    await this.ensureSpotifyReady();
    await this.loadHome(true);
  }

  private ensureSpotifyReady(): Promise<boolean> {
    const lifecycleState = this.state && this.state.lifecycle ? this.state.lifecycle.state : "unavailable";
    if (lifecycleState === "unavailable") {
      return Promise.resolve(
        Boolean(this.state && this.state.available && this.state.connection === "connected"),
      );
    }
    if (
      this.state &&
      this.state.available &&
      this.state.connection === "connected" &&
      lifecycleState === "ready"
    ) {
      return Promise.resolve(true);
    }
    if (this.ensureSpotifyPromise) return this.ensureSpotifyPromise;
    this.ensureSpotifyPromise = (async () => {
      if (lifecycleState === "stopped" || lifecycleState === "failed") {
        await this.startSpotify();
      }
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        await sleep(400);
        try {
          const data = await this.api<StatePayload>("/api/state");
          this.applyState(data);
          if (data.lifecycle && data.lifecycle.state === "failed") return false;
          if (
            data.available &&
            data.connection === "connected" &&
            data.lifecycle &&
            data.lifecycle.state === "ready"
          ) {
            return true;
          }
        } catch {
          // Keep waiting while the process starts.
        }
      }
      return false;
    })();
    return this.ensureSpotifyPromise.finally(() => {
      this.ensureSpotifyPromise = null;
    });
  }

  private async ensureDiscovery(): Promise<boolean> {
    if (this.state && this.state.playback === "login_required") {
      this.syncLoginPanel("login_required");
      return false;
    }
    return this.ensureSpotifyReady();
  }

  // ---- actions on items ---------------------------------------------------

  async playURI(uri: string): Promise<void> {
    this.noteUserActivity();
    uri = typeof uri === "string" ? uri.trim() : "";
    if (!uri) return;
    // A new selection may supersede one that is past its POST and waiting for
    // the live-switch confirmation; POSTs stay serialized behind it. Only one
    // successor may be in flight: it must already be the newest pending owner.
    const superseding =
      this.pending &&
      this.liveSwitchWaitingToken !== 0 &&
      this.liveSwitchWaitingOwner === this.pendingOwner &&
      !this.pendingPause &&
      !this.superseded &&
      !this.leaving;
    if (this.pending && !superseding) return;
    const owner = this.beginPending();
    let switchCtx: LiveSwitchContext | null = null;
    try {
      const ready = await this.ensureDiscovery();
      if (!ready) {
        this.showBanner(
          this.state && this.state.playback === "login_required"
            ? "Sign in to Spotify first."
            : "Spotify could not start.",
          "error",
        );
        return;
      }
      // Mute before the server/Spotify switch so the buffered old-track tail
      // is not heard while the new track is being confirmed.
      if (this.liveSwitchEligible()) switchCtx = this.beginLiveSwitch();
      await this.api("/api/play-uri", {
        method: "POST",
        body: JSON.stringify({ uri }),
        timeoutMs: 25000,
      });
      if (owner !== this.pendingOwner) return;
      this.invalidateQueueCache();
      this.showBanner("Playing\u2026", "info");
      if (this.phase3) {
        if (this.pendingPause) {
          this.endLiveSwitchMute(switchCtx);
          switchCtx = null;
          await this.startPlaybackIntent();
        } else {
          const listening = await this.ensureListenerForPlay();
          if (owner !== this.pendingOwner) return;
          if (listening && listening.ready) {
            this.audioWanted = true;
            if (switchCtx && switchCtx.token !== this.liveSwitchToken) {
              // A newer selection or a cancel handler superseded this one.
              switchCtx = null;
            } else if (switchCtx && this.liveSwitchStillValid(switchCtx)) {
              const pendingSwitch = switchCtx;
              switchCtx = null;
              await this.switchLiveAudioToTrack(pendingSwitch);
              if (owner !== this.pendingOwner) return;
            } else {
              this.endLiveSwitchMute(switchCtx);
              switchCtx = null;
              // A live RTC stream is continuous: a track change must not tear
              // down or renegotiate the peer.
              const rtcStreamActive = this.activeTransport === "webrtc" && this.webrtcSession !== null;
              if (
                !rtcStreamActive &&
                this.audioWanted &&
                !this.pendingPause &&
                !this.superseded &&
                !this.leaving
              ) {
                this.startAudio();
              }
            }
          } else {
            this.endLiveSwitchMute(switchCtx);
            switchCtx = null;
          }
        }
      } else {
        this.endLiveSwitchMute(switchCtx);
        switchCtx = null;
        this.ensureAudio();
      }
      this.pollSoon();
      if (this.activeView === "queue") {
        setTimeout(() => void this.loadQueue(true), 900);
      }
    } catch (error) {
      if (owner === this.pendingOwner) {
        this.endLiveSwitchMute(switchCtx);
        switchCtx = null;
        const err = error as ApiError;
        if (err && err.status === 401) return;
        this.showBanner(discoveryErrorText(error, "Play"), "error");
      }
    } finally {
      this.finishPending(owner);
    }
  }

  async addToQueue(uri: string): Promise<void> {
    this.noteUserActivity();
    if (!uri || this.pending) return;
    const ready = await this.ensureDiscovery();
    if (!ready) {
      this.showBanner("Spotify is not ready.", "error");
      return;
    }
    this.setPending(true);
    try {
      await this.api("/api/queue", {
        method: "POST",
        body: JSON.stringify({ uri }),
        timeoutMs: 20000,
      });
      this.invalidateQueueCache();
      this.showBanner("Added to queue", "info");
      if (this.activeView === "queue") void this.loadQueue(true);
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.showBanner(discoveryErrorText(error, "Add to queue"), "error");
    } finally {
      this.setPending(false);
    }
  }

  async removeFromQueue(uri: string, queueUid?: string): Promise<void> {
    this.noteUserActivity();
    if (!uri || this.pending) return;
    if (
      !queueUid &&
      (this.queueCache?.queue || []).filter((track) => track.uri === uri).length > 1
    ) {
      this.showBanner("Refreshing the queue to get a unique ID before removing one copy.", "info");
      await this.loadQueue(true);
      return;
    }
    this.setPending(true);
    try {
      await this.api("/api/queue", {
        method: "DELETE",
        body: JSON.stringify({ uri, ...(queueUid ? { queueUid } : {}) }),
        timeoutMs: 20000,
      });
      this.invalidateQueueCache();
      this.showBanner("Removed from queue", "info");
      void this.loadQueue(true);
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.showBanner(discoveryErrorText(error, "Remove from queue"), "error");
    } finally {
      this.setPending(false);
    }
  }

  private invalidateQueueCache(): void {
    this.queueCache = null;
    this.queueCacheStale = false;
    writeCachedData(CACHE_QUEUE_KEY, null);
  }

  /** Remove every item in the "Queued" list one by one, using its unique queue id when available. */
  async clearQueue(): Promise<void> {
    this.noteUserActivity();
    if (this.queueClearing) return;
    this.queueClearing = true;
    this.notify();
    let removed = 0;
    let failed = "";
    try {
      if (!this.queueCache) await this.loadQueue(false);
      const queuedItems = (this.queueCache?.queue || [])
        .map((track) => ({
          uri: typeof track.uri === "string" ? track.uri.trim() : "",
          queueUid: track.queueUid,
        }))
        .filter((track) => track.uri.length > 0);
      if (queuedItems.length === 0) {
        this.showBanner("The queue is already empty.", "info");
        return;
      }
      for (const track of queuedItems) {
        try {
          await this.api("/api/queue", {
            method: "DELETE",
            body: JSON.stringify({
              uri: track.uri,
              ...(track.queueUid ? { queueUid: track.queueUid } : {}),
            }),
            timeoutMs: 20000,
          });
          removed += 1;
        } catch (error) {
          const err = error as ApiError;
          if (err && err.status === 401) return;
          if (err && (err.status === 404 || err.status === 409)) continue;
          failed = discoveryErrorText(error, "Clear queue");
          break;
        }
      }
      this.invalidateQueueCache();
      if (failed) {
        this.showBanner(`Cleared ${removed} of ${queuedItems.length} queued tracks. ${failed}`, "error");
      } else {
        this.showBanner(removed === 1 ? "Cleared 1 queued track" : `Cleared ${removed} queued tracks`, "info");
      }
      await this.loadQueue(true);
    } finally {
      this.queueClearing = false;
      this.notify();
    }
  }

  // ---- state application --------------------------------------------------

  applyState(data: StatePayload): void {
    if (!data || typeof data !== "object") return;
    this.scheduleSessionRenewal(data.sessionRenewAfterSeconds);
    const wasPlaying = this.state ? Boolean(this.state.playing) : false;
    this.state = data;

    const available = Boolean(data.available);
    const track = data.track || {};
    const lifecycle: LifecycleStatus =
      data.lifecycle && data.lifecycle.state ? data.lifecycle : { state: "unavailable" };
    data.lifecycle = lifecycle;
    const playback = resolvePlayback(data, lifecycle);
    data.playback = playback;

    if (data.audio && Number.isFinite(Number(data.audio.latencyHintMs))) {
      this.latencyHintMs = Math.round(clampNumber(data.audio.latencyHintMs, 0, 5000, 0));
    }
    this.applyListenerState(data);

    this.syncLifecycle(lifecycle, playback);
    this.syncLoginPanel(playback);

    if (this.pendingViewLoad) {
      const name = this.pendingViewLoad;
      this.pendingViewLoad = "";
      this.requestViewData(name as ViewName);
    }
    if (this.pendingDetailKey) {
      const key = this.pendingDetailKey;
      this.pendingDetailKey = "";
      if (this.detailPageAlive(key)) void this.loadDetailPage(key, true);
    }

    // A poll begun before a seek can arrive after the confirmed position.
    // Keep unrelated state updates, but never rewind the same track's clock.
    const nextKey = trackKeyOf(track, data);
    if (nextKey !== this.stateTrackKey || !(Date.parse(data.serverTime || "") < Date.parse(this.anchorServerTime))) {
      this.anchorPositionMs = Number.isFinite(data.positionMs) ? Number(data.positionMs) : this.anchorPositionMs;
      this.anchorAt = performance.now();
      this.anchorServerTime = data.serverTime || "";
    }
    // The live audio element keeps advancing through a server-side pause
    // (silence). When playback resumes, rebase the audible anchor instead of
    // counting the paused interval.
    if (!wasPlaying && data.playing && this.audioLive) this.resetAudioAnchor("resume");

    const showTrack = playback === "idle" || playback === "playing";
    const previousStateKey = this.stateTrackKey;
    this.stateTrackKey = nextKey;
    if (previousStateKey && nextKey && nextKey !== previousStateKey) {
      // A track change from SSE/poll is a safe boundary for a delayed Auto
      // WebRTC retry; command responses defer it until pending work settles.
      this.pendingTrackBoundary = { previousKey: previousStateKey, nextKey };
    }
    this.syncTrackLike(track, showTrack);
    // Track changes are applied after the pipeline latency while audio is
    // live, so the title never runs ahead of what is audible.
    const canDelay =
      this.audioLive &&
      this.audioWanted &&
      !this.pendingPause &&
      !this.superseded &&
      showTrack &&
      playback === "playing" &&
      this.latencyHintMs > 0 &&
      this.displayedTrackKey &&
      nextKey &&
      nextKey !== this.displayedTrackKey;
    if (canDelay) {
      if (this.trackDelayTimer && nextKey !== previousStateKey) {
        clearTimeout(this.trackDelayTimer);
        this.trackDelayTimer = null;
      }
      if (!this.trackDelayTimer) {
        this.trackDelayTimer = setTimeout(() => {
          this.trackDelayTimer = null;
          if (!this.state) return;
          const currentPlayback = this.state.playback || resolvePlayback(this.state, this.state.lifecycle);
          const visible = currentPlayback === "idle" || currentPlayback === "playing";
          this.renderTrackInfo(this.state, currentPlayback, visible);
        }, this.steadyPipelineMs());
      }
    } else {
      if (this.trackDelayTimer) {
        clearTimeout(this.trackDelayTimer);
        this.trackDelayTimer = null;
      }
      this.renderTrackInfo(data, playback, showTrack, false);
    }

    this.repeatMode = (data.repeat as RepeatMode) || "none";

    this.applyVolumeState(data);

    const connection = (() => {
      if (playback === "login_required") return { kind: "stale", label: "Player reachable \u2014 login required" };
      if (playback === "stopped") return { kind: "disconnected", label: "Spotify stopped" };
      if (playback === "starting") return { kind: "starting", label: "Spotify starting\u2026" };
      if (playback === "stopping") return { kind: "stopping", label: "Spotify stopping\u2026" };
      if (playback === "failed") return { kind: "disconnected", label: "Spotify failed" };
      if (!available) return { kind: "disconnected", label: "Spotify unavailable" };
      if (data.connection === "connected") return { kind: "connected", label: "Connected to Spotify" };
      if (data.connection === "stale") return { kind: "stale", label: "Reconnecting\u2026" };
      return { kind: "disconnected", label: "Disconnected" };
    })();
    this.setConnection(connection.kind, connection.label);

    if (data.warning && data.warning !== this.lastWarning) {
      this.lastWarning = data.warning;
      this.showBanner(data.warning, "error");
    } else if (!data.warning) {
      this.lastWarning = "";
    }
    if (data.reconciled === false && !data.warning) {
      this.showBanner("Spotify did not confirm the last command.", "error");
    }

    this.tickProgress();
    this.notify();
    if (!this.pending) this.maybeAutoRetryAtTrackBoundary();
    if (
      this.activeView === "home" &&
      playback !== "login_required" &&
      (lifecycle.state === "ready" || lifecycle.state === "unavailable") &&
      (!this.homeCache || this.homeCacheStale)
    ) {
      void this.loadHome(false);
    }
    if (
      this.activeView === "library" &&
      this.libraryTab === "history" &&
      playback !== "login_required" &&
      (lifecycle.state === "ready" || lifecycle.state === "unavailable") &&
      (!this.historyCache || this.historyCacheStale) &&
      this.historyStatus?.tone !== "error"
    ) {
      void this.loadHistory(false);
    }
  }

  private applyListenerState(data: StatePayload): void {
    const info = data && data.listener && typeof data.listener === "object" ? data.listener : null;
    if (info && info.state) this.listenerState = info.state;
    if (info && info.listenerId) this.lastListenerOwnerId = String(info.listenerId);
    else if (info && info.state === "none") this.lastListenerOwnerId = "";
    if (info && Number.isFinite(Number(info.windowMs)) && Number(info.windowMs) > 0) {
      this.recoveryWindowMs = Math.min(600000, Math.max(0, Math.round(Number(info.windowMs))));
      this.recoveryWindowKnown = true;
    }
    if (
      info &&
      this.lease &&
      info.listenerId &&
      this.listenerId &&
      info.listenerId !== this.listenerId &&
      info.state === "active" &&
      Date.now() > this.supersedeGraceUntil
    ) {
      this.handleSuperseded(info.listenerId);
    }
    if (
      data &&
      data.audio &&
      data.audio.leaseId &&
      info &&
      info.listenerId &&
      this.listenerId &&
      info.listenerId === this.listenerId
    ) {
      this.adoptLease(data.audio);
      if (this.lease && info.state) this.lease.state = info.state;
    }
    if (data && data.intent && data.intent.kind) {
      const version = Number.isFinite(Number(data.intent.version))
        ? Number(data.intent.version)
        : Number(data.intentVersion);
      this.absorbIntentVersion(version);
      if (this.pauseIntentSatisfied(data.intent)) {
        this.clearPendingPause();
        this.setAudioState("Paused", "");
      }
      if (
        data.intent.kind === "pause" &&
        this.audioWanted &&
        !this.pendingPause &&
        String(data.intent.source || "") === INTENT_SOURCE_USER &&
        (!Number.isFinite(version) || version >= this.intentVersion)
      ) {
        this.pauseLocallyFromServer();
      }
      if (
        data.intent.kind === "play" &&
        String(data.intent.source || "") === INTENT_SOURCE_USER &&
        !this.audioWanted
      ) {
        this.resumeFromRemotePlayIntent();
      }
    }
    this.absorbIntentVersion(data && data.intentVersion);
    this.readServerIntentVersion(data && data.intentVersion);
    if (info && info.state === "expired" && this.audioWanted && !this.pendingPause) this.stopForExpired();
    if (!this.phase3 && data && (data.listener || data.audio || data.intent)) {
      this.phase3 = true;
      this.startEvents();
    }
    if (this.phase3) {
      this.renderLiveStatus();
      if (!this.leaseCheckedOnLoad && this.lease) {
        this.leaseCheckedOnLoad = true;
        void this.refreshLeaseOnLoad();
      }
    }
  }

  private renderTrackInfo(data: StatePayload, playback: string, showTrack: boolean, notify = true): void {
    const track = (data && data.track) || {};
    const nextKey = showTrack ? trackKeyOf(track, data) : "";
    const changed = nextKey !== this.displayedTrackKey;
    this.displayedTrack = showTrack ? track : null;
    this.displayedTrackKey = nextKey;
    if (changed && this.audioLive) this.resetAudioAnchor("track");
    this.syncLyrics(showTrack ? track : undefined, nextKey);
    this.updateMediaSession(data);
    if (notify) this.notify();
  }

  // ---- playback commands --------------------------------------------------

  private async sendMutation(
    path: string,
    method: string,
    body: unknown,
    label: string,
  ): Promise<void> {
    if (this.pending) return;
    this.setPending(true);
    try {
      const data = await this.api<StatePayload>(path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      this.applyState(data);
      if (data && data.reconciled === false) {
        this.showBanner(`${label} was not confirmed by Spotify.`, "error");
      }
    } catch (error) {
      this.handleCommandError(error, label);
    } finally {
      this.setPending(false);
      this.pollSoon();
    }
  }

  private handleCommandError(error: unknown, label: string): void {
    if (!error) {
      this.showBanner(`${label} failed.`, "error");
      return;
    }
    const err = error as ApiError;
    this.noteError(error);
    if (err.status === 401) return;
    if (err.status === 409 && /superseded/i.test(err.message || "")) return;
    if (err.status === 409 && /stale intent/i.test(err.message || "")) {
      this.showBanner("Playback state changed. Refreshing\u2026", "info");
      void this.pollState();
      return;
    }
    if (err.status === 409 && /busy/i.test(err.message || "")) {
      this.showListenerBusy(undefined, err.listener);
      return;
    }
    if (err.state) this.applyState(err.state);
    let text = `${label} failed.`;
    if (err.status === 409) {
      text = `${label} is not available for this item.`;
    } else if (err.status === 503) {
      text = "Spotify is unavailable right now.";
    } else if (err.status === 429) {
      text = "Too many commands. Wait a moment.";
    } else if (err.status === 504 || err.name === "AbortError") {
      text = `${label} timed out.`;
    } else if (err.message) {
      text = `${label} failed: ${err.message}`;
    }
    this.showBanner(text, "error");
    this.pollSoon();
  }

  private async startPlaybackIntent(): Promise<void> {
    if (this.superseded) {
      this.openTakeoverDialog(() => void this.takeOverAndListen({ sendPlay: true }));
      return;
    }
    const ensured = await this.ensureListenerForPlay();
    if (!ensured || !ensured.ready) return;
    const claimedLeaseId = ensured.claimed && this.lease && this.lease.leaseId ? this.lease.leaseId : "";
    const version = this.nextIntentVersion();
    this.clearPendingPause();
    this.setPending(true);
    try {
      const data = await this.api<StatePayload>("/api/play", {
        method: "POST",
        body: this.phase3
          ? JSON.stringify({ intent: { version, source: INTENT_SOURCE_USER } })
          : undefined,
      });
      this.applyState(data);
      if (this.superseded) return;
      this.audioWanted = true;
      this.audioInterrupted = false;
      this.needsExplicitPlay = false;
      this.frozenPositionMs = null;
      if (this.phase3) {
        if (this.transportPreference !== "http" && this.webrtcServerEnabled === null) {
          await this.loadWebRtcStatus();
          if (!this.audioWanted || this.superseded) return;
        }
        this.startAudio();
      } else {
        this.ensureAudio();
      }
      this.raLog("resume", "user play");
      this.pollSoon();
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (
        claimedLeaseId &&
        !this.audioLive &&
        !(err && (err.status === 401 || err.status === 409))
      ) {
        await this.releaseClaimedLease(claimedLeaseId, "play-failed");
      }
      this.handleCommandError(error, "Play");
    } finally {
      this.setPending(false);
    }
  }

  private async pauseEverything({ explicit = true }: { explicit?: boolean } = {}): Promise<void> {
    if (!this.phase3) {
      // Legacy server: keep the pre-Phase-3 command path.
      this.audioWanted = false;
      this.audioInterrupted = false;
      this.needsExplicitPlay = false;
      this.frozenPositionMs = null;
      this.cancelRecovery();
      this.recoveryWindowStart = 0;
      this.discardAudio();
      this.setAudioState("Paused", "");
      await this.sendMutation("/api/pause", "POST", undefined, "Pause");
      return;
    }
    const version = this.nextIntentVersion();
    this.cancelRecovery();
    this.recoveryWindowStart = 0;
    this.audioWanted = false;
    this.audioInterrupted = false;
    this.needsExplicitPlay = false;
    this.frozenPositionMs = null;
    this.pendingTrackBoundary = null;
    this.discardAudio();
    if (!explicit) {
      this.setAudioState("Paused", "");
      return;
    }
    this.setPendingPause(version);
    if (this.state) this.state.playing = false;
    this.setAudioState("Paused \u2014 syncing\u2026", "");
    this.notify();
    try {
      const data = await this.api<StatePayload>("/api/pause", {
        method: "POST",
        body: JSON.stringify({ intent: { version, source: INTENT_SOURCE_USER } }),
      });
      this.absorbIntentVersion(version);
      if (data) this.applyState(data);
      this.confirmPendingPause(data);
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (err && err.status === 401) return;
      if (err && err.status === 409 && /superseded/i.test(err.message || "")) {
        this.handleSuperseded();
        return;
      }
      if (err && err.status === 409 && /stale intent/i.test(err.message || "")) void this.pollState();
      // Keep the pending intent and "syncing" label; it is retried on the
      // next SSE open or online event.
    }
    this.raLog("paused", "user");
  }

  private pauseIntentSatisfied(intent: IntentPayload | null | undefined): boolean {
    if (!this.pendingPause || !intent || intent.kind !== "pause") return false;
    const version = Number(intent.version);
    // A control-only device has no lease, so the server assigns the external
    // intent version; any confirmed pause satisfies it. The listening device
    // uses its own monotonic version.
    return !this.lease || (Number.isFinite(version) && version >= this.pendingPause.version);
  }

  private confirmPendingPause(data: StatePayload | null | undefined): boolean {
    if (!this.pendingPause) return false;
    const intent = data && data.intent;
    if (this.pauseIntentSatisfied(intent)) {
      this.clearPendingPause();
      this.setAudioState("Paused", "");
      return true;
    }
    return false;
  }

  private async retryPendingPause(): Promise<void> {
    if (!this.pendingPause || this.pendingPauseBusy || this.leaving || !this.phase3) return;
    if (this.state && this.pauseIntentSatisfied(this.state.intent)) {
      this.clearPendingPause();
      this.setAudioState("Paused", "");
      return;
    }
    this.pendingPauseBusy = true;
    try {
      const version = this.pendingPause.version;
      const data = await this.api<StatePayload>("/api/pause", {
        method: "POST",
        body: JSON.stringify({
          intent: { version, source: INTENT_SOURCE_USER },
        }),
      });
      this.absorbIntentVersion(version);
      if (data) this.applyState(data);
      this.confirmPendingPause(data);
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (err && err.status === 401) return;
      if (err && err.status === 409 && /stale intent/i.test(err.message || "")) {
        // Another device produced a newer intent. Adopt its version and resolve
        // the pending pause instead of retrying the same stale version forever.
        this.absorbIntentVersion(err.intentVersion);
        const data = await this.api<StatePayload>("/api/state").catch(() => null);
        if (data) this.applyState(data);
        const serverIntent = (this.state && this.state.intent) || {};
        const serverVersion = Number(serverIntent.version) || 0;
        if (serverIntent.kind === "pause" && this.pendingPause && serverVersion >= this.pendingPause.version) {
          this.clearPendingPause();
          this.setAudioState("Paused", "");
        } else {
          this.clearPendingPause();
          this.setAudioState("Playback changed on another device. Press play to resume.", "error");
        }
        return;
      }
      // Network failures leave the intent pending; the next SSE snapshot or
      // online event retries it.
    } finally {
      this.pendingPauseBusy = false;
    }
  }

  private pauseLocallyFromServer(): void {
    this.audioWanted = false;
    this.audioInterrupted = false;
    this.needsExplicitPlay = false;
    this.frozenPositionMs = null;
    this.remotePlayPending = false;
    this.cancelRecovery();
    this.recoveryWindowStart = 0;
    this.discardAudio();
    this.setAudioState("Paused", "");
    this.raLog("paused", "server intent");
  }

  // A control-only device (or the same listener from another tab) explicitly
  // resumed Spotify. Only the lease holder may receive audio, so that tab
  // re-claims and starts a fresh stream instead of staying silent under a UI
  // that says "playing".
  private resumeFromRemotePlayIntent(): void {
    if (this.leaving || !this.lease || this.superseded || this.pendingPause || this.pending) return;
    if (this.audioWanted) return;
    if (document.hidden) {
      this.remotePlayPending = true;
      return;
    }
    if (!["active", "interrupted", "disconnected"].includes(this.listenerState)) return;
    this.remotePlayPending = false;
    this.audioWanted = true;
    this.needsExplicitPlay = false;
    this.audioInterrupted = false;
    this.frozenPositionMs = null;
    this.recoveryWindowStart = 0;
    this.setAudioState("Audio connecting\u2026", "");
    this.claimListener({ takeover: false, gapMs: 0 })
      .then(async (data) => {
        if (!this.audioWanted || this.pendingPause || this.superseded) return;
        if (data && (data.requiresExplicitPlay || data.state === "expired")) {
          this.audioWanted = false;
          this.needsExplicitPlay = true;
          this.setAudioState("Press play to resume.", "error");
          return;
        }
        if (this.transportPreference !== "http" && this.webrtcServerEnabled === null) {
          await this.loadWebRtcStatus();
          if (!this.audioWanted || this.pendingPause || this.superseded) return;
        }
        this.startAudio();
        this.raLog("resume", "remote intent");
      })
      .catch((error) => {
        this.noteError(error);
        this.audioWanted = false;
        this.setAudioState("Press play to resume.", "error");
      });
  }

  async togglePlay(): Promise<void> {
    this.noteUserActivity();
    if (!this.state || this.pending || this.lifecycleBusy) return;
    if (this.rtcGesturePending && this.tryRtcGesturePlay()) return;
    if (this.httpGesture && this.tryHttpGesturePlay()) return;
    const lifecycleState =
      (this.state.lifecycle && this.state.lifecycle.state) || "unavailable";
    const mprisReady = Boolean(this.state.available) && this.state.connection === "connected";
    if (!mprisReady && (lifecycleState === "stopped" || lifecycleState === "failed")) {
      await this.startSpotify();
      return;
    }
    if (lifecycleState === "starting") {
      this.showBanner("Spotify is starting. Tap Play when it is ready.", "info");
      return;
    }
    if (lifecycleState === "stopping") {
      this.showBanner("Spotify is stopping. Try again shortly.", "info");
      return;
    }
    const caps = this.state.capabilities || {};
    if (!this.state.playing && !caps.play && !caps.pause) {
      this.showBanner(LOGIN_REQUIRED_HINT, "info");
      return;
    }
    const wantPlay = !this.state.playing || Boolean(this.pendingPause) || this.needsExplicitPlay;
    if (!this.phase3) {
      if (wantPlay) this.ensureAudio();
      await this.sendMutation(wantPlay ? "/api/play" : "/api/pause", "POST", undefined, wantPlay ? "Play" : "Pause");
      return;
    }
    if (wantPlay) await this.startPlaybackIntent();
    else await this.pauseEverything({ explicit: true });
  }

  async startSpotify(): Promise<void> {
    this.noteUserActivity();
    if (!this.state || this.lifecycleBusy) return;
    this.lifecycleBusy = true;
    this.notify();
    this.showBanner(
      "Starting Spotify. This can take a few seconds; tap Play when it is ready.",
      "info",
    );
    try {
      const status = await this.api<LifecycleStatus>("/api/lifecycle/start", {
        method: "POST",
        timeoutMs: 15000,
      });
      this.applyLifecycle(status);
      this.pollSoon();
    } catch (error) {
      this.handleLifecycleError(error, "Start");
    } finally {
      this.lifecycleBusy = false;
      this.notify();
    }
  }

  async stopSpotify(): Promise<void> {
    this.noteUserActivity();
    if (!this.state || this.lifecycleBusy) return;
    this.lifecycleBusy = true;
    this.notify();
    this.showBanner("Stopping Spotify\u2026", "info");
    try {
      const status = await this.api<LifecycleStatus>("/api/lifecycle/stop", {
        method: "POST",
        timeoutMs: 15000,
      });
      this.applyLifecycle(status);
      this.pollSoon();
    } catch (error) {
      this.handleLifecycleError(error, "Stop");
    } finally {
      this.lifecycleBusy = false;
      this.notify();
    }
  }

  private handleLifecycleError(error: unknown, label: string): void {
    const err = error as ApiError;
    if (!err || err.status === 401) return;
    if (err.lifecycle) this.applyLifecycle(err.lifecycle);
    let text = `${label} failed.`;
    if (err.status === 503) {
      text = "Spotify lifecycle is unavailable. Check the lifecycle agent.";
    } else if (err.status === 429) {
      text = "Too many commands. Wait a moment.";
    } else if (err.message) {
      text = `${label} failed: ${err.message}`;
    }
    this.showBanner(text, "error");
  }

  async nextTrack(): Promise<void> {
    this.noteUserActivity();
    await this.sendMutation("/api/next", "POST", undefined, "Next");
  }

  async previousTrack(): Promise<void> {
    this.noteUserActivity();
    await this.sendMutation("/api/previous", "POST", undefined, "Previous");
  }

  async cycleRepeat(): Promise<void> {
    this.noteUserActivity();
    if (!this.state || this.pending) return;
    const next = this.repeatMode === "none" ? "context" : this.repeatMode === "context" ? "track" : "none";
    await this.sendMutation("/api/repeat", "PUT", { mode: next }, "Repeat");
  }

  async setRepeat(mode: RepeatMode): Promise<void> {
    this.noteUserActivity();
    if (!this.state || this.pending) return;
    const caps = this.state.capabilities || {};
    if (!caps.repeat || this.repeatMode === mode) return;
    await this.sendMutation("/api/repeat", "PUT", { mode }, "Repeat");
  }

  // ---- sleep timer --------------------------------------------------------

  setSleepTimer(mode: SleepTimerMode): void {
    if (mode === "off") {
      this.sleepTimerMode = "off";
      this.sleepTimerEndsAt = null;
      this.notify();
      return;
    }
    if (!this.state) return;
    const remainingTrack =
      mode === "end" ? Math.max(0, durationOf(this.state) - this.currentDisplayedPosition()) : 0;
    const duration = sleepTimerDurationMs(mode, remainingTrack);
    this.sleepTimerMode = mode;
    this.sleepTimerEndsAt = Date.now() + duration;
    this.showBanner(
      mode === "end"
        ? "Sleep timer set for the end of this track."
        : `Sleep timer set for ${mode} minutes.`,
      "info",
    );
    this.notify();
  }

  private checkSleepTimer(): void {
    if (this.sleepTimerMode === "off" || this.sleepTimerEndsAt === null) return;
    if (Date.now() < this.sleepTimerEndsAt) return;
    const mode = this.sleepTimerMode;
    this.sleepTimerMode = "off";
    this.sleepTimerEndsAt = null;
    const canPause =
      Boolean(this.state && this.state.playing) &&
      !this.pending &&
      !this.pendingPause &&
      !this.needsExplicitPlay;
    if (canPause) {
      void this.togglePlay();
      this.showBanner(
        mode === "end" ? "End of track reached. Sleep timer paused playback." : "Sleep timer ended. Paused.",
        "info",
      );
    } else {
      this.showBanner("Sleep timer ended.", "info");
    }
  }

  // ---- Spotify track like -------------------------------------------------

  private syncTrackLike(track: Track | undefined, showTrack: boolean): void {
    const uri = showTrack ? trackUriOf(track) : "";
    if (uri === this.trackLike.uri) return;
    const seq = ++this.trackLikeSeq;
    if (!uri) {
      this.trackLike = { uri: "", liked: false, status: "unavailable" };
      return;
    }
    this.trackLike = { uri, liked: false, status: "loading" };
    void this.fetchTrackLike(uri, seq);
  }

  private async fetchTrackLike(uri: string, seq: number): Promise<void> {
    try {
      const data = await this.api<TrackLikedResponse>(
        `/api/track/liked?uri=${encodeURIComponent(uri)}`,
        { timeoutMs: 15000 },
      );
      if (seq !== this.trackLikeSeq || this.trackLike.uri !== uri) return;
      if (!data || data.uri !== uri || typeof data.liked !== "boolean") {
        this.trackLike = { uri, liked: false, status: "failed" };
      } else {
        this.trackLike = { uri, liked: data.liked, status: "ready" };
      }
    } catch (error) {
      if (seq !== this.trackLikeSeq || this.trackLike.uri !== uri) return;
      const err = error as ApiError;
      if (err && err.status === 401) {
        this.trackLike = { uri, liked: false, status: "failed" };
        this.notify();
        return;
      }
      this.trackLike = { uri, liked: false, status: "failed" };
    }
    this.notify();
  }

  retryTrackLike(): void {
    const current = this.trackLike;
    if (!current.uri || current.status !== "failed") return;
    const seq = ++this.trackLikeSeq;
    this.trackLike = { uri: current.uri, liked: false, status: "loading" };
    this.notify();
    void this.fetchTrackLike(current.uri, seq);
  }

  private async mutateTrackLike(
    uri: string,
    desired: boolean,
    fallbackLiked: boolean,
    seq: number,
  ): Promise<boolean> {
    try {
      const data = await this.api<TrackLikedResponse>("/api/track/liked", {
        method: "POST",
        body: JSON.stringify({ uri, liked: desired }),
        timeoutMs: 20000,
      });
      if (seq !== this.trackLikeSeq || this.trackLike.uri !== uri) return false;
      if (data && data.uri === uri && data.liked === desired) {
        this.trackLike = { uri, liked: desired, status: "ready" };
        this.notify();
        return true;
      }
      this.trackLike = { uri, liked: fallbackLiked, status: "failed" };
    } catch (error) {
      if (seq !== this.trackLikeSeq || this.trackLike.uri !== uri) return false;
      const err = error as ApiError;
      if (err && err.status === 401) {
        // Never leave the heart stuck busy after an expired session.
        this.trackLike = { uri, liked: fallbackLiked, status: "failed" };
        this.notify();
        return false;
      }
      this.trackLike = { uri, liked: fallbackLiked, status: "failed" };
    }
    this.notify();
    return false;
  }

  async toggleTrackLike(): Promise<void> {
    this.noteUserActivity();
    const current = this.trackLike;
    if (current.status === "failed") {
      this.retryTrackLike();
      return;
    }
    if (current.status !== "ready" || !current.uri) return;
    const uri = current.uri;
    const desired = !current.liked;
    const seq = this.trackLikeSeq;
    this.trackLike = { uri, liked: current.liked, status: "busy" };
    this.notify();
    await this.mutateTrackLike(uri, desired, current.liked, seq);
  }

  /**
   * Like the currently displayed track only. Never unlikes, never flips state
   * optimistically, and returns true only when the server confirmed `liked:true`
   * for the same track that is still displayed.
   */
  async likeCurrentTrack(): Promise<boolean> {
    const current = this.trackLike;
    const visibleUri = trackUriOf(this.displayedTrack || (this.state && this.state.track) || undefined);
    if (
      current.status !== "ready" ||
      !current.uri ||
      current.liked ||
      !visibleUri ||
      visibleUri !== current.uri
    ) {
      return false;
    }
    const uri = current.uri;
    const seq = this.trackLikeSeq;
    this.trackLike = { uri, liked: false, status: "busy" };
    this.notify();
    const confirmed = await this.mutateTrackLike(uri, true, false, seq);
    if (!confirmed || seq !== this.trackLikeSeq) return false;
    const confirmedUri = trackUriOf(this.displayedTrack || (this.state && this.state.track) || undefined);
    return (
      confirmedUri === uri &&
      this.trackLike.uri === uri &&
      this.trackLike.liked === true &&
      this.trackLike.status === "ready"
    );
  }

  get lyricsSeekDisabled(): boolean {
    const state = this.state;
    if (!state || this.pending || this.leaving) return true;
    const playback = state.playback || resolvePlayback(state, state.lifecycle);
    if (playback === "login_required") return true;
    const lifecycleState = (state.lifecycle && state.lifecycle.state) || "unavailable";
    if (lifecycleState !== "unavailable" && lifecycleState !== "ready") return true;
    const caps = state.capabilities || {};
    return !state.available || state.connection !== "connected" || !caps.seek || durationOf(state) <= 0;
  }

  // ---- Spotify lyrics -----------------------------------------------------

  private cancelLyricsRequest(): void {
    this.lyricsSeq += 1;
    if (this.lyricsAbort) {
      this.lyricsAbort.abort();
      this.lyricsAbort = null;
    }
  }

  private currentLyricsTarget(): { uri: string; trackKey: string } {
    const track = this.displayedTrack;
    if (!track) return { uri: "", trackKey: this.displayedTrackKey };
    return {
      uri: trackUriOf(track),
      trackKey: this.displayedTrackKey || trackKeyOf(track, this.state),
    };
  }

  private syncLyrics(track: Track | undefined, trackKey: string): void {
    const uri = track ? trackUriOf(track) : "";
    const nextKey = track ? trackKey : "";
    if (this.lyrics.uri === uri && this.lyrics.trackKey === nextKey) return;
    this.cancelLyricsRequest();
    if (!uri) {
      this.lyrics = {
        uri: "",
        trackKey: nextKey,
        status: "unavailable",
        synced: false,
        lines: [],
        reason: nextKey ? "no_uri" : "no_track",
      };
      return;
    }
    if (!this.lyricsOpen) {
      this.lyrics = {
        uri,
        trackKey: nextKey,
        status: "idle",
        synced: false,
        lines: [],
        reason: "",
      };
      return;
    }
    this.startLyricsRequest(uri, nextKey, false);
  }

  private isCurrentLyrics(seq: number, uri: string, trackKey: string): boolean {
    if (seq !== this.lyricsSeq || this.leaving) return false;
    if (this.lyrics.uri !== uri || this.lyrics.trackKey !== trackKey || this.lyrics.status !== "loading") {
      return false;
    }
    const target = this.currentLyricsTarget();
    return target.uri === uri && target.trackKey === trackKey;
  }

  private startLyricsRequest(uri: string, trackKey: string, notify = true): void {
    this.cancelLyricsRequest();
    const seq = this.lyricsSeq;
    const controller = new AbortController();
    this.lyricsAbort = controller;
    this.lyrics = {
      uri,
      trackKey,
      status: "loading",
      synced: false,
      lines: [],
      reason: "",
    };
    if (notify) this.notify();
    void this.fetchLyrics(uri, trackKey, seq, controller);
  }

  private async fetchLyrics(
    uri: string,
    trackKey: string,
    seq: number,
    controller: AbortController,
  ): Promise<void> {
    try {
      const data = await this.api<unknown>(`/api/lyrics?uri=${encodeURIComponent(uri)}`, {
        timeoutMs: 15000,
        signal: controller.signal,
      });
      if (!this.isCurrentLyrics(seq, uri, trackKey)) return;
      const parsed = parseLyricsResponse(data, uri);
      if (!parsed) {
        this.lyrics = { uri, trackKey, status: "failed", synced: false, lines: [], reason: "failed" };
      } else if (!parsed.available) {
        this.lyrics = {
          uri,
          trackKey,
          status: "unavailable",
          synced: false,
          lines: [],
          reason: parsed.reason,
        };
      } else {
        this.lyrics = {
          uri,
          trackKey,
          status: "ready",
          synced: parsed.synced,
          lines: parsed.lines,
          reason: "",
        };
      }
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) {
        // ApiClient starts the login redirect; close/reset the overlay now so
        // an expired session can never leave a loading/lyrics dialog behind.
        this.cancelLyricsRequest();
        this.lyricsOpen = false;
        this.lyrics = { uri: "", trackKey: "", status: "idle", synced: false, lines: [], reason: "" };
        this.notify();
        return;
      }
      if (!this.isCurrentLyrics(seq, uri, trackKey)) return;
      if (err && (err.status === 404 || err.status === 405 || err.status === 501)) {
        this.lyrics = {
          uri,
          trackKey,
          status: "unavailable",
          synced: false,
          lines: [],
          reason: "unsupported",
        };
      } else {
        const reason =
          err && err.status === 429 ? "rate_limited" : err && (err.status === 504 || err.name === "AbortError") ? "timeout" : "failed";
        this.lyrics = { uri, trackKey, status: "failed", synced: false, lines: [], reason };
      }
    } finally {
      if (this.lyricsAbort === controller) this.lyricsAbort = null;
      this.notify();
    }
  }

  openLyrics(): void {
    if (!this.state || this.leaving) return;
    this.lyricsOpen = true;
    const target = this.currentLyricsTarget();
    if (!target.uri) {
      this.cancelLyricsRequest();
      this.lyrics = {
        uri: "",
        trackKey: target.trackKey,
        status: "unavailable",
        synced: false,
        lines: [],
        reason: this.displayedTrack ? "no_uri" : "no_track",
      };
      this.notify();
      return;
    }
    const current = this.lyrics;
    if (
      current.uri === target.uri &&
      current.trackKey === target.trackKey &&
      current.status !== "idle" &&
      current.status !== "failed"
    ) {
      this.notify();
      return;
    }
    this.startLyricsRequest(target.uri, target.trackKey);
  }

  closeLyrics(): void {
    if (!this.lyricsOpen) return;
    this.lyricsOpen = false;
    this.notify();
  }

  retryLyrics(): void {
    const target = this.currentLyricsTarget();
    if (!target.uri) {
      this.cancelLyricsRequest();
      this.lyrics = {
        uri: "",
        trackKey: target.trackKey,
        status: "unavailable",
        synced: false,
        lines: [],
        reason: this.displayedTrack ? "no_uri" : "no_track",
      };
      this.notify();
      return;
    }
    this.startLyricsRequest(target.uri, target.trackKey);
  }

  seekLyricLine(positionMs: number): void {
    if (this.lyricsSeekDisabled || !Number.isFinite(positionMs) || positionMs < 0) return;
    void this.seekTo(positionMs);
  }

  private applyVolumeState(data: StatePayload): void {
    const raw = Number(data.volume);
    if (!Number.isFinite(raw)) return;
    const serverFraction = Math.max(0, Math.min(1, raw));
    this.volumeServerFraction = serverFraction;
    const incomingPercent = Math.round(serverFraction * 100);
    const target = this.volumeTargetPercent;
    if (target !== null) {
      if (Math.abs(incomingPercent - target) <= VOLUME_CONFIRM_PERCENT_TOLERANCE) {
        // Confirmed (allow for the server's 0.02 reconciliation tolerance): show
        // the exact target and keep a short guard against late stale snapshots.
        const effective = target / 100;
        this.volumeServerFraction = effective;
        data.volume = effective;
        if (!this.volumeDragging && this.volumePreview === target) {
          this.volumePreview = null;
        }
      } else {
        // A delayed/out-of-order snapshot still carries the old level. Keep the
        // lean-forward value visible and do not let it overwrite lastVolume.
        data.volume = target / 100;
      }
      return;
    }
    if (this.volumePreview !== null || this.volumeDragging) return;
    if (serverFraction > 0) this.lastVolume = serverFraction;
  }

  private clearVolumeHoldTimer(): void {
    if (!this.volumeHoldTimer) return;
    clearTimeout(this.volumeHoldTimer);
    this.volumeHoldTimer = null;
  }

  private scheduleVolumeHoldExpiry(percent: number): void {
    this.clearVolumeHoldTimer();
    const timer = setTimeout(() => {
      if (this.volumeHoldTimer === timer) this.volumeHoldTimer = null;
      if (this.volumeTargetPercent !== percent) return;
      this.volumeTargetPercent = null;
      if (!this.volumeDragging && this.volumePreview === percent) this.volumePreview = null;
      this.notify();
    }, VOLUME_HOLD_MS);
    this.volumeHoldTimer = timer;
  }

  private beginVolumeOptimistic(percent: number): void {
    this.volumeDragging = false;
    this.volumePreview = percent;
    this.volumeTargetPercent = percent;
    if (percent > 0) this.lastVolume = percent / 100;
    this.clearVolumeHoldTimer();
    this.notify();
  }

  private enqueueVolumeCommit(percent: number): Promise<void> {
    if (this.volumeLoopPromise) {
      if (this.volumeLoopTarget === percent && this.volumeQueuedPercent === null) {
        return this.volumeLoopPromise;
      }
      if (this.volumeQueuedPercent !== percent) {
        this.volumeQueuedPercent = percent;
      }
      return this.volumeLoopPromise;
    }
    this.volumeLoopTarget = percent;
    const promise = this.runVolumeLoop(percent);
    this.volumeLoopPromise = promise;
    return promise;
  }

  private async runVolumeLoop(initial: number): Promise<void> {
    let target: number | null = initial;
    try {
      while (target !== null) {
        this.volumeLoopTarget = target;
        await this.performVolumeCommit(target);
        const next = this.volumeQueuedPercent;
        this.volumeQueuedPercent = null;
        target = next;
      }
    } finally {
      this.volumeLoopPromise = null;
      this.volumeLoopTarget = null;
      if (this.volumeTargetPercent !== null && !this.disposed) {
        this.scheduleVolumeHoldExpiry(this.volumeTargetPercent);
      }
    }
  }

  private async performVolumeCommit(percent: number): Promise<void> {
    // A transport command may have started while the user was dragging.
    // Wait for its completion without polling or losing the final slider value.
    while (this.pending && !this.disposed) {
      await new Promise<void>(resolve => { this.resumeVolume = resolve; });
      this.resumeVolume = undefined;
    }
    if (this.disposed || this.volumeQueuedPercent !== null) return;
    this.setPending(true);
    try {
      const data = await this.api<StatePayload>("/api/volume", {
        method: "PUT",
        body: JSON.stringify({ volume: percent / 100 }),
      });
      if (data) this.applyState(data);
      if (data && data.reconciled === false) {
        this.showBanner("Volume was not confirmed by Spotify.", "error");
      }
    } catch (error) {
      if (this.volumeTargetPercent === percent) {
        this.clearVolumeHoldTimer();
        this.volumeTargetPercent = null;
        this.volumeDragging = false;
        this.volumePreview = null;
        if (this.state && this.volumeServerFraction !== null) {
          this.state.volume = this.volumeServerFraction;
        }
        this.notify();
      }
      this.handleCommandError(error, "Volume");
    } finally {
      this.setPending(false);
      this.pollSoon();
    }
  }

  async setVolume(volume: number): Promise<void> {
    this.noteUserActivity();
    const numeric = Number(volume);
    if (!Number.isFinite(numeric)) return;
    const clamped = Math.max(0, Math.min(1, numeric));
    const percent = Math.round(clamped * 100);
    this.beginVolumeOptimistic(percent);
    await this.enqueueVolumeCommit(percent);
  }

  async toggleMute(): Promise<void> {
    this.noteUserActivity();
    if (!this.state) return;
    const current = this.volumePercent;
    if (current > 0) {
      this.lastVolume = current / 100;
      await this.setVolume(0);
      return;
    }
    const restore = this.lastVolume > 0 ? this.lastVolume : 0.5;
    await this.setVolume(restore);
  }

  async seekTo(positionMs: number): Promise<void> {
    this.noteUserActivity();
    if (!this.state || this.pending) return;
    const duration = durationOf(this.state);
    let target = Math.max(0, Math.round(positionMs));
    if (duration > 0) target = Math.min(duration, target);
    await this.sendMutation("/api/seek", "POST", { positionMs: target }, "Seek");
    // The stream is live; re-anchor the audible clock to the new position after
    // the buffered pipeline delay, not immediately.
    if (this.audioLive) this.resetAudioAnchor("track");
  }

  previewSeek(positionMs: number): void {
    this.draggingSeek = true;
    this.seekPreviewMs = Math.max(0, Math.round(positionMs));
    this.notify();
  }

  commitSeek(positionMs: number): void {
    this.noteUserActivity();
    this.draggingSeek = false;
    this.seekPreviewMs = Math.max(0, Math.round(positionMs));
    this.notify();
    void this.seekTo(positionMs).finally(() => {
      if (this.seekPreviewMs !== null && Math.abs(this.seekPreviewMs - positionMs) < 1) {
        this.seekPreviewMs = null;
        this.notify();
      }
    });
  }

  previewVolume(percent: number): void {
    const numeric = Number(percent);
    if (!Number.isFinite(numeric)) return;
    this.volumeDragging = true;
    this.volumePreview = Math.max(0, Math.min(100, Math.round(numeric)));
    this.volumeTargetPercent = null;
    this.clearVolumeHoldTimer();
    this.notify();
  }

  commitVolume(percent: number): void {
    this.noteUserActivity();
    const numeric = Number(percent);
    if (!Number.isFinite(numeric)) return;
    const rounded = Math.max(0, Math.min(100, Math.round(numeric)));
    if (
      !this.volumeDragging &&
      this.volumePreview === rounded &&
      this.volumeTargetPercent === rounded &&
      this.volumeLoopPromise !== null
    ) {
      return;
    }
    void this.setVolume(rounded / 100);
  }

  // ---- audio transport ----------------------------------------------------

  private streamUrl(): string {
    let base = "/stream";
    if (this.lease && this.lease.streamPath) {
      base = this.lease.streamPath;
    } else if (this.lease && this.lease.leaseId) {
      base = `/stream?lease=${encodeURIComponent(this.lease.leaseId)}&generation=${encodeURIComponent(String(this.lease.generation || 0))}`;
    }
    return `${base}${base.includes("?") ? "&" : "?"}ts=${Date.now()}`;
  }

  private bufferedEnd(): number {
    if (!this.audio || !this.audio.buffered || !this.audio.buffered.length) return 0;
    try {
      return this.audio.buffered.end(this.audio.buffered.length - 1);
    } catch {
      return 0;
    }
  }

  private clearLiveSwitchCap(): void {
    if (this.liveSwitchCapTimer === null) return;
    clearTimeout(this.liveSwitchCapTimer);
    this.liveSwitchCapTimer = null;
  }

  private liveSwitchEligible(): boolean {
    if (!this.phase3 || this.pendingPause || this.superseded || this.leaving || this.audioInterrupted) {
      return false;
    }
    if (!this.audioWanted || !this.audioLive || !this.lease || this.listenerState !== "active") return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    if (!this.audio || !this.audio.getAttribute("src") || this.audio.error || this.audio.paused) return false;
    return this.bufferedEnd() > 0;
  }

  private beginLiveSwitch(): LiveSwitchContext {
    this.clearLiveSwitchCap();
    this.liveSwitchToken += 1;
    this.liveSwitchWaitingToken = 0;
    this.liveSwitchWaitingOwner = 0;
    if (this.audio) this.audio.muted = true;
    const ctx: LiveSwitchContext = {
      token: this.liveSwitchToken,
      preKey: this.stateTrackKey || this.displayedTrackKey || "",
      src: (this.audio && this.audio.getAttribute("src")) || "",
      leaseId: this.lease ? this.lease.leaseId : "",
      generation: this.lease ? this.lease.generation : 0,
    };
    this.liveSwitchCapTimer = setTimeout(() => {
      this.liveSwitchCapTimer = null;
      if (ctx.token !== this.liveSwitchToken) return;
      this.cancelLiveSwitch();
      if (this.phase3 && this.audioWanted && !this.pendingPause && !this.superseded && !this.leaving) {
        this.startAudio();
      }
    }, LIVE_SWITCH_MAX_MS);
    return ctx;
  }

  private liveSwitchStillValid(ctx: LiveSwitchContext | null): boolean {
    if (!ctx || ctx.token !== this.liveSwitchToken) return false;
    if (
      !this.audioLive ||
      !this.audioWanted ||
      this.pendingPause ||
      this.superseded ||
      this.leaving ||
      this.audioInterrupted
    ) {
      return false;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    if (!this.lease || this.lease.leaseId !== ctx.leaseId || this.lease.generation !== ctx.generation) {
      return false;
    }
    if (this.listenerState !== "active") return false;
    if (!this.audio || this.audio.error || this.audio.paused) return false;
    if ((this.audio.getAttribute("src") || "") !== ctx.src) return false;
    return true;
  }

  private endLiveSwitchMute(ctx: LiveSwitchContext | null): void {
    if (!ctx || ctx.token !== this.liveSwitchToken) return;
    this.clearLiveSwitchCap();
    if (this.liveSwitchWaitingToken === ctx.token) {
      this.liveSwitchWaitingToken = 0;
      this.liveSwitchWaitingOwner = 0;
    }
    if (this.audio) this.audio.muted = false;
  }

  private cancelLiveSwitch(): void {
    this.liveSwitchToken += 1;
    this.liveSwitchWaitingToken = 0;
    this.liveSwitchWaitingOwner = 0;
    this.clearLiveSwitchCap();
    if (this.audio) this.audio.muted = false;
  }

  private jumpToLiveEdge(): boolean {
    if (!this.audio) return false;
    const end = this.bufferedEnd();
    if (!(end > 0)) return false;
    const current = Number(this.audio.currentTime) || 0;
    const target = Math.max(0, end - LIVE_EDGE_MARGIN_S);
    const next = Math.max(current, target);
    try {
      if (next > current + 0.02) this.audio.currentTime = next;
      const after = Number(this.audio.currentTime) || 0;
      if (next > current + 0.02 && Math.abs(after - next) > 0.25) return false;
    } catch {
      return false;
    }
    this.lastProgressCurrentTime = Number(this.audio.currentTime) || this.lastProgressCurrentTime;
    this.lastAudioProgressAt = performance.now();
    this.lastBufferedEnd = this.bufferedEnd();
    return true;
  }

  private async holdMutePastLiveEdge(ctx: LiveSwitchContext, jumpAt: number): Promise<string> {
    const deadline = performance.now() + LIVE_STALE_GUARD_MS;
    while (performance.now() < deadline) {
      if (ctx.token !== this.liveSwitchToken) return "cancelled";
      if (!this.liveSwitchStillValid(ctx)) return "invalid";
      const current = this.audio ? Number(this.audio.currentTime) || 0 : 0;
      if (current >= jumpAt + LIVE_STALE_GUARD_S) return "ok";
      await sleep(20);
    }
    return "timeout";
  }

  private async switchLiveAudioToTrack(ctx: LiveSwitchContext): Promise<void> {
    this.liveSwitchWaitingToken = ctx.token;
    this.liveSwitchWaitingOwner = this.pendingOwner;
    try {
      const deadline = performance.now() + LIVE_SWITCH_CONFIRM_MS;
      let confirmed = false;
      let nextPollAt = performance.now() + 400;
      while (performance.now() < deadline) {
        // Pause, takeover, offline, interruption or a cancel path bumps the
        // token; that path owns the mute cleanup and restart decision.
        if (ctx.token !== this.liveSwitchToken) return;
        if (!this.liveSwitchStillValid(ctx)) break;
        // Only the server's track key confirms the change. displayedTrackKey
        // lags behind it during the title-delay window, so accepting a
        // displayed-only difference could confirm before the new state arrives.
        const changed = this.stateTrackKey
          ? this.stateTrackKey !== ctx.preKey
          : this.displayedTrackKey && this.displayedTrackKey !== ctx.preKey;
        if (changed) {
          confirmed = true;
          break;
        }
        // Without a healthy SSE stream nothing else would refresh state during
        // the wait, so poll on a slow cadence instead of timing out.
        if (performance.now() >= nextPollAt) {
          nextPollAt += 400;
          if (!(typeof this.sseState === "string" && this.sseState === "open")) void this.pollState();
        }
        await sleep(25);
      }
      if (ctx.token !== this.liveSwitchToken) return;
      if (confirmed && this.liveSwitchStillValid(ctx) && this.jumpToLiveEdge()) {
        const jumpAt = Number(this.audio ? this.audio.currentTime : 0) || 0;
        const guard = await this.holdMutePastLiveEdge(ctx, jumpAt);
        if (ctx.token !== this.liveSwitchToken) return;
        if (guard !== "ok") {
          // The element never moved past the old-track tail (stalled seek or a
          // late state change). Unmute and use the proven refetch path instead
          // of leaking silence or stale audio.
          this.clearLiveSwitchCap();
          if (this.audio) this.audio.muted = false;
          if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) return;
          this.startAudio();
          return;
        }
        this.clearLiveSwitchCap();
        if (this.audio) this.audio.muted = false;
        // The delayed title timer normally waits out the buffered old-track
        // audio. The jump skipped that tail, so apply the confirmed track now
        // and anchor it at the post-jump media time.
        if (this.trackDelayTimer) {
          clearTimeout(this.trackDelayTimer);
          this.trackDelayTimer = null;
        }
        if (this.state) {
          const playback = this.state.playback || resolvePlayback(this.state, this.state.lifecycle);
          const visible = playback === "idle" || playback === "playing";
          this.renderTrackInfo(this.state, playback, visible);
        }
        this.audioLive = true;
        this.resetAudioAnchor("track");
        this.raLog("live switch", `ct=${(Number(this.audio ? this.audio.currentTime : 0) || 0).toFixed(2)}`);
        return;
      }
      // Confirmation timed out, the stream/lease is no longer valid, or there
      // is no buffered live edge: fall back to the existing refetch path.
      this.clearLiveSwitchCap();
      if (this.audio) this.audio.muted = false;
      if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) return;
      this.startAudio();
    } finally {
      if (this.liveSwitchWaitingToken === ctx.token) {
        this.liveSwitchWaitingToken = 0;
        this.liveSwitchWaitingOwner = 0;
      }
    }
  }

  private cancelWebRtc(): void {
    this.webrtcToken += 1;
    this.rtcGesturePending = false;
    this.webrtcProgressAt = 0;
    this.webrtcLastPackets = -1;
    this.webrtcLastBytes = -1;
    this.webrtcSamples = [];
    this.webrtcWindow = null;
    this.webrtcStats = null;
    this.webrtcStatsAt = 0;
    const session = this.webrtcSession;
    this.webrtcSession = null;
    if (!session) return;
    try {
      session.close();
    } catch {
      // The peer may already be closed.
    }
  }

  /** Browser, server and lease can negotiate WebRTC (independent of preference). */
  private canUseWebRtc(): boolean {
    return (
      this.webrtcServerEnabled === true &&
      this.webrtcSupported &&
      typeof globalThis !== "undefined" &&
      typeof (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === "function" &&
      Boolean(this.lease && this.lease.leaseId)
    );
  }

  private canAutoRetryWebRtc(): boolean {
    if (!this.webrtcFallback || !this.canUseWebRtc()) return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    return performance.now() >= this.autoRetryAt;
  }

  private maybeAutoRetryAtTrackBoundary(): void {
    const boundary = this.pendingTrackBoundary;
    this.pendingTrackBoundary = null;
    if (!boundary) return;
    // Only retry at a boundary that still matches the server's current track;
    // a queued boundary from an older state must not interrupt a later track.
    if (!boundary.nextKey || boundary.nextKey !== this.stateTrackKey) return;
    if (
      this.pending ||
      this.pendingPause ||
      this.superseded ||
      this.leaving ||
      this.audioInterrupted ||
      !this.audioWanted ||
      !this.audioLive ||
      this.activeTransport !== "http" ||
      this.webrtcSession ||
      (this.audio && this.audio.muted) ||
      this.transportPreference !== "auto" ||
      !this.canAutoRetryWebRtc()
    ) {
      return;
    }
    // A new track is a safe boundary: the old HTTP stream can be replaced
    // without cutting off audio mid-track. Failed retries still grow cooldown.
    this.raLog("webrtc retry", "track boundary");
    this.startAudio({ recovery: true });
  }

  // Always discard the old media response before starting a fresh one: a live
  // HTTP stream can otherwise keep playing a stale buffered backlog. Closing
  // WebRTC here also keeps exactly one audio player/output at a time.
  private discardAudio(): void {
    this.cancelLiveSwitch();
    this.cancelWebRtc();
    this.httpPlaybackToken += 1;
    this.httpGesture = null;
    this.activeTransport = "http";
    this.autoRetryInFlight = false;
    this.autoRetryStartedAt = 0;
    if (!this.audio) return;
    if (this.suppressTimer) {
      clearTimeout(this.suppressTimer);
      this.suppressTimer = null;
    }
    this.suppressAudioEvents = true;
    try {
      this.audio.pause();
    } catch {
      // Ignore.
    }
    try {
      this.audio.removeAttribute("src");
      (this.audio as HTMLAudioElement & { srcObject?: MediaStream | null }).srcObject = null;
      this.audio.load();
    } catch {
      // Ignore.
    }
    this.suppressTimer = setTimeout(() => {
      this.suppressTimer = null;
      this.suppressAudioEvents = false;
    }, 0);
    this.audioLive = false;
    this.audioAnchor = null;
    this.audioStartedAt = 0;
    this.audioTrackKey = "";
    this.lastProgressCurrentTime = 0;
    this.lastBufferedEnd = 0;
  }

  private ensureAudio(): void {
    this.audioWanted = true;
    if (!this.audio) return;
    const srcObject = (this.audio as HTMLAudioElement & { srcObject?: MediaStream | null }).srcObject;
    if (this.audioLive && (this.audio.getAttribute("src") || srcObject)) {
      const playback = this.audio.play();
      if (playback && typeof playback.catch === "function") playback.catch(() => {});
      return;
    }
    this.startAudio();
  }

  private startAudio(options: { recovery?: boolean; forceHttp?: boolean } = {}): void {
    const recovering = Boolean(options && options.recovery);
    const forceHttp = Boolean(options.forceHttp) || this.transportPreference === "http";
    if (!this.audioWanted || !this.audio || this.leaving) return;
    if (!forceHttp && this.transportPreference === "webrtc" && !this.canUseWebRtc()) {
      // Explicit WebRTC never falls back silently. Keep the preference and
      // expose the actionable Switch to HTTP path instead.
      this.handleExplicitWebRtcUnavailable();
      return;
    }
    if (!recovering) {
      this.needsExplicitPlay = false;
      this.audioInterrupted = false;
      this.frozenPositionMs = null;
    }
    const wasFallback = this.webrtcFallback;
    const autoRetry =
      this.transportPreference === "auto" && wasFallback && !forceHttp && this.canAutoRetryWebRtc();
    const useWebRtc =
      !forceHttp &&
      (this.transportPreference === "webrtc" ||
        (this.transportPreference === "auto" &&
          this.canUseWebRtc() &&
          (!wasFallback || autoRetry)));
    // Remember the position that corresponds to the first sample of this fresh
    // stream. The browser may buffer for ~2 s before `playing`; using the
    // position at that later moment would put the bar ahead of audible audio.
    const baseNow =
      this.state && this.state.playing
        ? (Number(this.anchorPositionMs) || 0) + Math.max(0, performance.now() - this.anchorAt)
        : Number(this.anchorPositionMs) || 0;
    this.streamStartPositionMs = Math.max(0, baseNow);
    this.streamAnchorPending = true;
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.interruptionTimer) {
      clearTimeout(this.interruptionTimer);
      this.interruptionTimer = null;
    }
    this.discardAudio();
    this.audioStartedAt = performance.now();
    this.lastAudioProgressAt = this.audioStartedAt;
    this.audioTrackKey = this.displayedTrackKey || this.stateTrackKey || "";
    if (useWebRtc) {
      this.autoRetryInFlight = autoRetry;
      if (autoRetry) this.raLog("webrtc retry", "safe boundary");
      this.startWebRtcAudio(recovering);
      return;
    }
    this.autoRetryInFlight = false;
    this.activeTransport = "http";
    this.audio.src = this.streamUrl();
    if (recovering) {
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
    } else {
      this.setAudioState("Connecting audio\u2026", "");
    }
    this.raLog("stream start", this.lease ? `gen=${this.lease.generation}` : "legacy");
    const playbackToken = this.httpPlaybackToken;
    const playbackSrc = this.audio.getAttribute("src") || "";
    const playbackLeaseId = this.lease ? this.lease.leaseId : "";
    const playbackGeneration = this.lease ? this.lease.generation : 0;
    let playback: Promise<void> | undefined;
    try {
      playback = this.audio.play();
    } catch {
      this.handleAudioInterruption("play failed");
      return;
    }
    if (playback && typeof playback.catch === "function") {
      playback.catch((error: unknown) => {
        if (playbackToken !== this.httpPlaybackToken) return;
        if (this.leaving || this.superseded || this.pendingPause || !this.audioWanted) return;
        if ((this.audio && (this.audio.getAttribute("src") || "")) !== playbackSrc) return;
        const err = error as DOMException;
        if (err && err.name === "AbortError") return;
        if (err && err.name === "NotAllowedError") {
          // Keep the existing HTTP source and lease. The next Play click
          // calls audio.play() synchronously inside the gesture, avoiding a
          // new play/claim loop or pausing the remote session.
          this.needsExplicitPlay = true;
          this.httpGesture = {
            token: playbackToken,
            src: playbackSrc,
            leaseId: playbackLeaseId,
            generation: playbackGeneration,
          };
          this.setAudioState("Tap play to start audio", "");
          return;
        }
        this.handleAudioInterruption("play rejected");
      });
    }
  }

  private startWebRtcAudio(recovering: boolean): void {
    const token = ++this.webrtcToken;
    this.activeTransport = "webrtc";
    this.webrtcStats = null;
    this.webrtcStatsAt = 0;
    this.webrtcWindow = null;
    this.webrtcSamples = [];
    this.rtcGesturePending = false;
    this.webrtcProgressAt = performance.now();
    this.webrtcLastPackets = -1;
    this.webrtcLastBytes = -1;
    this.setAudioState(recovering ? "Audio interrupted \u2014 reconnecting\u2026" : "Connecting audio\u2026", recovering ? "error" : "");
    this.raLog("webrtc start", this.lease ? `gen=${this.lease.generation}` : "no-lease");
    const leaseId = this.lease ? this.lease.leaseId : "";
    const generation = this.lease ? this.lease.generation : 0;
    let session: WebRtcPlaybackSession | null = null;
    const isCurrent = () =>
      token === this.webrtcToken &&
      session !== null &&
      this.webrtcSession === session &&
      !this.leaving &&
      !this.superseded &&
      this.audioWanted &&
      !this.pendingPause &&
      Boolean(this.lease && this.lease.leaseId === leaseId && this.lease.generation === generation);
    session = new WebRtcPlaybackSession({
      isCurrent,
      postOffer: async (offer, signal) => {
        if (!isCurrent() || !this.lease || this.lease.leaseId !== leaseId || this.lease.generation !== generation) {
          throw new WebRtcStaleError();
        }
        let answer: unknown;
        try {
          answer = await this.api<unknown>(WEBRTC_OFFER_PATH, {
            method: "POST",
            body: JSON.stringify({ type: offer.type, sdp: offer.sdp }),
            timeoutMs: 10000,
            signal,
          });
        } catch (error) {
          // Never surface server error bodies that might echo SDP/session data.
          this.lastError = "webrtc offer failed";
          throw error;
        }
        if (!isCurrent() || !this.lease || this.lease.leaseId !== leaseId || this.lease.generation !== generation) {
          throw new WebRtcStaleError();
        }
        return answer;
      },
      onTrack: (stream) => this.onWebRtcTrack(token, stream, recovering),
      onStats: (stats) => this.onWebRtcStats(token, stats),
      onFailure: (reason) => this.handleWebRtcFailure(token, reason),
    });
    this.webrtcSession = session;
    void session.start();
  }

  private onWebRtcTrack(token: number, stream: MediaStream, recovering: boolean): void {
    if (
      token !== this.webrtcToken ||
      !this.webrtcSession ||
      !this.audioWanted ||
      this.leaving ||
      this.superseded ||
      !this.lease
    ) {
      return;
    }
    const audio = this.audio;
    if (!audio) return;
    try {
      audio.pause();
    } catch {
      // Ignore.
    }
    try {
      audio.removeAttribute("src");
    } catch {
      // Ignore.
    }
    try {
      (audio as HTMLAudioElement & { srcObject?: MediaStream | null }).srcObject = stream;
      audio.volume = Math.max(0, Math.min(1, this.getLocalVolume() / 100));
    } catch {
      this.handleWebRtcFailure(token, "track-unavailable");
      return;
    }
    this.rtcGesturePending = false;
    this.webrtcProgressAt = performance.now();
    this.webrtcLastPackets = -1;
    this.webrtcLastBytes = -1;
    let playback: Promise<void> | undefined;
    try {
      playback = audio.play();
    } catch {
      this.handleWebRtcFailure(token, "track-unavailable");
      return;
    }
    if (playback && typeof playback.catch === "function") {
      playback.catch((error: unknown) => {
        if (
          token !== this.webrtcToken ||
          !this.webrtcSession ||
          !this.audioWanted ||
          this.pendingPause ||
          this.superseded ||
          this.leaving
        ) {
          return;
        }
        const err = error as DOMException;
        if (err && err.name === "AbortError") return;
        if (err && err.name === "NotAllowedError") {
          // Keep the already-negotiated stream and lease. The next Play click
          // calls audio.play() synchronously inside the gesture, avoiding a
          // fresh offer/claim loop while preserving the browser policy.
          this.rtcGesturePending = true;
          this.needsExplicitPlay = true;
          this.setAudioState("Tap play to start audio", "");
          return;
        }
        this.handleWebRtcFailure(token, "connection-failed");
      });
    }
  }

  private onWebRtcStats(token: number, stats: WebRtcStatsSummary | null): void {
    if (token !== this.webrtcToken || !this.webrtcSession || !this.lease) return;
    const now = performance.now();
    if (!stats) {
      this.webrtcStats = null;
      this.webrtcStatsAt = 0;
      this.webrtcSamples = [];
      this.webrtcWindow = null;
      if (this.audioWanted && !this.pendingPause && this.audioLive) {
        this.lastAudioProgressAt = this.webrtcProgressAt || now;
      }
      this.notify();
      return;
    }
    this.webrtcStats = stats;
    this.webrtcStatsAt = now;
    if (this.webrtcLastPackets < 0 && this.webrtcLastBytes < 0) {
      this.webrtcLastPackets = stats.packetsReceived;
      this.webrtcLastBytes = stats.bytesReceived;
      if (stats.packetsReceived > 0 || stats.bytesReceived > 0) {
        this.webrtcProgressAt = now;
      }
    } else if (
      stats.packetsReceived > this.webrtcLastPackets ||
      stats.bytesReceived > this.webrtcLastBytes
    ) {
      this.webrtcLastPackets = Math.max(this.webrtcLastPackets, stats.packetsReceived);
      this.webrtcLastBytes = Math.max(this.webrtcLastBytes, stats.bytesReceived);
      this.webrtcProgressAt = now;
    }

    // A counter reset (new peer, reconnect, or stats-source restart) must not
    // be interpreted as loss or concealment. A gap beyond the bounded window
    // (for example a suspended tab or missed polls) starts a fresh window too;
    // pre-gap counters must never be combined with post-gap samples.
    const maxGapMs = WEBRTC_DEGRADE_WINDOW_MS + WEBRTC_DEGRADE_WINDOW_SLACK_MS;
    let previous: WebRtcStatsSample | undefined =
      this.webrtcSamples[this.webrtcSamples.length - 1];
    if (previous && (now < previous.at || now - previous.at > maxGapMs)) {
      this.webrtcSamples = [];
      this.webrtcWindow = null;
      previous = undefined;
    }
    const counterRegressed =
      previous &&
      (stats.packetsReceived < previous.packetsReceived ||
        (stats.packetsLost !== null && previous.packetsLost !== null && stats.packetsLost < previous.packetsLost) ||
        (stats.totalSamplesReceived !== null &&
          previous.totalSamplesReceived !== null &&
          stats.totalSamplesReceived < previous.totalSamplesReceived) ||
        (stats.concealedSamples !== null &&
          previous.concealedSamples !== null &&
          stats.concealedSamples < previous.concealedSamples));
    if (counterRegressed) this.webrtcSamples = [];
    this.webrtcSamples.push({
      at: now,
      packetsReceived: stats.packetsReceived,
      packetsLost: stats.packetsLost,
      concealedSamples: stats.concealedSamples,
      totalSamplesReceived: stats.totalSamplesReceived,
    });
    // Bound memory while keeping enough history for the rolling window baseline.
    const cutoff = now - (WEBRTC_DEGRADE_WINDOW_MS + WEBRTC_DEGRADE_WINDOW_SLACK_MS) * 2;
    while (this.webrtcSamples.length > 2 && this.webrtcSamples[0].at < cutoff) {
      this.webrtcSamples.shift();
    }
    this.webrtcWindow = evaluateWebRtcWindow(this.webrtcSamples, WEBRTC_DEGRADE_WINDOW_MS);
    const degraded = webRtcDegradationReason(this.webrtcWindow);

    if (this.audioWanted && !this.pendingPause && this.audioLive) {
      this.lastAudioProgressAt = this.webrtcProgressAt || now;
    }

    if (degraded) {
      if (this.transportPreference === "auto") {
        if (
          this.audioWanted &&
          !this.pendingPause &&
          !this.superseded &&
          !this.leaving &&
          this.activeTransport === "webrtc" &&
          this.webrtcSession
        ) {
          this.handleAutoWebRtcFallback(degraded);
          return;
        }
      } else if (this.transportPreference === "webrtc") {
        this.setTransportTrouble("degraded", degraded);
      }
    } else if (
      this.transportPreference === "webrtc" &&
      this.transportTroubleKind === "degraded" &&
      this.webrtcWindow
    ) {
      // A full healthy window supersedes an earlier sustained-degradation
      // warning without changing the selected transport.
      this.clearTransportTrouble(false);
    }
    this.notify();
  }

  private tryHttpGesturePlay(): boolean {
    const gesture = this.httpGesture;
    if (!gesture) return false;
    if (!this.audio || !this.audioWanted) {
      this.httpGesture = null;
      return false;
    }
    const src = this.audio.getAttribute("src") || "";
    const leaseId = this.lease ? this.lease.leaseId : "";
    const generation = this.lease ? this.lease.generation : 0;
    const valid =
      gesture.token === this.httpPlaybackToken &&
      this.activeTransport === "http" &&
      Boolean(src) &&
      src === gesture.src &&
      leaseId === gesture.leaseId &&
      generation === gesture.generation &&
      this.listenerState === "active" &&
      !this.pendingPause &&
      !this.superseded &&
      !this.leaving &&
      !this.pending &&
      !this.lifecycleBusy &&
      Boolean(this.state && this.state.playing);
    this.httpGesture = null;
    if (!valid) return false;
    const token = gesture.token;
    const audio = this.audio;
    let playback: Promise<void> | undefined;
    try {
      // Must be called synchronously from the click handler.
      playback = audio.play();
    } catch (error) {
      this.handleHttpGestureError(token, error);
      return true;
    }
    if (playback && typeof playback.then === "function") {
      playback.then(
        () => {
          if (token !== this.httpPlaybackToken || !this.audioWanted) return;
          this.needsExplicitPlay = false;
          this.audioInterrupted = false;
          this.frozenPositionMs = null;
        },
        (error: unknown) => {
          if (token !== this.httpPlaybackToken || !this.audioWanted) return;
          this.handleHttpGestureError(token, error);
        },
      );
    }
    return true;
  }

  private handleHttpGestureError(token: number, error: unknown): void {
    if (token !== this.httpPlaybackToken) return;
    const err = error as DOMException | null;
    if (err && err.name === "AbortError") return;
    if (err && err.name === "NotAllowedError") {
      if (!this.audio || !this.audioWanted || this.leaving || this.superseded || this.pendingPause) return;
      const src = this.audio.getAttribute("src") || "";
      if (!src) return;
      this.httpGesture = {
        token,
        src,
        leaseId: this.lease ? this.lease.leaseId : "",
        generation: this.lease ? this.lease.generation : 0,
      };
      this.needsExplicitPlay = true;
      this.setAudioState("Tap play to start audio", "");
      return;
    }
    this.httpGesture = null;
    this.handleAudioInterruption("play rejected");
  }

  private tryRtcGesturePlay(): boolean {
    if (!this.rtcGesturePending || !this.webrtcSession || !this.audio || !this.audioWanted) return false;
    this.rtcGesturePending = false;
    this.webrtcProgressAt = performance.now();
    if (!this.state || !this.state.playing || this.pending || this.lifecycleBusy) return false;
    const token = this.webrtcToken;
    let playback: Promise<void> | undefined;
    try {
      // Must be called synchronously from the click handler.
      playback = this.audio.play();
    } catch (error) {
      this.handleRtcGestureError(token, error);
      return true;
    }
    if (playback && typeof playback.then === "function") {
      playback.then(
        () => {
          if (token !== this.webrtcToken) return;
          this.rtcGesturePending = false;
          this.needsExplicitPlay = false;
          this.audioInterrupted = false;
          this.frozenPositionMs = null;
        },
        (error: unknown) => {
          if (token !== this.webrtcToken) return;
          this.handleRtcGestureError(token, error);
        },
      );
    }
    return true;
  }

  private handleRtcGestureError(token: number, error: unknown): void {
    const err = error as DOMException | null;
    if (err && err.name === "AbortError") return;
    if (err && err.name === "NotAllowedError") {
      this.rtcGesturePending = true;
      this.needsExplicitPlay = true;
      this.setAudioState("Tap play to start audio", "");
      return;
    }
    this.rtcGesturePending = false;
    this.handleWebRtcFailure(token, "connection-failed");
  }

  private scheduleAutoRetryAfterFallback(): void {
    const now = performance.now();
    if (
      this.autoRetryStartedAt > 0 &&
      now - this.autoRetryStartedAt >= WEBRTC_AUTO_RETRY_STABLE_MS
    ) {
      // Healthy WebRTC for a full stability interval resets the backoff.
      this.autoRetryAttempts = 0;
    }
    this.autoRetryAttempts = Math.min(this.autoRetryAttempts + 1, 8);
    const cooldown = Math.min(
      WEBRTC_AUTO_RETRY_MAX_COOLDOWN_MS,
      WEBRTC_AUTO_RETRY_BASE_COOLDOWN_MS * Math.pow(2, Math.max(0, this.autoRetryAttempts - 1)),
    );
    this.autoRetryAt = now + cooldown;
    this.autoRetryStartedAt = 0;
    this.autoRetryInFlight = false;
  }

  private handleAutoWebRtcFallback(reason: string): void {
    if (this.transportPreference !== "auto") return;
    const wasLive = this.audioLive;
    if (wasLive) this.frozenPositionMs = this.currentDisplayedPosition();
    this.webrtcFallback = true;
    this.webrtcFallbackReason = reason;
    this.scheduleAutoRetryAfterFallback();
    this.raLog("webrtc fallback", reason);
    if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) {
      this.discardAudio();
      this.notify();
      return;
    }
    this.showBanner(fallbackBannerText(reason), "info");
    // Switch directly on the same lease at this safe boundary instead of
    // arming another full claim/recovery cycle. HTTP playback then continues
    // until WebRTC is retried after its cooldown.
    this.startAudio({ forceHttp: true, recovery: wasLive });
  }

  private handleExplicitWebRtcFailure(reason: WebRtcFailureReason): void {
    const wasLive = this.audioLive;
    if (wasLive) this.frozenPositionMs = this.currentDisplayedPosition();
    else if (this.frozenPositionMs === null) this.frozenPositionMs = Number(this.anchorPositionMs) || 0;
    this.audioWanted = false;
    this.audioInterrupted = true;
    this.needsExplicitPlay = true;
    this.discardAudio();
    // Keep the selected transport visible as not connected instead of
    // pretending HTTP became active.
    this.activeTransport = "webrtc";
    this.setAudioState("WebRTC failed \u2014 press play to retry or switch to HTTP.", "error");
    this.setTransportTrouble("failed", reason);
    this.raLog("webrtc failure", reason);
  }

  private handleExplicitWebRtcUnavailable(): void {
    this.audioWanted = false;
    this.audioInterrupted = true;
    this.needsExplicitPlay = true;
    this.discardAudio();
    this.activeTransport = "webrtc";
    this.setAudioState("WebRTC is unavailable \u2014 switch to HTTP to continue.", "error");
    this.setTransportTrouble("unavailable", "unavailable");
  }

  private setTransportTrouble(
    kind: "degraded" | "failed" | "unavailable",
    reason: string,
  ): void {
    const key = `${kind}:${reason}`;
    if (this.transportTroubleKey === key && this.transportNotice) return;
    this.transportTroubleKind = kind;
    this.transportTroubleReason = reason;
    this.transportTroubleKey = key;
    const text =
      kind === "degraded"
        ? `WebRTC is unstable (${transportReasonText(reason)}).`
        : kind === "failed"
          ? "WebRTC failed. Switch to HTTP to continue."
          : "WebRTC is unavailable. Switch to HTTP to continue.";
    this.transportNotice = {
      text,
      actionLabel: "Switch to HTTP",
      tone: "info",
      action: () => {
        void this.setTransportPreference("http");
      },
    };
    this.notify();
  }

  private clearTransportTrouble(notify = true): void {
    if (!this.transportTroubleKind && !this.transportNotice && !this.transportTroubleKey) return;
    this.transportTroubleKind = "";
    this.transportTroubleReason = "";
    this.transportTroubleKey = "";
    this.transportNotice = null;
    if (notify) this.notify();
  }

  private handleWebRtcFailure(token: number, reason: WebRtcFailureReason): void {
    if (token !== this.webrtcToken) return;
    const session = this.webrtcSession;
    this.webrtcSession = null;
    this.webrtcStats = null;
    this.webrtcStatsAt = 0;
    this.webrtcWindow = null;
    this.webrtcSamples = [];
    this.rtcGesturePending = false;
    this.autoRetryInFlight = false;
    if (session) {
      try {
        session.close();
      } catch {
        // Already closed by the session's failure path.
      }
    }
    if (this.transportPreference === "webrtc") {
      if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) {
        this.discardAudio();
        this.notify();
        return;
      }
      this.handleExplicitWebRtcFailure(reason);
      return;
    }
    if (
      this.transportPreference !== "auto" ||
      !this.audioWanted ||
      this.pendingPause ||
      this.superseded ||
      this.leaving
    ) {
      this.discardAudio();
      this.notify();
      return;
    }
    this.handleAutoWebRtcFallback(reason);
  }

  private connectionTransportInfo(): {
    transport: TransportKind | "none";
    state: "live" | "connecting" | "trouble" | "idle";
    label: string;
  } {
    if (this.audioLive) {
      if (this.activeTransport === "webrtc") {
        return { transport: "webrtc", state: "live", label: "WebRTC" };
      }
      return { transport: "http", state: "live", label: "HTTP" };
    }
    if (this.webrtcSession || this.activeTransport === "webrtc") {
      if (this.webrtcSession || this.transportPreference !== "webrtc" || !this.transportTroubleKind) {
        return { transport: "webrtc", state: "connecting", label: "WebRTC (connecting\u2026)" };
      }
    }
    if (this.transportPreference === "webrtc" && this.transportTroubleKind) {
      return { transport: "none", state: "trouble", label: "WebRTC (not connected)" };
    }
    if (this.activeTransport === "http" && this.audioWanted) {
      return { transport: "http", state: "connecting", label: "HTTP (connecting\u2026)" };
    }
    return { transport: "none", state: "idle", label: "No active audio" };
  }

  private buildConnectionDetails(): ConnectionDetails {
    const preference = this.transportPreference;
    const preferenceLabel = TRANSPORT_PREFERENCE_LABELS[preference];
    const info = this.connectionTransportInfo();
    const now = performance.now();
    const statsAgeMs =
      this.webrtcStatsAt > 0 ? Math.max(0, Math.round(now - this.webrtcStatsAt)) : null;
    const metric = (
      state: ConnectionMetricState,
      value: number | null = null,
    ): ConnectionMetric => ({ state, value });

    let statsStatus: ConnectionDetails["statsStatus"];
    let loss = metric("idle");
    let jitter = metric("idle");
    let buffer = metric("idle");
    let concealment = metric("idle");

    if (info.transport === "http") {
      statsStatus = "http";
      loss = jitter = buffer = concealment = metric("http");
    } else if (info.transport === "webrtc") {
      if (!this.webrtcStats || statsAgeMs === null) {
        statsStatus = "unavailable";
        loss = jitter = buffer = concealment = metric("unavailable");
      } else if (statsAgeMs > WEBRTC_STATS_STALE_MS) {
        statsStatus = "stale";
        loss = jitter = buffer = concealment = metric("stale");
      } else {
        statsStatus = "live";
        const windowReady = this.webrtcWindow !== null;
        const lossPercent = this.webrtcWindow ? this.webrtcWindow.lossPercent : null;
        const concealmentPercent = this.webrtcWindow ? this.webrtcWindow.concealmentPercent : null;
        if (lossPercent !== null) {
          loss = metric("value", lossPercent);
        } else if (
          this.webrtcStats.packetsLost === null ||
          (windowReady && this.webrtcWindow?.packetsLostDelta === null)
        ) {
          loss = metric("unavailable");
        } else {
          loss = metric("measuring");
        }
        if (concealmentPercent !== null) {
          concealment = metric("value", concealmentPercent);
        } else if (
          this.webrtcStats.concealedSamples === null ||
          this.webrtcStats.totalSamplesReceived === null ||
          (windowReady && this.webrtcWindow?.totalSamplesReceivedDelta === null)
        ) {
          concealment = metric("unavailable");
        } else {
          concealment = metric("measuring");
        }
        jitter =
          this.webrtcStats.jitterMs !== null
            ? metric("value", this.webrtcStats.jitterMs)
            : metric("unavailable");
        buffer =
          this.webrtcStats.jitterBufferMs !== null
            ? metric("value", this.webrtcStats.jitterBufferMs)
            : metric("unavailable");
      }
    } else {
      statsStatus = "idle";
    }

    const fallbackActive = preference === "auto" && this.webrtcFallback;
    const fallbackReason = fallbackActive ? this.webrtcFallbackReason : "";
    const trouble = this.transportTroubleKind;
    let summary: string;
    if (trouble) {
      if (trouble === "degraded") {
        summary =
          info.state === "live"
            ? `WebRTC is selected and still active, but it is unstable (${transportReasonText(this.transportTroubleReason)}). Switch to HTTP if playback keeps glitching.`
            : `WebRTC is selected but having trouble (${transportReasonText(this.transportTroubleReason)}). Switch to HTTP to continue.`;
      } else if (trouble === "failed") {
        summary = "WebRTC is selected but failed to connect. Press play to retry or switch to HTTP.";
      } else {
        summary = "WebRTC is selected but unavailable right now. Switch to HTTP to continue.";
      }
    } else if (fallbackActive) {
      if (info.transport === "webrtc" && info.state === "connecting") {
        summary = `Auto is retrying WebRTC after ${transportReasonText(fallbackReason)}. HTTP remains the fallback if it fails.`;
      } else if (info.transport === "http" && info.state === "live") {
        summary = `Auto fell back to HTTP after ${transportReasonText(fallbackReason)}. WebRTC will retry after its cooldown.`;
      } else {
        summary = `Auto is switching to HTTP after ${transportReasonText(fallbackReason)}. WebRTC will retry after its cooldown.`;
      }
    } else if (info.transport === "webrtc" && info.state === "live") {
      summary =
        preference === "http"
          ? "HTTP only is selected; the current WebRTC audio is being replaced."
          : preference === "webrtc"
            ? "WebRTC is selected and active."
            : "Auto is using WebRTC.";
    } else if (info.transport === "http" && info.state === "live") {
      summary =
        preference === "http"
          ? "HTTP only is selected and active. WebRTC is not used."
          : preference === "webrtc"
            ? "HTTP is active while WebRTC is selected."
            : "HTTP is active.";
    } else if (info.transport === "webrtc" && info.state === "connecting") {
      summary = `Connecting with WebRTC. ${preferenceLabel} is selected.`;
    } else if (info.transport === "http" && info.state === "connecting") {
      summary = "Connecting audio with HTTP.";
    } else if (preference === "auto") {
      summary = "No audio is active. Auto uses WebRTC first when playback starts.";
    } else if (preference === "http") {
      summary = "No audio is active. HTTP only is selected.";
    } else {
      summary = "No audio is active. WebRTC is selected.";
    }

    return {
      preference,
      preferenceLabel,
      transport: info.transport,
      transportState: info.state,
      transportLabel: info.label,
      fallbackActive,
      fallbackReason,
      troubleKind: trouble,
      summary,
      statsStatus,
      statsAgeMs,
      loss,
      jitter,
      buffer,
      concealment,
      canSwitchToHttp: preference !== "http" && (trouble !== "" || fallbackActive),
    };
  }

  // Rebase the audible clock. `start` uses the position captured when the
  // stream opened; `track` uses the steady-state pipeline (server + browser
  // buffer/jitter) after a delayed track change; `resume` uses the live anchor.
  private resetAudioAnchor(mode: "start" | "track" | "resume" = "resume"): void {
    if (!this.audio || !this.audioLive) return;
    const duration = this.state ? durationOf(this.state) : 0;
    const now = performance.now();
    const anchoredNow =
      this.state && this.state.playing
        ? (Number(this.anchorPositionMs) || 0) + Math.max(0, now - this.anchorAt)
        : Number(this.anchorPositionMs) || 0;
    const pipeline =
      mode === "start"
        ? this.serverLatencyMs()
        : mode === "track"
          ? this.steadyPipelineMs()
          : this.serverLatencyMs();
    const webrtc = this.activeTransport === "webrtc";
    // A live RTC receiver starts at the current server position, not at the
    // offer request time; use the advancing server anchor instead of the
    // stream-open position.
    const base = mode === "start" && !webrtc ? this.streamStartPositionMs : anchoredNow;
    let trackPos = base - pipeline;
    if (trackPos < 0) trackPos = 0;
    if (duration > 0 && trackPos > duration) trackPos = duration;
    this.audioAnchor = webrtc
      ? { audioTime: 0, trackPos, monotonicMs: now }
      : {
          audioTime: Number(this.audio.currentTime) || 0,
          trackPos,
        };
    this.streamAnchorPending = false;
    this.audioTrackKey = this.displayedTrackKey || this.audioTrackKey;
  }

  private onAudioPlaying = (): void => {
    if (!this.audioWanted || !this.audio) return;
    const now = performance.now();
    this.audioLive = true;
    this.audioInterrupted = false;
    this.needsExplicitPlay = false;
    this.rtcGesturePending = false;
    this.httpGesture = null;
    this.recoveryAttempts = 0;
    this.recoveryWindowStart = 0;
    this.frozenPositionMs = null;
    this.lastAudioProgressAt = now;
    if (this.activeTransport === "webrtc") {
      this.webrtcProgressAt = now;
      this.webrtcLastPackets = -1;
      this.webrtcLastBytes = -1;
      this.autoRetryStartedAt = now;
      const recoveredFromFallback =
        this.transportPreference === "auto" && this.webrtcFallback;
      const hadExplicitTrouble =
        this.transportPreference === "webrtc" &&
        (Boolean(this.transportTroubleKind) || Boolean(this.transportNotice));
      this.autoRetryInFlight = false;
      if (recoveredFromFallback) {
        this.webrtcFallback = false;
        this.webrtcFallbackReason = "";
        this.networkChangeAt = 0;
        // Claim recovery only after actual WebRTC audio is playing, never on a
        // successful offer or an in-flight retry.
        this.showBanner("WebRTC reconnected \u2014 switched back from HTTP.", "info");
      }
      if (hadExplicitTrouble) {
        this.clearTransportTrouble(false);
        this.showBanner("WebRTC reconnected.", "info");
      }
    } else {
      this.autoRetryInFlight = false;
    }
    this.lastProgressCurrentTime = Number(this.audio.currentTime) || 0;
    this.lastBufferedEnd = this.bufferedEnd();
    // Only the first `playing` of a fresh stream uses the stream-start anchor.
    // A later `playing` after a buffer refill is the same media timeline: keep
    // the existing anchor so a seek or track change is not undone.
    if (this.streamAnchorPending) {
      this.resetAudioAnchor("start");
    } else if (!this.audioAnchor) {
      this.resetAudioAnchor("resume");
    }
    this.setAudioState("Audio live", "live");
    this.raLog("playing");
  };

  private onAudioProgress = (): void => {
    if (!this.audio || !this.audioWanted) return;
    if (!this.audio.getAttribute("src")) return;
    const now = performance.now();
    const currentTime = Number(this.audio.currentTime) || 0;
    const buffered = this.bufferedEnd();
    if (currentTime > this.lastProgressCurrentTime + 0.01 || buffered > this.lastBufferedEnd + 0.01) {
      this.lastAudioProgressAt = now;
    }
    if (currentTime > this.lastProgressCurrentTime) this.lastProgressCurrentTime = currentTime;
    if (buffered > this.lastBufferedEnd) this.lastBufferedEnd = buffered;
  };

  private hasAudioSource(): boolean {
    if (!this.audio) return false;
    if (this.audio.getAttribute("src")) return true;
    return Boolean((this.audio as HTMLAudioElement & { srcObject?: MediaStream | null }).srcObject);
  }

  private onAudioPause = (): void => {
    if (this.suppressAudioEvents || !this.audio || !this.hasAudioSource()) return;
    if (!this.audioWanted || this.pendingPause || this.superseded || this.httpGesture) return;
    if (this.pauseProbeTimer) clearTimeout(this.pauseProbeTimer);
    this.pauseProbeTimer = setTimeout(() => {
      this.pauseProbeTimer = null;
      if (!this.audioWanted || this.pendingPause || this.superseded || !this.audioLive) return;
      if (this.audio && this.audio.paused && !this.audio.ended) {
        this.handleAudioInterruption("paused");
      }
    }, 1200);
  };

  private audioWatchdog(): void {
    if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving || !this.audio) return;
    if (this.httpGesture) return;
    if (!this.hasAudioSource() || !this.lastAudioProgressAt) return;
    // Timers are suspended while the page is hidden (screen lock, background
    // tab). That is not a stream stall: never discard a healthy stream on
    // resume; reset the progress baseline instead.
    if (document.hidden) return;
    if (performance.now() < this.watchdogResumeUntil) return;
    if (this.audio.error) {
      this.handleAudioInterruption("media error");
      return;
    }
    if (this.audioLive && this.audio.ended) {
      this.handleAudioInterruption("ended");
      return;
    }
    // RTC liveness is driven by connection/track events plus advancing inbound
    // counters. MediaStream elements do not expose an HTTP-style buffer; a
    // connected peer with no/frozen inbound counters is bounded-fallback to HTTP.
    if (this.activeTransport === "webrtc") {
      if (
        this.webrtcSession &&
        // ontrack can precede the first RTP packet, leaving play() pending.
        !this.rtcGesturePending &&
        this.webrtcProgressAt !== 0 &&
        performance.now() - this.webrtcProgressAt > WEBRTC_SILENCE_TIMEOUT_MS
      ) {
        this.handleWebRtcFailure(this.webrtcToken, "media-stalled");
      }
      return;
    }
    if (performance.now() - this.lastAudioProgressAt > 3000) {
      this.handleAudioInterruption("no audio progress");
    }
  }

  private cancelRecovery(): void {
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.interruptionTimer) {
      clearTimeout(this.interruptionTimer);
      this.interruptionTimer = null;
    }
    if (this.pauseProbeTimer) {
      clearTimeout(this.pauseProbeTimer);
      this.pauseProbeTimer = null;
    }
    this.recoveryAttempts = 0;
  }

  private recoveryGapMs(): number {
    if (!this.recoveryWindowStart) return 0;
    return Math.max(0, performance.now() - this.recoveryWindowStart);
  }

  private beginRecoveryEpisode(): void {
    if (!this.recoveryWindowStart) {
      this.recoveryWindowStart = this.lastAudioProgressAt || performance.now();
    }
  }

  private handleAudioInterruption(reason: string): void {
    if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) return;
    if (this.audioInterrupted && this.recoveryTimer) return;
    if ((this.activeTransport === "webrtc" || this.webrtcSession) && this.webrtcToken > 0) {
      // Media-element errors/ended events on an RTC stream follow the same
      // policy as peer failures: Auto falls back with cooldown, explicit
      // WebRTC stays selected and offers Switch to HTTP.
      this.handleWebRtcFailure(
        this.webrtcToken,
        reason === "ended" ? "track-ended" : "connection-failed",
      );
      return;
    }
    if (!this.audioLive && !(this.audio && this.audio.getAttribute("src"))) return;
    this.beginRecoveryEpisode();
    if (this.audioLive) this.frozenPositionMs = this.currentDisplayedPosition();
    else if (this.frozenPositionMs === null) this.frozenPositionMs = Number(this.anchorPositionMs) || 0;
    this.audioInterrupted = true;
    this.audioLive = false;
    if (this.pauseProbeTimer) {
      clearTimeout(this.pauseProbeTimer);
      this.pauseProbeTimer = null;
    }
    this.discardAudio();
    this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
    this.raLog("interruption", reason || "unknown");
    this.scheduleRecovery();
  }

  private scheduleRecovery(): void {
    if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) return;
    if (this.recoveryWindowStart && this.recoveryWindowKnown && this.recoveryGapMs() > this.recoveryWindowMs) {
      this.stopForExpired("window exhausted");
      return;
    }
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    // The first retry is quick; later attempts back off but never exceed 5 s.
    const backoff = [1500, 2000, 3000, 4000, 5000][Math.min(this.recoveryAttempts, 4)];
    const urgent =
      this.recoveryWindowStart &&
      this.recoveryWindowKnown &&
      this.recoveryWindowMs - this.recoveryGapMs() < 4000;
    const minSpacing = urgent ? 1000 : 2000;
    const sinceLast = this.lastRecoveryAttemptAt ? Date.now() - this.lastRecoveryAttemptAt : 0;
    const spacing = this.lastRecoveryAttemptAt ? Math.max(0, minSpacing - sinceLast) : 0;
    let delay: number;
    if (this.recoveryWindowStart && this.recoveryWindowKnown) {
      const remainingMs = this.recoveryWindowMs - this.recoveryGapMs();
      if (remainingMs <= 0) {
        this.stopForExpired("window exhausted");
        return;
      }
      // Never sleep past the end of the recovery window: leave 500 ms for the
      // claim itself and retry every 1-1.5 s in the final seconds.
      const capped = Math.min(backoff, Math.max(1000, remainingMs - 500));
      delay = Math.max(capped, spacing);
    } else {
      delay = Math.max(backoff, spacing);
    }
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      void this.attemptRecovery();
    }, delay);
  }

  private async attemptRecovery(): Promise<void> {
    if (!this.audioWanted || this.pendingPause || this.superseded || this.leaving) return;
    if (!this.phase3) {
      // Legacy server has no recovery window; keep the old bounded retries.
      this.recoveryAttempts += 1;
      if (this.recoveryAttempts <= 3) {
        this.startAudio({ recovery: true });
      } else {
        this.audioWanted = false;
        this.needsExplicitPlay = true;
        this.recoveryWindowStart = 0;
        this.setAudioState("Connection lost. Press play to resume.", "error");
      }
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
      this.scheduleRecovery();
      return;
    }
    if (this.lastRecoveryAttemptAt) {
      const nearBoundary =
        this.recoveryWindowStart &&
        this.recoveryWindowKnown &&
        this.recoveryWindowMs - this.recoveryGapMs() < 4000;
      const minSpacing = nearBoundary ? 1000 : 2000;
      if (Date.now() - this.lastRecoveryAttemptAt < minSpacing) {
        this.scheduleRecovery();
        return;
      }
    }
    const gapMs = this.recoveryGapMs();
    if (this.recoveryWindowStart && this.recoveryWindowKnown && gapMs > this.recoveryWindowMs) {
      this.stopForExpired("window exhausted");
      return;
    }
    this.lastRecoveryAttemptAt = Date.now();
    this.recoveryAttempts += 1;
    try {
      const data = await this.claimListener({ takeover: false, gapMs });
      if (!this.audioWanted || this.pendingPause || this.superseded) return;
      const nextState = (data && data.state) || "active";
      this.listenerState = nextState;
      const claimWindow = Number(data && data.recovery && data.recovery.windowMs);
      const listenerWindow = Number(data && data.listener && data.listener.windowMs);
      if (Number.isFinite(claimWindow) && claimWindow > 0) {
        this.recoveryWindowMs = Math.min(600000, Math.round(claimWindow));
        this.recoveryWindowKnown = true;
      } else if (Number.isFinite(listenerWindow) && listenerWindow > 0) {
        this.recoveryWindowMs = Math.min(600000, Math.round(listenerWindow));
        this.recoveryWindowKnown = true;
      }
      if (nextState === "expired" || data.requiresExplicitPlay) {
        this.stopForExpired("requires explicit play");
        return;
      }
      if (this.recoveryWindowKnown && this.recoveryGapMs() > this.recoveryWindowMs) {
        this.stopForExpired("window exhausted");
        return;
      }
      // Auto-resume happens on the server when the fresh stream attaches. If
      // the episode is not resumable and Spotify is paused, require an explicit
      // Play instead of opening a silent stream.
      if (data.resumable !== true && data.playing === false) {
        this.stopForExpired("requires explicit play");
        return;
      }
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
      this.raLog("resume", nextState);
      this.startAudio({ recovery: true });
    } catch (error) {
      this.noteError(error);
      const err = error as ApiError;
      if (err && err.unsupported) {
        // A server without the listener API: fall back to the legacy stream.
        this.phase3 = false;
        this.sseDisabled = true;
        this.clearLease();
        this.stopEvents();
        this.schedulePoll();
        if (this.recoveryAttempts <= 3 && this.audioWanted) {
          this.startAudio({ recovery: true });
        } else {
          this.audioWanted = false;
          this.needsExplicitPlay = true;
          this.recoveryWindowStart = 0;
          this.setAudioState("Connection lost. Press play to resume.", "error");
        }
        return;
      }
      if (err && err.status === 401) return;
      if (err && err.status === 409 && /superseded/i.test(err.message || "")) return;
      if (err && err.status === 409 && /busy/i.test(err.message || "")) {
        if (err.listener && err.listener.listenerId) this.lastListenerOwnerId = String(err.listener.listenerId);
        const busyWhere = this.listenerScope(this.lastListenerOwnerId) === "tab" ? "another tab" : "another device";
        this.setAudioState(`Listener is in use on ${busyWhere}. Press play to resume.`, "error");
        this.showListenerBusy(undefined, err.listener);
        this.audioWanted = false;
        this.needsExplicitPlay = true;
        this.recoveryWindowStart = 0;
        return;
      }
      // Network/HTTP failure (including 503/504): the episode stays open and
      // the next attempt is scheduled inside the known recovery window.
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
      this.scheduleRecovery();
    }
  }

  private stopForExpired(reason?: string): void {
    this.cancelRecovery();
    this.recoveryWindowStart = 0;
    this.audioWanted = false;
    this.audioInterrupted = true;
    this.needsExplicitPlay = true;
    this.discardAudio();
    this.clearTransportTrouble(false);
    this.setAudioState("Connection lost. Press play to resume.", "error");
    this.raLog(reason === "window exhausted" ? "recovery window exhausted" : "listener expired");
  }

  private setupMediaSession(): void {
    const session = navigator.mediaSession;
    if (!session) return;
    const handlers: Record<string, ((details?: MediaSessionActionDetails) => void) | undefined> = {
      play: () => {
        if (this.state && !this.state.playing) void this.togglePlay();
      },
      pause: () => {
        if (this.state && this.state.playing) void this.togglePlay();
      },
      nexttrack: () => void this.nextTrack(),
      previoustrack: () => void this.previousTrack(),
      seekto: (details) => {
        if (details && Number.isFinite(details.seekTime)) void this.seekTo(Number(details.seekTime) * 1000);
      },
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        session.setActionHandler(action as MediaSessionAction, handler as MediaSessionActionHandler | null);
      } catch {
        // Unsupported actions are fine.
      }
    }
  }

  private updateMediaSession(data: StatePayload): void {
    const session = navigator.mediaSession;
    if (!session) return;
    const playback = data.playback || resolvePlayback(data, data.lifecycle);
    const hasTrack = playback === "idle" || playback === "playing";
    try {
      session.playbackState = playback === "playing" ? "playing" : hasTrack ? "paused" : "none";
    } catch {
      // Ignore.
    }
    if (typeof window.MediaMetadata !== "function") return;
    if (!hasTrack) {
      try {
        session.metadata = null;
      } catch {
        // Metadata is optional.
      }
      return;
    }
    const track = this.displayedTrack || (data && data.track) || {};
    const artwork = track.artworkUrl ? [{ src: track.artworkUrl }] : [];
    try {
      session.metadata = new window.MediaMetadata({
        title: track.title || "Now Playing",
        artist: track.artist || "",
        album: track.album || "",
        artwork,
      });
    } catch {
      // Metadata is optional.
    }
  }

  // ---- progress and polling ----------------------------------------------

  private serverLatencyMs(): number {
    return Math.min(5000, Math.max(0, Number(this.latencyHintMs) || 0));
  }

  // Pipeline delay observed while a stream is live: server capture/encode plus
  // the browser's own buffered-ahead (HTTP) or measured jitter buffer (RTC).
  // Used to delay track-title changes and rebase the audible anchor.
  private steadyPipelineMs(): number {
    const extra =
      this.activeTransport === "webrtc"
        ? Math.max(0, (this.webrtcStats && this.webrtcStats.jitterBufferMs) || 0)
        : this.audioLive && this.audio
          ? Math.max(0, (this.bufferedEnd() - (Number(this.audio.currentTime) || 0)) * 1000)
          : 0;
    return Math.min(5000, this.serverLatencyMs() + extra);
  }

  currentDisplayedPosition(): number {
    const duration = this.state ? durationOf(this.state) : 0;
    let position: number;
    if (this.pendingPause) {
      position = Number(this.anchorPositionMs) || 0;
    } else if (this.audioInterrupted && this.frozenPositionMs !== null) {
      position = this.frozenPositionMs;
    } else if (this.audioLive && this.audioAnchor && this.audio && this.state && this.state.playing) {
      const elapsedMs =
        this.audioAnchor.monotonicMs !== undefined
          ? Math.max(0, performance.now() - this.audioAnchor.monotonicMs)
          : Math.max(
              0,
              ((Number(this.audio.currentTime) || 0) - this.audioAnchor.audioTime) * 1000,
            );
      position = this.audioAnchor.trackPos + elapsedMs;
    } else if (this.audioWanted && !this.audioLive) {
      const elapsed = this.state && this.state.playing ? Math.max(0, performance.now() - this.anchorAt) : 0;
      position = (Number(this.anchorPositionMs) || 0) - this.serverLatencyMs() + elapsed;
    } else if (this.state && this.state.playing) {
      position = this.anchorPositionMs + Math.max(0, performance.now() - this.anchorAt);
    } else {
      position = Number(this.anchorPositionMs) || 0;
    }
    if (position < 0) position = 0;
    if (duration > 0) position = Math.min(duration, position);
    return position;
  }

  tickProgress(): void {
    this.checkSleepTimer();
    if (!this.state) return;
    const duration = durationOf(this.state);
    let position: number;
    if (this.seekPreviewMs !== null) {
      position = this.seekPreviewMs;
    } else {
      position = this.currentDisplayedPosition();
    }
    this.progressDurationMs = duration;
    this.progressPositionMs = duration > 0 ? position : 0;
    this.elapsedMs = duration > 0 ? position : 0;
    this.durationMs = duration;
    this.notify();
  }

  private hideBannerIfHealthy(data: StatePayload): void {
    if (data && data.connection === "connected" && !data.warning && data.reconciled !== false) {
      // Keep a command-warning visible long enough to read; only clear the
      // generic connection-problem banner.
      this.hideBannerIfText("Connection problem. Retrying\u2026");
    }
  }

  async pollState(): Promise<void> {
    if (this.leaving || this.pollBusy) return;
    this.pollBusy = true;
    try {
      const data = await this.api<StatePayload>("/api/state");
      this.applyState(data);
      if (this.pendingPause) void this.retryPendingPause();
      this.hideBannerIfHealthy(data);
    } catch (error) {
      const err = error as ApiError;
      if (err && err.name === "AbortError") {
        this.setConnection("stale", "Reconnecting\u2026");
        this.notify();
      } else if (err && err.status === 401) {
        return;
      } else {
        this.noteError(error);
        this.setConnection("stale", "Reconnecting\u2026");
        this.showBanner("Connection problem. Retrying\u2026", "error");
        this.notify();
      }
    } finally {
      this.pollBusy = false;
      this.schedulePoll();
    }
  }

  private schedulePoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.leaving) return;
    if (this.phase3 && !this.forcePolling) {
      if (this.sseDisabled) {
        // No EventSource support: reconcile slowly, never with the 1 s loop.
        this.pollTimer = setTimeout(() => void this.pollState(), document.hidden ? 60000 : 30000);
        return;
      }
      if (this.sseState === "open") return;
      if (this.sseState === "error") {
        const failedFor = this.sseFailedSince ? Date.now() - this.sseFailedSince : 0;
        if (failedFor > 10000) {
          this.pollTimer = setTimeout(() => void this.pollState(), document.hidden ? 60000 : 30000);
          return;
        }
        // Re-evaluate once the 10 s threshold passes; EventSource retries in
        // the meantime, so no HTTP polling is needed yet.
        this.pollTimer = setTimeout(() => this.schedulePoll(), Math.max(1000, 10000 - failedFor));
        return;
      }
      this.pollTimer = setTimeout(() => this.schedulePoll(), 3000);
      return;
    }
    const delay = document.hidden ? 5000 : 1000;
    this.pollTimer = setTimeout(() => void this.pollState(), delay);
  }

  private pollSoon(): void {
    if (this.phase3 && !this.sseDisabled && this.sseState === "open") return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.pollState(), 250);
  }

  // ---- navigation ---------------------------------------------------------

  private requestViewData(name: ViewName): void {
    if (!name) return;
    if (!this.state) {
      this.pendingViewLoad = name;
      return;
    }
    if (name === "home") void this.loadHome(false);
    else if (name === "library") {
      if (this.libraryTab === "history") void this.loadHistory(false);
      else void this.loadLibrary(false);
    }
    else if (name === "queue") void this.loadQueue(false);
  }

  private scrollAfterRender(top: number): void {
    const apply = () => {
      try {
        window.scrollTo({ top });
      } catch {
        // Scrolling is best effort in non-browser test environments.
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
    else setTimeout(apply, 0);
  }

  showView(name: ViewName): void {
    if (name === "player") {
      this.openPlayer();
      return;
    }
    if (!VIEW_TITLES[name]) return;
    if (this.lyricsOpen) this.lyricsOpen = false;
    const fromView = this.activeView;
    if (name === "queue" && fromView !== "queue") this.queueOrigin = fromView;
    this.activeView = name;
    if (name !== "queue") this.previousView = name;
    this.viewTitle = VIEW_TITLES[name];
    document.title = `${VIEW_TITLES[name]} \u00b7 Remote Audio`;
    if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
    if (name === "home") this.requestViewData("home");
    if (name === "library") this.requestViewData("library");
    if (name === "queue") this.requestViewData("queue");
    if (name === "search") this.searchFocusNonce += 1;
    if (name === "settings") {
      if (fromView !== "settings" && fromView !== "player") {
        this.settingsReturnView = fromView;
      }
    }
    this.notify();
    if (name === "queue") return;
    this.scrollAfterRender(
      fromView === "player" && name === this.playerOrigin ? this.playerReturnScroll : 0,
    );
  }

  openPlayer(): void {
    if (this.activeView !== "player") {
      this.playerReturnScroll = window.scrollY;
      this.playerOrigin = this.activeView;
    }
    if (this.activeView !== "player") this.previousView = this.activeView;
    this.activeView = "player";
    this.viewTitle = "Now Playing";
    document.title = "Now Playing \u00b7 Remote Audio";
    if (location.hash !== "#player") history.pushState(null, "", "#player");
    this.notify();
    this.scrollAfterRender(0);
  }

  closePlayer(): void {
    this.showView(this.previousView === "player" ? "home" : this.previousView);
  }

  backFromSettings(): void {
    const target =
      this.settingsReturnView && this.settingsReturnView !== "settings" && this.settingsReturnView !== "player"
        ? this.settingsReturnView
        : "home";
    this.showView(target);
  }

  showLibraryTabView(tab: LibraryTab): void {
    this.libraryTab = tab;
    this.libraryFilter = "";
    this.showView("library");
    this.renderLibrary();
  }

  openDesktop(): void {
    this.noteUserActivity();
    if (!this.canUseDesktop) {
      this.showBanner("The temporary desktop requires the primary control session.", "info");
      return;
    }
    if (this.desktopLifecycleBlocked()) return;
    // Navigating the active player away releases its listener lease.
    if (this.audio && !this.audio.paused) {
      window.open("/desktop#viewer", "_blank", "noopener");
    } else {
      location.assign("/desktop");
    }
  }

  desktopLifecycleBlocked(): boolean {
    const lifecycleState = this.state && this.state.lifecycle ? this.state.lifecycle.state : "";
    return (
      lifecycleState === "stopped" ||
      lifecycleState === "starting" ||
      lifecycleState === "stopping" ||
      lifecycleState === "failed"
    );
  }

  // ---- session identity, devices and pairing -----------------------------

  private scheduleSessionRenewal(seconds: unknown): void {
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) return;
    this.sessionRenewAfterAt = Date.now() + Math.max(0, seconds) * 1000;
  }

  /**
   * Called only from real user input/actions in the web UI. Passive polling,
   * SSE, stream playback and background recovery never invoke this path.
   */
  noteUserActivity(): void {
    if (this.disposed || this.leaving) return;
    if (this.sessionRenewAfterAt === null || Date.now() < this.sessionRenewAfterAt) return;
    if (this.sessionRenewalPromise) return;
    const token = ++this.sessionRenewalToken;
    this.sessionRenewalPromise = (async () => {
      try {
        const data = await this.api<{
          renewed?: boolean;
          expiresAt?: string;
          renewAfterSeconds?: number;
        }>("/api/session/refresh", { method: "POST", body: "{}", timeoutMs: 5000 });
        this.scheduleSessionRenewal(data?.renewAfterSeconds);
        if (data?.renewed && typeof data.expiresAt === "string" && this.sessionInfo) {
          this.sessionInfo = { ...this.sessionInfo, expiresAt: data.expiresAt };
        }
      } catch (error) {
        const err = error as ApiError;
        if (err && (err.status === 404 || err.status === 405)) {
          // Older servers without sliding renewal keep their fixed session.
          this.sessionRenewAfterAt = null;
        }
      } finally {
        if (this.sessionRenewalToken === token) this.sessionRenewalPromise = null;
      }
    })();
  }

  private onUserActivity = (): void => {
    this.noteUserActivity();
  };

  async loadSessionInfo(): Promise<void> {
    if (this.sessionInfoPromise) return this.sessionInfoPromise;
    const run = (async () => {
      try {
        const data = await this.api<SessionInfo>("/api/session", { timeoutMs: 5000 });
        if (data && typeof data.role === "string" && data.role) {
          this.scheduleSessionRenewal(data.renewAfterSeconds);
          this.sessionInfo = {
            ...data,
            id: typeof data.id === "string" ? data.id : "",
            label:
              typeof data.label === "string" && data.label
                ? data.label
                : data.role === "paired"
                  ? "Paired device"
                  : "Browser session",
            capabilities:
              data.capabilities && typeof data.capabilities === "object" ? data.capabilities : undefined,
          };
        }
      } catch (error) {
        const err = error as ApiError;
        if (err && (err.status === 401 || err.name === "AbortError")) return;
        // Older servers or transient failures leave onboarding unloaded rather
        // than guessing at capabilities the server did not report.
      } finally {
        this.sessionLoaded = true;
        this.notify();
      }
    })();
    this.sessionInfoPromise = run;
    try {
      await run;
    } finally {
      if (this.sessionInfoPromise === run) this.sessionInfoPromise = null;
    }
  }

  async loadSessions(force = false): Promise<void> {
    if (!this.isPrimarySession) {
      this.sessions = [];
      return;
    }
    if (this.sessionsBusy) return;
    if (!force && this.sessions.length > 0) return;
    this.sessionsBusy = true;
    this.sessionsError = "";
    this.notify();
    try {
      const data = await this.api<SessionsPayload>("/api/sessions", { timeoutMs: 6000 });
      const list = Array.isArray(data?.sessions)
        ? data.sessions.filter(
            (session): session is SessionInfo =>
              Boolean(session) && typeof session.id === "string" && typeof session.role === "string",
          )
        : [];
      this.sessions = list;
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return;
      this.sessionsError = (err && err.message) || "Could not load sessions.";
    } finally {
      this.sessionsBusy = false;
      this.notify();
    }
  }

  async revokeSession(id: string): Promise<boolean> {
    if (!this.isPrimarySession || !id) return false;
    this.sessionsError = "";
    try {
      const result = await this.api<{ revoked?: boolean; current?: boolean }>("/api/sessions/revoke", {
        method: "POST",
        body: JSON.stringify({ id }),
        timeoutMs: 6000,
      });
      if (result?.current || id === this.sessionInfo?.id) {
        this.sessionInfo = null;
        this.sessions = [];
        location.replace("/login");
        return true;
      }
      await this.loadSessions(true);
      this.showBanner("Session revoked.", "info");
      return true;
    } catch (error) {
      const err = error as ApiError;
      if (err && err.status === 401) return false;
      this.sessionsError = (err && err.message) || "Could not revoke session.";
      this.notify();
      return false;
    }
  }

  dismissOnboarding(): void {
    if (this.onboardingDismissed) return;
    this.onboardingDismissed = true;
    writeOnboardingDismissed(true);
    if (this.pairing.open) this.closePairing();
    this.notify();
  }

  showOnboarding(): void {
    if (!this.onboardingDismissed) return;
    this.onboardingDismissed = false;
    writeOnboardingDismissed(false);
    this.notify();
  }

  private stopPairingTimers(): void {
    if (this.pairingPollTimer) {
      clearTimeout(this.pairingPollTimer);
      this.pairingPollTimer = null;
    }
    if (this.pairingExpiryTimer) {
      clearTimeout(this.pairingExpiryTimer);
      this.pairingExpiryTimer = null;
    }
    this.pairingPollBusy = false;
  }

  openPairing(): void {
    if (!this.canManagePairing || this.leaving) return;
    if (this.pairing.open && this.pairing.status === "pending") return;
    void this.createPairingGrant();
  }

  retryPairingGrant(): void {
    if (!this.pairing.open) return;
    void this.createPairingGrant();
  }

  async createPairingGrant(): Promise<void> {
    if (!this.canManagePairing || this.leaving) return;
    const seq = ++this.pairingSequence;
    this.stopPairingTimers();
    this.pairing = { open: true, status: "creating", grant: null, error: "", pairedSession: null };
    this.notify();
    try {
      const data = await this.api<PairingGrant>("/api/pair/grants", {
        method: "POST",
        body: "{}",
        timeoutMs: 8000,
      });
      if (seq !== this.pairingSequence || !this.pairing.open) {
        if (data && typeof data.id === "string" && data.id && this.isPrimarySession) {
          void this.api("/api/pair/grants/revoke", {
            method: "POST",
            body: JSON.stringify({ id: data.id }),
            timeoutMs: 3000,
          }).catch(() => {});
        }
        return;
      }
      if (
        !data ||
        typeof data.id !== "string" ||
        !data.id ||
        typeof data.grant !== "string" ||
        !data.grant ||
        typeof data.origin !== "string" ||
        !data.origin ||
        typeof data.payload !== "string" ||
        !data.payload ||
        typeof data.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(data.expiresAt))
      ) {
        throw new Error("The server returned an invalid pairing code.");
      }
      this.pairing = { open: true, status: "pending", grant: data, error: "", pairedSession: null };
      this.schedulePairingTimers(seq);
      this.notify();
    } catch (error) {
      if (seq !== this.pairingSequence) return;
      const err = error as ApiError;
      if (err && err.status === 401) return;
      const message = (err && err.message) || "Could not create a pairing code.";
      this.pairing = {
        open: true,
        status: "error",
        grant: null,
        error: message.slice(0, 180),
        pairedSession: null,
      };
      this.notify();
    }
  }

  private schedulePairingTimers(seq: number): void {
    const grant = this.pairing.grant;
    if (!grant) return;
    const expiresMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const delay = Math.max(0, expiresMs - Date.now());
    this.pairingExpiryTimer = setTimeout(() => {
      this.pairingExpiryTimer = null;
      if (seq !== this.pairingSequence) return;
      if (this.pairing.status === "pending") {
        this.stopPairingTimers();
        this.pairing = { ...this.pairing, status: "expired" };
        this.notify();
      }
    }, delay);
    this.schedulePairingPoll(seq, Math.min(PAIRING_POLL_MS, Math.max(250, delay)));
  }

  private schedulePairingPoll(seq: number, delay = PAIRING_POLL_MS): void {
    if (this.pairingPollTimer) {
      clearTimeout(this.pairingPollTimer);
      this.pairingPollTimer = null;
    }
    this.pairingPollTimer = setTimeout(() => {
      this.pairingPollTimer = null;
      if (seq !== this.pairingSequence || this.pairing.status !== "pending") return;
      void this.pollPairingGrant();
    }, delay);
  }

  async pollPairingGrant(): Promise<void> {
    const grant = this.pairing.grant;
    if (!grant || this.pairing.status !== "pending" || this.pairingPollBusy) return;
    const expiresMs = Date.parse(grant.expiresAt);
    if (Number.isFinite(expiresMs) && Date.now() >= expiresMs) {
      this.stopPairingTimers();
      this.pairing = { ...this.pairing, status: "expired" };
      this.notify();
      return;
    }
    const seq = this.pairingSequence;
    this.pairingPollBusy = true;
    try {
      const data = await this.api<PairingGrantStatusResponse>(
        `/api/pair/grants/${encodeURIComponent(grant.id)}`,
        { timeoutMs: PAIRING_POLL_TIMEOUT_MS },
      );
      if (
        seq !== this.pairingSequence ||
        !this.pairing.open ||
        !this.pairing.grant ||
        this.pairing.grant.id !== grant.id
      ) {
        return;
      }
      if (data?.state === "exchanged") {
        this.stopPairingTimers();
        this.pairing = {
          ...this.pairing,
          status: "exchanged",
          error: "",
          pairedSession: data.pairedSession || {},
        };
        this.notify();
        void this.loadSessions(true);
      } else if (data?.state === "expired") {
        this.stopPairingTimers();
        this.pairing = { ...this.pairing, status: "expired" };
        this.notify();
      } else {
        this.schedulePairingPoll(seq);
      }
    } catch (error) {
      if (seq !== this.pairingSequence) return;
      const err = error as ApiError;
      if (err && err.status === 401) return;
      if (err && (err.status === 404 || err.status === 410)) {
        this.stopPairingTimers();
        this.pairing = { ...this.pairing, status: "expired" };
        this.notify();
      } else if (this.pairing.status === "pending") {
        this.schedulePairingPoll(seq);
      }
    } finally {
      if (seq === this.pairingSequence) this.pairingPollBusy = false;
    }
  }

  closePairing(): void {
    const pendingGrant =
      this.pairing.open && this.pairing.status === "pending" ? this.pairing.grant : null;
    this.pairingSequence += 1;
    this.stopPairingTimers();
    this.pairing = { ...EMPTY_PAIRING };
    this.notify();
    if (pendingGrant && pendingGrant.id && this.isPrimarySession && !this.leaving) {
      void this.api("/api/pair/grants/revoke", {
        method: "POST",
        body: JSON.stringify({ id: pendingGrant.id }),
        timeoutMs: 3000,
      }).catch(() => {});
    }
  }

  private async revokePendingPairing(): Promise<void> {
    const pendingGrant =
      this.pairing.open && this.pairing.status === "pending" ? this.pairing.grant : null;
    this.pairingSequence += 1;
    this.stopPairingTimers();
    this.pairing = { ...EMPTY_PAIRING };
    if (pendingGrant && pendingGrant.id && this.isPrimarySession) {
      try {
        await this.api("/api/pair/grants/revoke", {
          method: "POST",
          body: JSON.stringify({ id: pendingGrant.id }),
          timeoutMs: 3000,
        });
      } catch {
        // Best effort; the grant expires shortly even if revocation is missed.
      }
    }
  }

  // ---- auth ---------------------------------------------------------------

  private stopForExit(): void {
    this.leaving = true;
    this.sessionRenewalToken += 1;
    this.sessionRenewalPromise = null;
    this.sessionRenewAfterAt = null;
    this.pairingSequence += 1;
    this.stopPairingTimers();
    this.pairing = { ...EMPTY_PAIRING };
    this.sessionInfo = null;
    this.sessions = [];
    this.sessionsError = "";
    this.cancelRecovery();
    this.audioWanted = false;
    this.discardAudio();
    this.stopEvents();
    this.trackLikeSeq += 1;
    this.sheetLookupSeq += 1;
    this.trackLike = { uri: "", liked: false, status: "unavailable" };
    this.cancelLyricsRequest();
    this.abortDetailRequests();
    this.detailStack = [];
    this.pendingDetailKey = "";
    this.detailReturnScroll = 0;
    this.detailReturnFocusEl = null;
    this.detailOriginView = "home";
    if (typeof history !== "undefined" && typeof location !== "undefined" && parseDetailHash(location.hash)) {
      const view = this.activeView === "queue" ? this.queueOrigin : this.activeView;
      const target = view !== "player" && VIEW_TITLES[view] ? view : "home";
      history.replaceState(null, "", "#" + target);
    }
    this.updateDetailTitle();
    this.lyricsOpen = false;
    this.lyrics = { uri: "", trackKey: "", status: "idle", synced: false, lines: [], reason: "" };
    this.sleepTimerMode = "off";
    this.sleepTimerEndsAt = null;
    this.homeCache = null;
    this.recommendations = [];
    this.recommendationsBusy = false;
    this.recommendationsLoaded = false;
    this.libraryCache = null;
    this.queueCache = null;
    this.historyCache = null;
    this.historyStatus = null;
    this.historyLoadingMore = false;
    this.historyBusy = false;
    this.historySeq += 1;
    this.finishHistoryIdle();
    this.homeCacheStale = false;
    this.libraryCacheStale = false;
    this.queueCacheStale = false;
    this.historyCacheStale = false;
    this.recentSearches = [];
    this.searchBusy = false;
    clearDiscoveryCaches();
    writeRecentSearches([]);
  }

  async signOut(): Promise<void> {
    await this.revokePendingPairing();
    this.stopForExit();
    if (this.phase3 && this.lease) {
      try {
        await this.api("/api/listener/release", {
          method: "POST",
          body: JSON.stringify({
            leaseId: this.lease.leaseId,
            generation: this.lease.generation,
            reason: "pagehide",
          }),
        });
      } catch {
        // Best effort; the session is ending anyway.
      }
    }
    this.clearLease();
    this.clearPendingPause();
    try {
      await this.api("/api/session", { method: "DELETE" });
    } catch {
      // The session may already be gone; still send the user to login.
    }
    location.replace("/login");
  }

  private releaseLeaseBeacon(reason: string): void {
    if (!this.lease || !this.lease.leaseId) return;
    try {
      const payload = {
        leaseId: this.lease.leaseId,
        generation: this.lease.generation || 0,
        csrf: csrfToken(),
        reason: reason || "pagehide",
      };
      const blob = new Blob([JSON.stringify(payload)], { type: "text/plain" });
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/listener/release", blob);
      } else {
        void fetch("/api/listener/release", {
          method: "POST",
          credentials: "same-origin",
          keepalive: true,
          headers: { "Content-Type": "application/json", "X-Control-CSRF": csrfToken() },
          body: JSON.stringify(payload),
        }).catch(() => {});
      }
    } catch {
      // Never block unload.
    }
  }

  // ---- local volume -------------------------------------------------------

  applyLocalVolume(percent: number): boolean {
    const level = Math.max(0, Math.min(1, percent / 100));
    try {
      if (this.audio) this.audio.volume = level;
    } catch {
      // Hardware volume only.
    }
    if (!this.audio || Math.abs(this.audio.volume - level) > 0.001) return false;
    writeLocalVolumeSafe(String(Math.round(percent)));
    return true;
  }

  getLocalVolume(): number {
    return Number(readLocalVolume()) || 100;
  }

  // ---- audio element attachment and lifecycle -----------------------------

  attachAudio(audio: HTMLAudioElement | null): void {
    if (this.audio === audio) return;
    if (this.audioCleanup) {
      this.audioCleanup();
      this.audioCleanup = null;
    }
    this.audio = audio;
    if (!audio) return;
    const events: Array<[string, EventListener]> = [
      ["playing", this.onAudioPlaying],
      ["waiting", () => {
        if (this.audioWanted && this.audioLive) this.setAudioState("Audio buffering\u2026", "");
      }],
      ["pause", this.onAudioPause],
      ["ended", () => this.handleAudioInterruption("ended")],
      ["error", () => this.handleAudioInterruption("media error")],
      ["stalled", () => {
        // The 3 s progress watchdog is authoritative for stalls.
      }],
      ["timeupdate", this.onAudioProgress],
      ["progress", this.onAudioProgress],
      ["loadeddata", this.onAudioProgress],
      ["canplay", this.onAudioProgress],
    ];
    for (const [name, handler] of events) audio.addEventListener(name, handler);
    this.audioCleanup = () => {
      for (const [name, handler] of events) audio.removeEventListener(name, handler);
    };
  }

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.disposed = false;

    const storedListener = loadListenerId();
    this.listenerId = storedListener.listenerId;
    this.listenerDevicePrefix = storedListener.devicePrefix;
    const restored = restoreLease();
    this.lease = restored.lease;
    if (restored.lease) this.listenerState = restored.state;
    this.leaseCheckedOnLoad = !this.lease;
    this.transportPreference = readTransportPreference();
    this.intentVersion = readIntentVersion();
    this.pendingPause = readPendingPause();
    if (this.pendingPause) {
      this.audioStateText = "Paused \u2014 syncing\u2026";
      this.audioStateKind = "";
    }
    if (storageGet("localStorage", "ra_sse") === "off") {
      this.forcePolling = true;
      this.sseDisabled = true;
      this.sseState = "error";
    }

    try {
      Object.defineProperty(window, "__raDiag", {
        configurable: true,
        get: () => this.diagSnapshot(),
      });
    } catch {
      // Diagnostics are a test aid; the app works without them.
    }

    window.addEventListener("hashchange", this.onHashChange);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("beforeunload", this.onBeforeUnload);
    window.addEventListener("pageshow", this.onPageShow);
    window.addEventListener("pointerdown", this.onUserActivity, { capture: true, passive: true });
    window.addEventListener("keydown", this.onUserActivity, { capture: true });
    window.addEventListener("click", this.onUserActivity, { capture: true });
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    const network = (
      typeof navigator !== "undefined"
        ? (navigator as Navigator & { connection?: EventTarget }).connection
        : null
    );
    if (network && typeof network.addEventListener === "function") {
      network.addEventListener("change", this.onNetworkChange);
    }
    this.cleanups.push(() => {
      window.removeEventListener("hashchange", this.onHashChange);
      window.removeEventListener("online", this.onOnline);
      window.removeEventListener("offline", this.onOffline);
      window.removeEventListener("pagehide", this.onPageHide);
      window.removeEventListener("beforeunload", this.onBeforeUnload);
      window.removeEventListener("pageshow", this.onPageShow);
      window.removeEventListener("pointerdown", this.onUserActivity, true);
      window.removeEventListener("keydown", this.onUserActivity, true);
      window.removeEventListener("click", this.onUserActivity, true);
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
      if (network && typeof network.removeEventListener === "function") {
        network.removeEventListener("change", this.onNetworkChange);
      }
    });

    this.setupMediaSession();
    document.title = "Home \u00b7 Remote Audio";

    void fetch("/healthz", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { version?: string } | null) => {
        if (data && data.version) {
          this.menuVersion = `v${data.version}`;
          this.notify();
        }
      })
      .catch(() => {});

    const initialDetail = parseDetailHash(location.hash);
    const initialHash = location.hash.replace(/^#/, "");
    if (initialDetail) {
      this.syncDetailHash(initialDetail);
    } else if (initialHash && VIEW_TITLES[initialHash as ViewName] && initialHash !== "home") {
      if (initialHash === "player") this.openPlayer();
      else this.showView(initialHash as ViewName);
    }

    this.tickProgress();
    void this.loadSessionInfo();
    void this.pollState();
    void this.loadWebRtcStatus();
    void this.loadUpdateStatus();
    void this.loadInstallStatus();
    const interval = setInterval(() => {
      this.tickProgress();
      this.audioWatchdog();
    }, 250);
    this.intervals.push(interval);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    for (const interval of this.intervals.splice(0)) clearInterval(interval);
    this.clearVolumeHoldTimer();
    this.resumeVolume?.();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.bannerTimer) clearTimeout(this.bannerTimer);
    if (this.trackDelayTimer) clearTimeout(this.trackDelayTimer);
    if (this.loginQRTimer) clearTimeout(this.loginQRTimer);
    this.stopPairingTimers();
    this.stopInstallStatusPolling();
    if (this.searchTimer) clearTimeout(this.searchTimer);
    if (this.liveSwitchCapTimer) clearTimeout(this.liveSwitchCapTimer);
    if (this.suppressTimer) clearTimeout(this.suppressTimer);
    if (this.interruptionTimer) clearTimeout(this.interruptionTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.pauseProbeTimer) clearTimeout(this.pauseProbeTimer);
    if (this.sseProbeTimer) clearTimeout(this.sseProbeTimer);
    if (this.sseReconnectTimer) clearTimeout(this.sseReconnectTimer);
    this.cancelLyricsRequest();
    this.abortDetailRequests();
    this.stopEvents();
    this.cancelWebRtc();
    if (this.audioCleanup) {
      this.audioCleanup();
      this.audioCleanup = null;
    }
    this.audio = null;
  }

  private onHashChange = (): void => {
    const detail = parseDetailHash(location.hash);
    if (detail) {
      this.syncDetailHash(detail);
      return;
    }
    const name = location.hash.replace(/^#/, "");
    if (this.detailStack.length) {
      this.closeDetailFromHistory(name in VIEW_TITLES ? (name as ViewName) : null);
      return;
    }
    if (name in VIEW_TITLES) {
      if (name !== this.activeView) {
        if (name === "player") this.openPlayer();
        else this.showView(name as ViewName);
      }
      return;
    }
    if (this.activeView === "player") this.closePlayer();
  };

  private onNetworkChange = (): void => {
    this.networkChangeAt = performance.now();
    // A changed bandwidth estimate alone must never interrupt healthy HTTP playback.
  };

  private onOnline = (): void => {
    this.networkChangeAt = performance.now();
    this.showBanner("Network restored. Reconnecting\u2026", "info");
    void this.pollState();
    void this.retryPendingPause();
    if (
      this.audioWanted &&
      !this.pendingPause &&
      !this.superseded &&
      !this.rtcGesturePending &&
      !this.httpGesture
    ) {
      this.beginRecoveryEpisode();
      // Never continue the old HTTP response after a network gap: discard it
      // and establish a fresh stream (the claim rotates the generation).
      if (this.audioLive) this.frozenPositionMs = this.currentDisplayedPosition();
      else if (this.frozenPositionMs === null) this.frozenPositionMs = Number(this.anchorPositionMs) || 0;
      this.audioInterrupted = true;
      this.audioLive = false;
      this.discardAudio();
      this.recoveryAttempts = 0;
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
      this.scheduleRecovery();
    }
  };

  private onOffline = (): void => {
    this.networkChangeAt = 0;
    this.setConnection("disconnected", "Offline");
    this.notify();
    if (this.audioWanted && !this.pendingPause) {
      this.beginRecoveryEpisode();
      this.frozenPositionMs = this.audioLive
        ? this.currentDisplayedPosition()
        : this.frozenPositionMs ?? (Number(this.anchorPositionMs) || 0);
      this.audioInterrupted = true;
      this.audioLive = false;
      this.discardAudio();
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
      this.scheduleRecovery();
    } else if (this.pendingPause) {
      this.setAudioState("Paused \u2014 syncing\u2026", "");
    } else {
      this.setAudioState("Offline", "error");
    }
  };

  private onVisibilityChange = (): void => {
    if (document.hidden) {
      return; // Never pause audio on hide.
    }
    const now = performance.now();
    if (this.audioLive && this.audio) {
      // Timers were suspended; treat "now" as the new progress baseline so the
      // first watchdog tick cannot mistake suspension for a stall.
      this.lastAudioProgressAt = now;
      this.lastProgressCurrentTime = Number(this.audio.currentTime) || 0;
      this.lastBufferedEnd = this.bufferedEnd();
      this.watchdogResumeUntil = now + 3000;
    }
    if (this.activeTransport === "webrtc") {
      // Discard pre-suspension samples and stats so a resumed tab cannot
      // combine a long suspended gap into one degradation window.
      this.webrtcProgressAt = now;
      this.webrtcLastPackets = -1;
      this.webrtcLastBytes = -1;
      this.webrtcSamples = [];
      this.webrtcWindow = null;
      this.webrtcStats = null;
      this.webrtcStatsAt = 0;
    }
    void this.pollState();
    void this.retryPendingPause();
    if (this.remotePlayPending && !this.audioWanted && !this.pendingPause && !this.superseded) {
      this.remotePlayPending = false;
      this.resumeFromRemotePlayIntent();
    }
    if (this.state && this.state.playback === "login_required" && !this.loginQRBusy) {
      void this.loadLoginQR();
    }
    if (
      this.audioWanted &&
      !this.audioLive &&
      !this.pendingPause &&
      !this.superseded &&
      !this.rtcGesturePending &&
      !this.httpGesture
    ) {
      // The old HTTP response is not trustworthy after a suspend; recovery
      // claims a new generation and starts a fresh media element.
      this.beginRecoveryEpisode();
      this.recoveryAttempts = 0;
      this.setAudioState("Audio interrupted \u2014 reconnecting\u2026", "error");
      this.scheduleRecovery();
    }
  };

  private onPageHide = (event: PageTransitionEvent): void => {
    // bfcache keeps the page alive; backgrounding a playing page (screen lock,
    // app switch) is not a close. Releasing here would pause background audio.
    if (event && event.persisted) return;
    if (document.hidden && this.audioWanted) return;
    // The release closes /stream. Prevent its error handler or the watchdog
    // from claiming a fresh lease while the document is being torn down.
    this.stopForExit();
    this.releaseLeaseBeacon("pagehide");
  };

  private onBeforeUnload = (): void => {
    this.releaseLeaseBeacon("pagehide");
  };

  private onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted || this.leaving) return;
    // Exactly one validation attempt for the restored lease; the first state
    // snapshot must not queue a second refresh after a Play claim.
    this.leaseCheckedOnLoad = true;
    void this.pollState();
    if (this.phase3 && this.lease) void this.refreshLeaseOnLoad();
  };
}

import { useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  Heart,
  ListMusic,
  MicVocal,
  MoreVertical,
  Pause,
  Play,
  Repeat,
  Settings,
  SkipBack,
  SkipForward,
  Square,
} from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "@ui-sdk/react/menu";
import { useControl } from "../ControlContext";
import { CoverArtwork } from "../components/Artwork";
import { ConnectionDetailsDialog } from "../components/ConnectionDetailsDialog";
import { RangeSlider } from "../components/RangeSlider";
import { usePlayerSwipes } from "../hooks/usePlayerSwipes";
import { syncHiddenAttr } from "../components/hiddenAttr";
import type { Track } from "../types";
import {
  LOGIN_REQUIRED_HINT,
  SLEEP_TIMER_OPTIONS,
  durationOf,
  formatTime,
  lifecycleLabel,
  sleepTimerSummary,
  streamInfoText,
  trackDisplay,
} from "../services/playback";
import "../player.css";

export {
  FALLBACK_GLOW,
  FALLBACK_PALETTE,
  contrastRatio,
  glowColorFromPixels,
  paletteFromPixels,
} from "../services/artworkPalette";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Waves shown by the speaker button: 0 crossed, 1 (1–33%), 2 (34–66%), 3 (67–100%). */
export function speakerWaveCount(percent: number): 0 | 1 | 2 | 3 {
  const value = Math.round(clamp(Number.isFinite(percent) ? percent : 0, 0, 100));
  if (value <= 0) return 0;
  if (value <= 33) return 1;
  if (value <= 66) return 2;
  return 3;
}

function SpeakerIcon({ volume }: { volume: number }) {
  const waves = speakerWaveCount(volume);
  return (
    <svg
      className="speaker-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      data-waves={waves}
    >
      <path d="M2 9H6L11 5V19L6 15H2Z" />
      {waves === 0 ? (
        <path d="M15 9L21 15M21 9L15 15" />
      ) : (
        <>
          <path d="M14 10Q16 12 14 14" />
          {waves >= 2 ? <path d="M17 7Q21 12 17 17" /> : null}
          {waves >= 3 ? <path d="M20 4Q26 12 20 20" /> : null}
        </>
      )}
    </svg>
  );
}

export function PlayerView() {
  const store = useControl();
  const [menuOpen, setMenuOpen] = useState(false);
  const [connectionDetailsOpen, setConnectionDetailsOpen] = useState(false);
  const [likePulse, setLikePulse] = useState<{ seq: number; uri: string } | null>(null);
  const artworkRef = useRef<HTMLDivElement>(null);
  const likePulseSeq = useRef(0);
  const likePulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const tapStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const lastTapRef = useRef<{ x: number; y: number; time: number } | null>(null);
  usePlayerSwipes(artworkRef, true, store, { requirePlayerView: false });

  const state = store.state;
  const playback = store.playbackState;
  const visibleTrack = playback === "idle" || playback === "playing";
  const track: Track = visibleTrack ? store.displayedTrack || state?.track || {} : {};
  const display = trackDisplay(playback, store.displayedTrack || state?.track);
  const playing = store.isPlaying;
  const available = Boolean(state && state.available);
  const connected = Boolean(state && state.connection === "connected");
  const lifecycleState = store.lifecycleState;
  const managedNotReady = lifecycleState !== "unavailable" && lifecycleState !== "ready";
  const loginRequired = store.loginRequired;
  const caps = (state && state.capabilities) || {};
  const disabled = store.pending || !available || !connected || managedNotReady || loginRequired;
  const duration = durationOf(state);
  const seekDisabled = disabled || !caps.seek || duration <= 0;
  const volumeDisabled = disabled || !caps.volume;
  const repeatMode = store.repeatMode;
  const repeatLabel =
    repeatMode === "track" ? "Repeat one" : repeatMode === "context" ? "Repeat all" : "Repeat off";
  const like = store.trackLike;
  const liked = like.status === "ready" || like.status === "busy" ? like.liked : false;
  const likeLabel =
    like.status === "loading"
      ? "Checking favorite"
      : like.status === "busy"
        ? "Updating favorite"
        : like.status === "failed"
          ? "Favorite unavailable. Retry"
          : like.status === "ready"
            ? liked
              ? "Unlike"
              : "Like"
            : "Favorite unavailable";
  const likeDisabled = like.status === "unavailable" || like.status === "loading" || like.status === "busy";
  const artwork = visibleTrack && track.artworkUrl ? track.artworkUrl : "";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (likePulseTimer.current) {
        clearTimeout(likePulseTimer.current);
        likePulseTimer.current = null;
      }
    };
  }, []);

  // Track changes clear stale gesture/pulse state so a delayed confirmation
  // can never animate the heart on the next song.
  useEffect(() => {
    lastTapRef.current = null;
    tapStartRef.current = null;
    setLikePulse(null);
    if (likePulseTimer.current) {
      clearTimeout(likePulseTimer.current);
      likePulseTimer.current = null;
    }
  }, [like.uri]);

  const triggerLikeFromArtwork = async () => {
    const uri = store.trackLike.uri;
    if (!uri) return;
    const confirmed = await store.likeCurrentTrack();
    if (!confirmed || !mountedRef.current) return;
    if (store.trackLike.uri !== uri || !store.trackLike.liked) return;
    const seq = ++likePulseSeq.current;
    setLikePulse({ seq, uri });
    if (likePulseTimer.current) clearTimeout(likePulseTimer.current);
    likePulseTimer.current = setTimeout(() => {
      likePulseTimer.current = null;
      setLikePulse((current) => (current && current.seq === seq ? null : current));
    }, 720);
  };

  const onArtworkTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) {
      tapStartRef.current = null;
      lastTapRef.current = null;
      return;
    }
    const touch = event.touches[0];
    tapStartRef.current = { x: touch.clientX, y: touch.clientY, time: performance.now() };
  };

  const onArtworkTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    const start = tapStartRef.current;
    tapStartRef.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch) {
      lastTapRef.current = null;
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const elapsed = performance.now() - start.time;
    if (Math.abs(dx) > 14 || Math.abs(dy) > 14 || elapsed > 350) {
      lastTapRef.current = null;
      return;
    }
    const now = performance.now();
    const last = lastTapRef.current;
    if (
      last &&
      now - last.time <= 320 &&
      Math.abs(touch.clientX - last.x) <= 36 &&
      Math.abs(touch.clientY - last.y) <= 36
    ) {
      lastTapRef.current = null;
      void triggerLikeFromArtwork();
      return;
    }
    lastTapRef.current = { x: touch.clientX, y: touch.clientY, time: now };
  };

  const onArtworkTouchCancel = () => {
    tapStartRef.current = null;
    lastTapRef.current = null;
  };

  const onArtworkDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    void triggerLikeFromArtwork();
  };

  const hint = playback === "login_required" ? LOGIN_REQUIRED_HINT : "";
  const lifecycleValue = playback;
  const idleTimeoutMs = state?.lifecycle?.idleTimeoutMs || 0;
  const lifecycleTitle =
    idleTimeoutMs > 0 ? `Stops after ${Math.max(1, Math.round(idleTimeoutMs / 60000))} min idle` : undefined;
  const seekValue =
    duration > 0 ? Math.min(duration, Math.max(0, Math.round(store.seekPreviewMs ?? store.progressPositionMs))) : 0;
  const elapsedText = formatTime(duration > 0 ? seekValue : 0);
  const durationText = formatTime(duration);
  const volume = store.volumePercent;
  const expanded = store.contentView === "player";
  const muteLabel = volume === 0 ? "Unmute" : "Mute";
  const playerClasses = [
    "view",
    "player-view",
    expanded ? "expanded" : "",
    playing ? "playing is-playing" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
    <section
      id="view-player"
      className={playerClasses}
      data-view="player"
      data-expanded={expanded ? "true" : "false"}
      aria-label="Now playing"
      onClick={(event) => {
        if (
          event.isTrusted &&
          (event.target as Element).closest("#controls button, #mute, #repeat") &&
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
          navigator.vibrate?.(8);
        }
      }}
    >
      <header className="player-header">
        <Button
          type="button"
          id="player-back"
          className="player-back"
          aria-label="Minimize player"
          title="Minimize player"
          onClick={() => store.closePlayer()}
        >
          <ChevronDown aria-hidden="true" size={24} />
        </Button>
        <span>Now playing</span>
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            id="player-menu"
            className="menu-trigger player-menu-trigger"
            aria-label="More options"
            title="More options"
          >
            <MoreVertical aria-hidden="true" size={21} />
          </MenuTrigger>
          <MenuContent
            id="player-menu-panel"
            className="menu-panel player-menu-panel"
            side="bottom"
            align="end"
            sideOffset={8}
            keepMounted
          >
            <p className="menu-title">Now playing</p>
            <MenuItem
              id="player-queue"
              value="queue"
              onSelect={() => {
                setMenuOpen(false);
                store.showView("queue");
              }}
            >
              <MenuItemIcon>
                <ListMusic aria-hidden="true" size={16} />
              </MenuItemIcon>
              Queue
            </MenuItem>
            <MenuItem
              id="player-connection-details"
              value="connection-details"
              onSelect={() => {
                setMenuOpen(false);
                setConnectionDetailsOpen(true);
              }}
            >
              <MenuItemIcon>
                <Activity aria-hidden="true" size={16} />
              </MenuItemIcon>
              Connection details
            </MenuItem>
            <MenuItem
              id="player-settings"
              value="settings"
              onSelect={() => {
                setMenuOpen(false);
                store.showView("settings");
              }}
            >
              <MenuItemIcon>
                <Settings aria-hidden="true" size={16} />
              </MenuItemIcon>
              Settings
            </MenuItem>
            <div className="player-menu-sleep" id="player-sleep-timer">
              <span className="player-menu-label">Sleep timer</span>
              <div className="player-menu-sleep-options" role="group" aria-label="Sleep timer">
                {SLEEP_TIMER_OPTIONS.map((option) => {
                  const shortLabel =
                    option.mode === "15"
                      ? "15m"
                      : option.mode === "30"
                        ? "30m"
                        : option.mode === "60"
                          ? "60m"
                          : option.mode === "end"
                            ? "End"
                            : "Off";
                  const active = store.sleepTimerMode === option.mode;
                  return (
                    <button
                      key={option.mode}
                      type="button"
                      id={`player-sleep-${option.mode}`}
                      className={`player-sleep-chip ${active ? "active" : ""}`.trim()}
                      aria-pressed={active}
                      title={option.label}
                      onClick={() => store.setSleepTimer(option.mode)}
                    >
                      {shortLabel}
                    </button>
                  );
                })}
              </div>
              {store.sleepTimerMode !== "off" && store.sleepTimerEndsAt !== null ? (
                <p id="player-sleep-status" className="player-menu-sleep-status" aria-live="polite">
                  {sleepTimerSummary(store.sleepTimerMode, store.sleepTimerEndsAt, Date.now())}
                </p>
              ) : null}
            </div>
            <div className="player-menu-status" id="lifecycle-row">
              <span className="connection">
                <span id="connection-dot" className="dot" data-state={store.connectionKind}></span>
                <span id="connection-text">{store.connectionText}</span>
              </span>
              <span className="connection">
                <span id="lifecycle-dot" className="dot" data-state={lifecycleValue}></span>
                <span id="lifecycle-text" title={lifecycleTitle}>
                  {lifecycleLabel(lifecycleValue)}
                </span>
              </span>
              <p id="lifecycle-hint" className="hint" hidden={!hint}>
                {hint}
              </p>
              <p id="stream-info" className="stream-info">
                {streamInfoText(state?.stream)}
              </p>
              <p id="audio-state" className="audio-state" aria-live="polite" data-state={store.audioStateKind}>
                {store.audioStateText}
              </p>
              <p id="track-album" className="album" hidden={!display.album}>
                {display.album}
              </p>
            </div>
            {store.canStartLifecycle ? (
              <MenuItem
                id="lifecycle-start"
                value="start"
                disabled={store.pending || store.lifecycleBusy}
                onSelect={() => void store.startSpotify()}
              >
                <MenuItemIcon>
                  <Play aria-hidden="true" size={16} fill="currentColor" strokeWidth={1.5} />
                </MenuItemIcon>
                Start Spotify
              </MenuItem>
            ) : null}
            {store.canStopLifecycle ? (
              <MenuItem
                id="lifecycle-stop"
                value="stop"
                disabled={store.pending || store.lifecycleBusy}
                onSelect={() => void store.stopSpotify()}
              >
                <MenuItemIcon>
                  <Square aria-hidden="true" size={14} fill="currentColor" strokeWidth={1.5} />
                </MenuItemIcon>
                Stop Spotify
              </MenuItem>
            ) : null}
          </MenuContent>
        </Menu>
      </header>

      <div
        ref={artworkRef}
        className="player-artwork-wrap"
        onTouchStart={onArtworkTouchStart}
        onTouchEnd={onArtworkTouchEnd}
        onTouchCancel={onArtworkTouchCancel}
        onDoubleClick={onArtworkDoubleClick}
      >
        <CoverArtwork
          image={artwork}
          imageId="artwork-image"
          fallbackId="artwork-fallback"
          alt={track.title ? `Album artwork for ${track.title}` : "Album artwork"}
          fallbackText="Album artwork unavailable"
        />
        {likePulse && likePulse.uri === like.uri && liked ? (
          <span key={likePulse.seq} id="artwork-like-feedback" className="artwork-like-feedback" aria-hidden="true">
            <Heart size={64} fill="currentColor" strokeWidth={0} />
          </span>
        ) : null}
      </div>
      <span id="like-status" className="visually-hidden" role="status" aria-live="polite">
        {likePulse && likePulse.uri === like.uri ? "Added to Liked Songs." : ""}
      </span>

      <div className="track player-meta">
        <div className="player-meta-text" aria-live="polite">
          <h2 id="track-title" title={display.title}>{display.title}</h2>
          <p id="track-artist" title={display.artist} className="artist">
            {display.artist}
          </p>
        </div>
        <div className="player-meta-actions">
          <Button
            type="button"
            id="like"
            className={`like-button ${liked ? "active" : ""} ${like.status === "failed" ? "retry" : ""}`.trim()}
            aria-label={likeLabel}
            title={likeLabel}
            aria-pressed={liked}
            disabled={likeDisabled}
            onClick={() => void store.toggleTrackLike()}
          >
            <Heart aria-hidden="true" size={20} fill={liked ? "currentColor" : "none"} strokeWidth={1.8} />
          </Button>
          <Button
            type="button"
            id="lyrics"
            className={`lyrics-button${store.lyricsOpen ? " active" : ""}`}
            aria-label="Lyrics"
            title="Lyrics"
            aria-pressed={store.lyricsOpen}
            disabled={!state}
            onClick={() => store.openLyrics()}
          >
            <MicVocal aria-hidden="true" size={18} />
            <span className="lyrics-button-label">Lyrics</span>
          </Button>
          <Button
            type="button"
            id="repeat"
            className={`repeat-button ${repeatMode !== "none" ? "active" : ""}`.trim()}
            aria-label={repeatLabel}
            title={repeatLabel}
            disabled={disabled || !caps.repeat}
            onClick={() => void store.cycleRepeat()}
          >
            <Repeat aria-hidden="true" size={20} />
            <span id="repeat-one" className="repeat-one" hidden={repeatMode !== "track"}>
              1
            </span>
          </Button>
        </div>
      </div>

      <div className="progress player-progress">
        <div className="player-ticks" aria-hidden="true" />
        <RangeSlider
          id="seek"
          ariaLabel="Seek"
          value={seekValue}
          min={0}
          max={duration > 0 ? duration : 1000}
          step={1000}
          disabled={seekDisabled}
          format={(value) => formatTime(value)}
          onValueChange={(value) => store.previewSeek(value)}
          onValueCommit={(value) => store.commitSeek(value)}
          className="seek"
        />
        <div className="times line">
          <span id="elapsed">{elapsedText}</span>
          <span id="duration">{durationText}</span>
        </div>
      </div>

      <div
        id="controls"
        className="controls player-controls"
        role="group"
        aria-label="Playback controls"
        aria-busy={store.pending ? "true" : "false"}
      >
        <Button
          type="button"
          id="previous"
          className="transport-skip"
          aria-label="Previous track"
          title="Previous"
          disabled={disabled || !caps.previous}
          onClick={() => void store.previousTrack()}
        >
          <SkipBack aria-hidden="true" size={24} fill="currentColor" strokeWidth={1.5} />
        </Button>
        <Button
          type="button"
          id="playpause"
          className="play-button"
          aria-label={playing ? "Pause" : "Play"}
          title={playing ? "Pause" : "Play"}
          disabled={store.playDisabled}
          onClick={() => void store.togglePlay()}
        >
          <Play
            id="icon-play"
            aria-hidden="true"
            size={26}
            fill="currentColor"
            strokeWidth={1.5}
            ref={(node) => syncHiddenAttr(node, playing)}
          />
          <Pause
            id="icon-pause"
            aria-hidden="true"
            size={26}
            fill="currentColor"
            strokeWidth={1.5}
            ref={(node) => syncHiddenAttr(node, !playing)}
          />
        </Button>
        <Button
          type="button"
          id="next"
          className="transport-skip"
          aria-label="Next track"
          title="Next"
          disabled={disabled || !caps.next}
          onClick={() => void store.nextTrack()}
        >
          <SkipForward aria-hidden="true" size={24} fill="currentColor" strokeWidth={1.5} />
        </Button>
      </div>

      <div className="volume-row">
        <Button
          type="button"
          id="mute"
          className="mute-button"
          aria-label={muteLabel}
          title={muteLabel}
          disabled={volumeDisabled}
          onClick={() => void store.toggleMute()}
        >
          <SpeakerIcon volume={volume} />
        </Button>
        <RangeSlider
          id="volume"
          ariaLabel="Volume"
          value={volume}
          min={0}
          max={100}
          step={1}
          disabled={volumeDisabled}
          format={(value) => `${Math.round(value)}%`}
          onValueChange={(value) => store.previewVolume(value)}
          onValueCommit={(value) => store.commitVolume(value)}
          className="volume"
        />
        <output id="volume-value" className="volume-value" htmlFor="volume">
          {volume}%
        </output>
      </div>

    </section>
    <ConnectionDetailsDialog
      open={connectionDetailsOpen}
      onOpenChange={setConnectionDetailsOpen}
    />
    </>
  );
}

import { useCallback, useRef } from "react";
import { ListMusic, Pause, Play, SkipForward } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { MiniArtwork } from "./Artwork";
import { usePlayerSwipes } from "../hooks/usePlayerSwipes";
import { durationOf } from "../services/playback";
import { syncHiddenAttr } from "./hiddenAttr";
import type { Track } from "../types";
import "../player.css";

export function MiniPlayer() {
  const store = useControl();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const expand = useCallback(() => store.openPlayer(), [store]);
  usePlayerSwipes(surfaceRef, false, store, {
    requirePlayerView: false,
    horizontal: false,
    ignoreSelector: "button:not(#mini-expand)",
    onSwipeUp: expand,
  });

  const state = store.state;
  const playback = store.playbackState;
  const track: Track = store.displayedTrack || (state && state.track) || {};
  const playing = store.isPlaying;
  const canStart = store.canStartLifecycle;
  const loginRequired = store.loginRequired;
  const showTrack = playback === "idle" || playback === "playing";
  const title = showTrack
    ? track.title || "Nothing playing"
    : playback === "stopped"
      ? "Spotify stopped"
      : playback === "starting"
        ? "Spotify starting\u2026"
        : playback === "stopping"
          ? "Spotify stopping\u2026"
          : playback === "ready"
            ? "Nothing playing"
            : playback === "failed"
              ? "Spotify failed"
              : "Spotify unavailable";
  const artist = showTrack
    ? track.artist || track.album || "Spotify"
    : loginRequired
      ? "Sign in to continue"
      : canStart
        ? "Tap play to start"
        : playback === "starting"
          ? "Preparing playback"
          : "Open the player for details";
  const artwork = showTrack && track.artworkUrl ? track.artworkUrl : "";
  const hidden = !state || loginRequired || store.contentView === "player";
  const caps = (state && state.capabilities) || {};
  const duration = durationOf(state);
  const position =
    duration > 0 ? Math.min(duration, Math.max(0, store.seekPreviewMs ?? store.progressPositionMs)) : 0;
  const disabled = store.transportDisabled;
  const playLabel = playing ? "Pause" : canStart ? "Start Spotify" : "Play";
  const lightKind = store.audioStateKind;
  const lightHidden = lightKind !== "live" && lightKind !== "error";

  return (
    <div ref={surfaceRef} id="mini-player" className="mini-player" hidden={hidden}>
      <button
        id="mini-expand"
        className="mini-expand"
        type="button"
        aria-label={`Open now playing. ${store.audioStateText}`}
        onClick={() => store.openPlayer()}
      >
        <MiniArtwork
          image={artwork}
          alt={track.title ? `Album artwork for ${track.title}` : "Album artwork"}
        />
        <span id="output-light" hidden={lightHidden} data-state={lightKind} aria-hidden="true" />
        <span className="mini-track">
          <span id="mini-title">{title}</span>
          <span id="mini-artist">{artist}</span>
        </span>
      </button>

      <div className="mini-center">
        <div className="mini-controls">
          <Button
            type="button"
            id="mini-playpause"
            className="mini-play"
            aria-label={playLabel}
            title={playLabel}
            disabled={store.miniPlayDisabled}
            onClick={() => void store.togglePlay()}
          >
            <Play
              id="mini-icon-play"
              aria-hidden="true"
              size={20}
              fill="currentColor"
              strokeWidth={1.5}
              ref={(node) => syncHiddenAttr(node, playing)}
            />
            <Pause
              id="mini-icon-pause"
              aria-hidden="true"
              size={20}
              fill="currentColor"
              strokeWidth={1.5}
              ref={(node) => syncHiddenAttr(node, !playing)}
            />
          </Button>
          <Button
            type="button"
            id="mini-next"
            className="icon-button small mini-next"
            aria-label="Next track"
            title="Next"
            disabled={disabled || !caps.next}
            onClick={() => void store.nextTrack()}
          >
            <SkipForward aria-hidden="true" size={19} fill="currentColor" strokeWidth={1.5} />
          </Button>
        </div>
      </div>

      <Button
        type="button"
        id="mini-queue"
        className="mini-queue"
        aria-label="Open queue"
        title="Queue"
        onClick={() => store.showView("queue")}
      >
        <ListMusic aria-hidden="true" size={20} />
      </Button>

      <progress
        id="mini-progress"
        aria-label="Playback progress"
        max={duration > 0 ? duration : 1}
        value={duration > 0 ? position : 0}
        hidden={!(duration > 0)}
      />
    </div>
  );
}

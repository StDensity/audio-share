import { formatTime } from "../services/playback";
import { useEffect, useRef } from "react";
import { Ellipsis, ListMinus, ListPlus, Play } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import type { DiscoveryTrack, TrackSheetOptions } from "../types";
import { Artwork } from "./Artwork";

interface TrackRowProps {
  track: DiscoveryTrack;
  options?: TrackSheetOptions & { showNumber?: boolean; number?: number; active?: boolean };
}

const LONG_PRESS_MS = 450;
const LONG_PRESS_MOVE_PX = 8;

export function TrackRow({ track, options = {} }: TrackRowProps) {
  const store = useControl();
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFired = useRef(false);
  const suppressClickUntil = useRef(0);
  const clickGuard = useRef<AbortController | null>(null);
  const clickGuardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTouchAt = useRef(Number.NEGATIVE_INFINITY);
  const title = track.name || "Unknown track";
  const baseSubtitle = (track.artists || []).join(", ") || track.album || "Spotify";
  const playable = track.playable !== false;
  const subtitle = playable ? baseSubtitle : `${baseSubtitle} \u00b7 Unavailable`;
  const uri = track.uri || "";

  const clearLongPress = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  const clearClickGuard = () => {
    if (clickGuard.current) {
      clickGuard.current.abort();
      clickGuard.current = null;
    }
    if (clickGuardTimer.current) {
      clearTimeout(clickGuardTimer.current);
      clickGuardTimer.current = null;
    }
  };

  // Capture-phase guard blocks delayed/synthetic clicks (including Safari after
  // a long press) from clicking through onto the newly opened sheet.
  const armClickGuard = (durationMs: number) => {
    suppressClickUntil.current = performance.now() + durationMs;
    if (!clickGuard.current) {
      const listener = (event: MouseEvent) => {
        if (performance.now() < suppressClickUntil.current) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      };
      clickGuard.current = new AbortController();
      const options = { capture: true, signal: clickGuard.current.signal };
      document.addEventListener("click", listener, options);
      // A new interaction is independent of the release that opened the sheet.
      for (const type of ["touchstart", "pointerdown", "keydown"]) {
        document.addEventListener(type, clearClickGuard, options);
      }
    }
    if (clickGuardTimer.current) clearTimeout(clickGuardTimer.current);
    clickGuardTimer.current = setTimeout(() => clearClickGuard(), durationMs);
  };

  useEffect(
    () => () => {
      clearLongPress();
      clearClickGuard();
    },
    [],
  );

  const active = options.active || (uri && uri === store.state?.track?.trackId);

  const openSheet = () => {
    if (!uri || !playable) return;
    suppressClickUntil.current = performance.now() + 500;
    store.openTrackSheet(track, options);
  };

  const rowClick = () => {
    if (performance.now() < suppressClickUntil.current) return;
    if (uri && playable) void store.playURI(uri);
  };

  const rowContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!uri || !playable) return;
    if ((event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    if (store.trackSheet) return;
    const fromTouch =
      Number.isFinite(lastTouchAt.current) && performance.now() - lastTouchAt.current < 1000;
    clearLongPress();
    openSheet();
    if (fromTouch) armClickGuard(500);
  };

  const rowKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!uri || !playable) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      if (!store.trackSheet) openSheet();
    }
  };

  const onTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    lastTouchAt.current = performance.now();
    clearLongPress();
    longPressFired.current = false;
    if (!uri || !playable) {
      touchStart.current = null;
      return;
    }
    const target = event.target as HTMLElement;
    if (event.touches.length !== 1 || target.closest("button")) {
      touchStart.current = null;
      return;
    }
    const touch = event.touches[0];
    touchStart.current = { x: touch.clientX, y: touch.clientY };
    longPressTimer.current = setTimeout(() => {
      longPressTimer.current = null;
      if (!touchStart.current) return;
      longPressFired.current = true;
      openSheet();
      armClickGuard(700);
    }, LONG_PRESS_MS);
  };

  const onTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start) return;
    const touch = event.touches[0];
    if (!touch) return;
    if (
      Math.abs(touch.clientX - start.x) > LONG_PRESS_MOVE_PX ||
      Math.abs(touch.clientY - start.y) > LONG_PRESS_MOVE_PX
    ) {
      clearLongPress();
    }
  };

  const onTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    clearLongPress();
    const start = touchStart.current;
    touchStart.current = null;
    if (!start || !uri) return;
    const end = event.changedTouches[0];
    if (!end) return;
    if (longPressFired.current) {
      longPressFired.current = false;
      if (event.cancelable) event.preventDefault();
      armClickGuard(500);
      return;
    }
    if (store.trackSheet) {
      if (event.cancelable) event.preventDefault();
      armClickGuard(500);
      return;
    }
    const dx = end.clientX - start.x;
    const dy = end.clientY - start.y;
    if (options.hideQueue || Math.abs(dy) > 30) return;
    if ((options.queue ? -dx : dx) < 80) return;
    if (event.cancelable) event.preventDefault();
    suppressClickUntil.current = performance.now() + 400;
    if (options.queue) void store.removeFromQueue(uri, track.queueUid);
    else void store.addToQueue(uri);
  };

  const onTouchCancel = () => {
    clearLongPress();
    touchStart.current = null;
    longPressFired.current = false;
  };

  return (
    <div
      className={`track-row ${active ? "is-active" : ""} ${playable ? "" : "is-unavailable"}`.trim()}
      data-uri={uri || undefined}
      aria-disabled={playable ? undefined : true}
      onClick={rowClick}
      onContextMenu={rowContextMenu}
      onKeyDown={rowKeyDown}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      {options.showNumber ? (
        <span className="row-index" aria-hidden="true">
          {String(options.number || 1).padStart(2, "0")}
        </span>
      ) : null}
      {options.active ? <span className="row-active-marker" aria-hidden="true" /> : null}
      <Artwork url={track.image} kind="row" />
      <div className="row-info">
        <span className="row-title">{title}</span>
        <span className="row-subtitle">{subtitle}</span>
      </div>
      <div className="row-actions">
        {!!track.durationMs && <time>{formatTime(track.durationMs)}</time>}
        {uri ? (
          <>
            <Button
              type="button"
              className="row-action row-play"
              aria-label="Play"
              title={playable ? "Play" : "Unavailable"}
              disabled={!playable}
              onClick={(event) => {
                event.stopPropagation();
                if (playable) void store.playURI(uri);
              }}
            >
              <Play aria-hidden="true" size={17} fill="currentColor" strokeWidth={1.5} />
            </Button>
            {!options.hideQueue ? (
              options.queue ? (
                <Button
                  type="button"
                  className="row-action"
                  aria-label="Remove from queue"
                  title="Remove from queue"
                  disabled={!playable}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (playable) void store.removeFromQueue(uri, track.queueUid);
                  }}
                >
                  <ListMinus aria-hidden="true" size={18} />
                </Button>
              ) : (
                <Button
                  type="button"
                  className="row-action"
                  aria-label="Add to queue"
                  title="Add to queue"
                  disabled={!playable}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (playable) void store.addToQueue(uri);
                  }}
                >
                  <ListPlus aria-hidden="true" size={18} />
                </Button>
              )
            ) : null}
            <Button
              type="button"
              className="row-action"
              aria-label="Track options"
              title="Track options"
              aria-haspopup="dialog"
              disabled={!playable}
              onClick={(event) => {
                event.stopPropagation();
                if (playable) openSheet();
              }}
            >
              <Ellipsis aria-hidden="true" size={18} />
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

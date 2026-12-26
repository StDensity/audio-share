import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, MicVocal } from "lucide-react";
import { useControl } from "../ControlContext";
import { usePlayerSwipes } from "../hooks/usePlayerSwipes";
import { activeLyricIndex, lyricsStateMessage } from "../services/lyrics";
import type { Track } from "../types";
import "../lyrics.css";

export function LyricsOverlay() {
  const store = useControl();
  const open = store.lyricsOpen;
  const lyrics = store.lyrics;
  const track: Track = store.displayedTrack || {};
  const overlayRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<Map<number, HTMLElement>>(new Map());
  const expectedScrollTopRef = useRef<number | null>(null);
  const [following, setFollowing] = useState(true);

  const close = useCallback(() => store.closeLyrics(), [store]);
  usePlayerSwipes(overlayRef, true, store, {
    onSwipeDown: close,
    scrollSelector: "#lyrics-scroll",
    requirePlayerView: false,
    horizontal: false,
  });

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        store.closeLyrics();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [open, store]);

  useEffect(() => {
    setFollowing(true);
    expectedScrollTopRef.current = null;
    lineRefs.current.clear();
    const scroller = scrollRef.current;
    if (scroller) {
      if (Math.abs(scroller.scrollTop) > 1) expectedScrollTopRef.current = 0;
      scroller.scrollTop = 0;
    }
  }, [lyrics.uri, lyrics.trackKey]);

  const activeIndex = useMemo(
    () =>
      lyrics.status === "ready" && lyrics.synced
        ? activeLyricIndex(lyrics.lines, store.progressPositionMs)
        : -1,
    [lyrics.status, lyrics.synced, lyrics.lines, store.progressPositionMs],
  );

  useEffect(() => {
    if (!open || lyrics.status !== "ready" || !lyrics.synced || !following || activeIndex < 0) return;
    const scroller = scrollRef.current;
    const line = lineRefs.current.get(activeIndex);
    if (!scroller || !line) return;
    const viewportHeight = scroller.clientHeight > 0 ? scroller.clientHeight : window.innerHeight || 600;
    const target = line.offsetTop - viewportHeight * 0.38 + line.offsetHeight / 2;
    const maxScroll = Math.max(0, scroller.scrollHeight - viewportHeight);
    const top = Math.min(maxScroll, Math.max(0, target));
    if (Math.abs(top - scroller.scrollTop) <= 1) {
      expectedScrollTopRef.current = null;
      return;
    }
    // Record the exact target before scrolling so only this programmatic
    // position is ignored by the scroll listener. Any other scroll is manual.
    expectedScrollTopRef.current = top;
    if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top, behavior: "auto" });
    else scroller.scrollTop = top;
  }, [open, lyrics.status, lyrics.synced, lyrics.uri, lyrics.trackKey, activeIndex, following]);

  if (!open) return null;

  const canSeek = !store.lyricsSeekDisabled;
  const handleScroll = () => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const expected = expectedScrollTopRef.current;
    expectedScrollTopRef.current = null;
    if (expected !== null && Math.abs(scroller.scrollTop - expected) <= 2) return;
    if (lyrics.status === "ready" && lyrics.synced && following) setFollowing(false);
  };
  const unavailableTitle =
    lyrics.reason === "instrumental"
      ? "Instrumental track"
      : lyrics.reason === "no_track"
        ? "Nothing playing"
        : "Lyrics unavailable";

  return (
    <section
      id="lyrics-overlay"
      className="lyrics-overlay"
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="lyrics-heading"
    >
      <header className="lyrics-header">
        <button
          ref={closeRef}
          type="button"
          id="lyrics-back"
          className="lyrics-back"
          aria-label="Back"
          title="Back"
          onClick={close}
        >
          <ArrowLeft aria-hidden="true" size={24} />
        </button>
        <div className="lyrics-heading">
          <span id="lyrics-heading" className="lyrics-eyebrow">
            Lyrics
          </span>
          <h2 id="lyrics-track-title" title={track.title}>{track.title || "Now playing"}</h2>
          {track.artist ? <p id="lyrics-track-artist">{track.artist}</p> : null}
        </div>
        <span className="lyrics-mark" aria-hidden="true">
          <MicVocal size={20} />
        </span>
      </header>

      {lyrics.status === "loading" || lyrics.status === "idle" ? (
        <div id="lyrics-status" className="lyrics-state" role="status" aria-live="polite">
          <span className="lyrics-spinner" aria-hidden="true" />
          <p>Looking for lyrics…</p>
        </div>
      ) : lyrics.status === "failed" ? (
        <div id="lyrics-status" className="lyrics-state" role="status" aria-live="polite">
          <p className="lyrics-state-title">Lyrics unavailable</p>
          <p>{lyricsStateMessage(lyrics)}</p>
          <button type="button" id="lyrics-retry" className="lyrics-action" onClick={() => store.retryLyrics()}>
            Try again
          </button>
        </div>
      ) : lyrics.status === "unavailable" ? (
        <div id="lyrics-status" className="lyrics-state" role="status" aria-live="polite">
          <span className="lyrics-state-icon" aria-hidden="true">
            <MicVocal size={28} />
          </span>
          <p className="lyrics-state-title">{unavailableTitle}</p>
          <p>{lyricsStateMessage(lyrics)}</p>
        </div>
      ) : lyrics.synced ? (
        <div id="lyrics-scroll" className="lyrics-scroll" ref={scrollRef} onScroll={handleScroll}>
          <ol className="lyrics-lines synced" aria-label="Synced lyrics">
            {lyrics.lines.map((line, index) => {
              const active = index === activeIndex;
              const className = `lyrics-line${active ? " active" : ""}`;
              const setLineRef = (node: HTMLElement | null) => {
                if (node) lineRefs.current.set(index, node);
                else lineRefs.current.delete(index);
              };
              return (
                <li key={`${line.startTimeMs}-${index}`}>
                  {canSeek ? (
                    <button
                      ref={setLineRef}
                      type="button"
                      className={className}
                      data-index={index}
                      data-start-ms={line.startTimeMs}
                      aria-current={active ? "true" : undefined}
                      onClick={() => store.seekLyricLine(line.startTimeMs)}
                    >
                      {line.text}
                    </button>
                  ) : (
                    <span
                      ref={setLineRef}
                      className={className}
                      data-index={index}
                      data-start-ms={line.startTimeMs}
                      aria-current={active ? "true" : undefined}
                    >
                      {line.text}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      ) : (
        <div id="lyrics-scroll" className="lyrics-scroll" ref={scrollRef} onScroll={handleScroll}>
          <div className="lyrics-unsynced" aria-label="Lyrics">
            {lyrics.lines.map((line, index) =>
              line.text ? (
                <p key={index}>{line.text}</p>
              ) : (
                <p key={index} className="lyrics-blank" aria-hidden="true">&nbsp;</p>
              ),
            )}
          </div>
        </div>
      )}

      {lyrics.status === "ready" && lyrics.synced && !following && activeIndex >= 0 ? (
        <button type="button" id="lyrics-follow" className="lyrics-follow" onClick={() => setFollowing(true)}>
          <MicVocal aria-hidden="true" size={16} />
          Follow current line
        </button>
      ) : null}
    </section>
  );
}

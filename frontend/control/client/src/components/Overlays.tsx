import { useEffect, useRef } from "react";
import { Play } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { useControl } from "../ControlContext";
import { TrackRow } from "./TrackRow";
import { SkeletonRows } from "./Skeleton";
import { StatusLine } from "./StatusLine";
import { Onboarding } from "./Onboarding";
import { playlistMeta } from "../services/playback";

export function TakeoverDialog() {
  const store = useControl();
  const takeover = store.takeover;

  return (
    <Dialog
      open={takeover.open}
      onOpenChange={(open) => {
        if (!open) store.closeTakeoverDialog();
      }}
    >
      <DialogBackdrop className="takeover-backdrop" />
      <DialogContent
        id="takeover-dialog"
        className="takeover-dialog"
        initialFocus="#takeover-confirm"
        finalFocus="#playpause"
      >
        <div className="takeover-panel">
          <DialogTitle id="takeover-title" className="login-title">
            {takeover.title}
          </DialogTitle>
          <DialogDescription id="takeover-text" className="takeover-text">
            {takeover.text}
          </DialogDescription>
          <div className="takeover-actions">
            <Button
              type="button"
              id="takeover-cancel"
              className="link-button"
              onClick={() => store.closeTakeoverDialog()}
            >
              Cancel
            </Button>
            <Button
              type="button"
              id="takeover-confirm"
              className="link-button takeover-confirm"
              onClick={() => store.confirmTakeover()}
            >
              Take over
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function TrackSheetDialog() {
  const store = useControl();
  const sheet = store.trackSheet;
  const track = sheet?.track;
  const options = sheet?.options || {};
  const pending = store.trackSheetPending;
  const busy = Boolean(pending);

  return (
    <Dialog
      open={Boolean(sheet)}
      onOpenChange={(open) => {
        if (!open) store.closeTrackSheet();
      }}
    >
      <DialogBackdrop className="sheet-backdrop" />
      <DialogContent id="track-sheet" className="track-sheet" initialFocus="content">
        <h2 id="sheet-name">{track?.name || "Unknown track"}</h2>
        <p className="hint" id="sheet-details">
          {[(track?.artists || []).join(", "), track?.album].filter(Boolean).join(" / ")}
        </p>
        {busy ? (
          <p id="sheet-pending" className="hint" role="status" aria-live="polite">
            {pending}
          </p>
        ) : null}
        <div id="sheet-actions">
          <Button
            type="button"
            id="sheet-play"
            className="menu-item"
            disabled={busy}
            onClick={() => track && store.sheetPlay(track)}
          >
            Play now
          </Button>
          {!options.hideQueue ? (
            options.queue ? (
              <Button
                type="button"
                id="sheet-queue"
                className="menu-item"
                disabled={busy}
                onClick={() => track && store.sheetQueueAction(track, options)}
              >
                Remove from queue
              </Button>
            ) : (
              <Button
                type="button"
                id="sheet-queue"
                className="menu-item"
                disabled={busy}
                onClick={() => track && store.sheetQueueAction(track, options)}
              >
                Add to queue
              </Button>
            )
          ) : null}
          {track?.artists?.[0] ? (
            <Button
              type="button"
              id="sheet-artist"
              className="menu-item"
              disabled={busy}
              onClick={() => track && void store.sheetOpenArtist(track)}
            >
              Go to artist
            </Button>
          ) : null}
          {track?.album ? (
            <Button
              type="button"
              id="sheet-album"
              className="menu-item"
              disabled={busy}
              onClick={() => track && void store.sheetOpenAlbum(track)}
            >
              Go to album
            </Button>
          ) : null}
        </div>
        <div className="sheet-cancel">
          <DialogClose className="link-button">Cancel</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function PlaylistDialog() {
  const store = useControl();
  const dialog = store.playlistDialog;
  const item = dialog?.item;

  return (
    <Dialog
      open={Boolean(dialog)}
      onOpenChange={(open) => {
        if (!open) store.closePlaylist();
      }}
    >
      <DialogBackdrop id="playlist-overlay" className="playlist-overlay" />
      <DialogContent
        id="playlist-dialog"
        className="playlist-panel"
        aria-labelledby="playlist-title"
        initialFocus="content"
      >
        {dialog && item ? (
          <>
            <div className="playlist-head">
              <Button
                type="button"
                id="playlist-close"
                className="icon-button playlist-close"
                aria-label="Close playlist"
                title="Close playlist"
                onClick={() => store.closePlaylist()}
              >
                ×
              </Button>
              <span className="art playlist-cover-art">
                {item.image ? (
                  <img src={item.image} alt="" loading="lazy" referrerPolicy="no-referrer" />
                ) : null}
                <span className="art-fallback" aria-hidden="true" hidden={Boolean(item.image)}>
                  <Play size={26} />
                </span>
              </span>
              <div className="playlist-head-info">
                <span className="playlist-kicker">Playlist</span>
                <DialogTitle id="playlist-title" className="playlist-title">
                  {item.name || "Untitled playlist"}
                </DialogTitle>
                <p id="playlist-meta" className="playlist-meta">
                  {playlistMeta(item, dialog.total)}
                </p>
                <Button
                  type="button"
                  id="playlist-play"
                  className="link-button playlist-play"
                  onClick={() => item.uri && void store.playURI(item.uri)}
                >
                  Play playlist
                </Button>
              </div>
            </div>
            <StatusLine id="playlist-status" status={dialog.status} />
            <div
              id="playlist-tracks"
              className="track-list playlist-tracks"
              aria-live="polite"
            >
              {dialog.loading && !dialog.loadedAny ? (
                <SkeletonRows id="playlist-skeleton" count={6} />
              ) : (
                dialog.items.map((track, index) => (
                  <TrackRow
                    key={track.uri || `playlist-track-${index}`}
                    track={track}
                    options={{ hideQueue: false }}
                  />
                ))
              )}
            </div>
            <p
              id="playlist-empty"
              className="empty-state"
              hidden={!(dialog.loadedAny && dialog.items.length === 0)}
            >
              This playlist is empty.
            </p>
            <Button
              type="button"
              id="playlist-more"
              className="link-button playlist-more"
              hidden={!dialog.hasMore || dialog.loading || dialog.pageError}
              onClick={() => store.loadMorePlaylist()}
            >
              {dialog.loading && dialog.loadedAny ? "Loading\u2026" : "Load more"}
            </Button>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function LoginOverlay() {
  const store = useControl();
  const login = store.loginRequired;
  const overlayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (login && overlayRef.current && !overlayRef.current.contains(document.activeElement)) {
      overlayRef.current.focus();
    }
  }, [login]);

  return (
    <div
      ref={overlayRef}
      id="login-overlay"
      className="login-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Sign in to Spotify"
      tabIndex={-1}
      hidden={!login}
    >
      <div className="login-stack">
        {login ? <Onboarding inOverlay /> : null}
        <div id="login-panel" className="login-panel" hidden={!login}>
          <p className="login-title">Sign in to Spotify</p>
          <img
            id="login-qr"
            className="login-qr"
            alt="Spotify login QR code"
            src={store.loginQR.image || undefined}
            hidden={!store.loginQR.image}
          />
          <p id="login-qr-status" className="login-qr-status" aria-live="polite">
            {store.loginQR.status}
          </p>
          <a
            id="login-link"
            className="link-button login-link"
            href={store.loginQR.loginUrl || "#"}
            target="_blank"
            rel="noopener noreferrer"
            hidden={!store.loginQR.loginUrl}
          >
            Open Spotify login page
          </a>
          <Button
            type="button"
            id="login-retry"
            className="link-button"
            hidden={!store.loginQR.retryVisible}
            onClick={() => store.retryLoginQR()}
          >
            Retry
          </Button>
        </div>
      </div>
    </div>
  );
}

import { useState } from "react";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import { Play, X } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { Artwork } from "../components/Artwork";
import { PullRefreshIndicator } from "../components/PullRefreshIndicator";
import { StatusLine } from "../components/StatusLine";
import { SkeletonRows } from "../components/Skeleton";
import { TrackRow } from "../components/TrackRow";
import { usePullToRefresh } from "../hooks/usePullToRefresh";
import { refreshAwareStatus } from "../services/playback";

export function QueueView() {
  const store = useControl();
  const active = store.activeView === "queue" && !store.loginRequired;
  const pull = usePullToRefresh(store, "view-queue", "container", active);
  const [confirmClear, setConfirmClear] = useState(false);
  const cache = store.queueCache;
  const available = Boolean(cache && cache.available);
  const current = available ? cache?.current || null : null;
  const nextUp = available ? cache?.nextUp || [] : [];
  const queued = available ? cache?.queue || [] : [];
  const emptyVisible = available && !current && nextUp.length === 0 && queued.length === 0;

  return (
    <Dialog presentation="auto" open={store.activeView === "queue" && !store.loginRequired} onOpenChange={open => {
      if (!open) store.closeQueue();
    }}>
      <DialogBackdrop className="sheet-backdrop queue-backdrop" />
      <DialogContent id="view-queue" className="queue-view" data-view="queue" initialFocus="content">
        {active ? (
          <PullRefreshIndicator
            id="queue-pull-refresh"
            distance={pull.distance}
            refreshing={store.pullRefreshing}
          />
        ) : null}
        <div className="queue-heading">
          <DialogTitle>Play queue</DialogTitle>
          <DialogClose aria-label="Close queue"><X size={21} /></DialogClose>
        </div>
        <StatusLine id="queue-status" status={refreshAwareStatus(store.queueStatus, store.pullRefreshing)} />
        {store.queueInitialLoading ? (
          <SkeletonRows id="queue-skeleton" count={6} />
        ) : (
          <>
            <div className="section-head">
              <h2>Now playing</h2>
            </div>
            <div id="queue-current" className="queue-current">
              {current ? (
                <div className="queue-current-card is-active">
                  <span className="row-active-marker" aria-hidden="true" />
                  <Artwork url={current.image} kind="row" />
                  <div className="row-info">
                    <span className="row-title">{current.name || "Unknown track"}</span>
                    <span className="row-subtitle">{(current.artists || []).join(", ")}</span>
                  </div>
                  {current.uri ? (
                    <Button
                      type="button"
                      className="row-action row-play"
                      aria-label="Play"
                      title="Play"
                      onClick={() => void store.playURI(current.uri || "")}
                    >
                      <Play aria-hidden="true" size={17} fill="currentColor" strokeWidth={1.5} />
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <h3 className="subhead">Next up</h3>
            <div id="queue-next" className="track-list linenote-list">
              {nextUp.map((track, index) => (
                <TrackRow
                  key={track.uri || `queue-next-${index}`}
                  track={track}
                  options={{ hideQueue: true, showNumber: true, number: index + 1 }}
                />
              ))}
            </div>
            <div className="section-head">
              <h3 className="subhead">Queued</h3>
              {queued.length > 0 ? (
                confirmClear ? (
                  <span className="queue-clear-confirm">
                    <span>
                      Clear {queued.length} queued track{queued.length === 1 ? "" : "s"}?
                    </span>
                    <Button
                      type="button"
                      id="queue-clear-cancel"
                      className="link-button"
                      onClick={() => setConfirmClear(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      id="queue-clear-confirm"
                      className="link-button danger-link"
                      disabled={store.queueClearing}
                      onClick={() => {
                        setConfirmClear(false);
                        void store.clearQueue();
                      }}
                    >
                      Clear
                    </Button>
                  </span>
                ) : (
                  <Button
                    type="button"
                    id="queue-clear"
                    className="link-button"
                    disabled={store.queueClearing}
                    onClick={() => setConfirmClear(true)}
                  >
                    {store.queueClearing ? "Clearing\u2026" : "Clear queue"}
                  </Button>
                )
              ) : null}
            </div>
            <div id="queue-queued" className="track-list linenote-list">
              {queued.map((track, index) => (
                <TrackRow
                  key={`${track.uri || "queued"}-${index}`}
                  track={track}
                  options={{
                    queue: true,
                    showNumber: true,
                    number: nextUp.length + index + 1,
                  }}
                />
              ))}
            </div>
            <p id="queue-empty" className="empty-state" hidden={!emptyVisible}>
              The queue is empty.
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

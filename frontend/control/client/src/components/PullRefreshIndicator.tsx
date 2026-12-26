import { RefreshCw } from "lucide-react";
import { PULL_REFRESH_THRESHOLD } from "../hooks/usePullToRefresh";

interface PullRefreshIndicatorProps {
  id?: string;
  distance: number;
  refreshing: boolean;
}

/** Charcoal circle with the app accent: refresh icon while pulling, spinner while refreshing. */
export function PullRefreshIndicator({
  id = "pull-refresh",
  distance,
  refreshing,
}: PullRefreshIndicatorProps) {
  const visible = refreshing || distance > 0;
  const progress = Math.min(1, distance / PULL_REFRESH_THRESHOLD);
  const offset = refreshing ? PULL_REFRESH_THRESHOLD : distance;
  return (
    <div
      id={id}
      className="pull-refresh"
      data-state={refreshing ? "refreshing" : distance > 0 ? "pulling" : "idle"}
      aria-hidden={!visible}
      style={{
        opacity: visible ? 1 : 0,
        transform: `translate(-50%, ${Math.min(offset, 96) - 52}px) scale(${
          refreshing ? 1 : 0.85 + progress * 0.15
        })`,
      }}
    >
      {refreshing ? (
        <span className="pull-refresh-spinner" aria-hidden="true" />
      ) : (
        <RefreshCw
          className="pull-refresh-icon"
          aria-hidden="true"
          size={20}
          style={{ transform: `rotate(${progress * 180}deg)` }}
        />
      )}
    </div>
  );
}

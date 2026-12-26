import { useEffect, useState } from "react";
import { X } from "lucide-react";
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
import { WEBRTC_STATS_STALE_MS } from "../services/webrtc";
import type { ConnectionDetails, ConnectionMetric } from "../types";
import "../player.css";

interface ConnectionDetailsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function formatMetric(metric: ConnectionMetric, unit: "%" | "ms"): string {
  switch (metric.state) {
    case "value":
      if (metric.value === null) return "Unavailable";
      return unit === "%" ? `${metric.value.toFixed(1)}%` : `${Math.round(metric.value)} ms`;
    case "measuring":
      return "Measuring\u2026";
    case "stale":
      return "Stale";
    case "http":
      return "Not measured over HTTP";
    case "idle":
      return "No active stream";
    default:
      return "Unavailable";
  }
}

function statsStatusText(details: ConnectionDetails): string {
  const ageSeconds = details.statsAgeMs === null ? null : Math.round(details.statsAgeMs / 1000);
  switch (details.statsStatus) {
    case "http":
      return "WebRTC loss, jitter, buffer and concealment are not measured while HTTP is active.";
    case "idle":
      return "No active audio stream.";
    case "unavailable":
      return "Waiting for WebRTC statistics\u2026";
    case "stale":
      return ageSeconds !== null && details.statsAgeMs !== null && details.statsAgeMs >= 1000
        ? `Statistics are stale (last update ${ageSeconds}s ago).`
        : "Statistics are stale.";
    default:
      return details.statsAgeMs !== null && details.statsAgeMs < 1000
        ? "Updated just now \u00b7 rates cover about 10 s."
        : `Updated ${ageSeconds ?? 0}s ago \u00b7 rates cover about 10 s.`;
  }
}

function ConnectionDetailsBody() {
  const store = useControl();
  const details = store.connectionDetails;
  const [staleCheck, setStaleCheck] = useState(0);

  // While open, wake once when live statistics cross the stale threshold.
  // This is a local dialog render, not a store notify or app-wide ticker.
  useEffect(() => {
    if (details.statsStatus !== "live") return;
    const remaining = Math.max(
      50,
      WEBRTC_STATS_STALE_MS + 50 - (details.statsAgeMs ?? 0),
    );
    const timer = setTimeout(() => setStaleCheck((value) => value + 1), remaining);
    return () => clearTimeout(timer);
  }, [details.statsStatus, details.statsAgeMs, staleCheck]);

  return (
    <>
      <div className="connection-head">
        <DialogTitle id="connection-details-title" className="connection-title">
          Connection details
        </DialogTitle>
        <DialogClose
          id="connection-details-close"
          className="connection-close"
          aria-label="Close connection details"
        >
          <X aria-hidden="true" size={18} />
        </DialogClose>
      </div>
      <DialogDescription id="connection-summary" className="connection-summary">
        {details.summary}
      </DialogDescription>

      <dl className="connection-facts">
        <div>
          <dt>Preference</dt>
          <dd id="connection-preference">{details.preferenceLabel}</dd>
        </div>
        <div>
          <dt>Active transport</dt>
          <dd id="connection-transport" data-state={details.transportState}>
            {details.transportLabel}
          </dd>
        </div>
      </dl>

      <dl className="connection-metrics" aria-label="Live connection metrics">
        <div>
          <dt>Packet loss</dt>
          <dd id="connection-loss" data-state={details.loss.state}>
            {formatMetric(details.loss, "%")}
          </dd>
        </div>
        <div>
          <dt>Jitter</dt>
          <dd id="connection-jitter" data-state={details.jitter.state}>
            {formatMetric(details.jitter, "ms")}
          </dd>
        </div>
        <div>
          <dt>Buffer</dt>
          <dd id="connection-buffer" data-state={details.buffer.state}>
            {formatMetric(details.buffer, "ms")}
          </dd>
        </div>
        <div>
          <dt>Concealment</dt>
          <dd id="connection-concealment" data-state={details.concealment.state}>
            {formatMetric(details.concealment, "%")}
          </dd>
        </div>
      </dl>
      <p id="connection-stats-status" className="connection-stats-status" aria-live="polite">
        {statsStatusText(details)}
      </p>

      {details.canSwitchToHttp ? (
        <div className="connection-actions">
          <Button
            type="button"
            id="connection-switch-http"
            className="connection-switch"
            onClick={() => void store.setTransportPreference("http")}
          >
            Switch to HTTP
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function ConnectionDetailsDialog({ open, onOpenChange }: ConnectionDetailsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="connection-backdrop" />
      <DialogContent
        id="connection-details-dialog"
        className="connection-dialog"
        initialFocus="content"
        finalFocus="#player-menu"
      >
        {open ? <ConnectionDetailsBody /> : null}
      </DialogContent>
    </Dialog>
  );
}

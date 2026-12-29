import { useEffect, useState } from "react";
import { ChevronLeft, Monitor, RefreshCw } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { RangeSlider } from "../components/RangeSlider";
import { healthSummary } from "../services/playback";
import { formatVersionLabel, updateCommandDetails, updateStatusText } from "../services/updates";
import type { RepeatMode, StreamInfo, TransportPreference } from "../types";

const REPEAT_CHOICES: Array<{ mode: RepeatMode; label: string }> = [
  { mode: "none", label: "Off" },
  { mode: "context", label: "All" },
  { mode: "track", label: "One" },
];

const TRANSPORT_CHOICES: Array<{ mode: TransportPreference; label: string }> = [
  { mode: "auto", label: "Auto" },
  { mode: "http", label: "HTTP only" },
  { mode: "webrtc", label: "WebRTC" },
];

function streamSettingsText(stream: StreamInfo | null): string {
  if (!stream) return "Stream information unavailable.";
  const container = stream.container || "ogg";
  const codec = stream.codec || "opus";
  const bitrate = stream.bitrateKbps || 128;
  const rate = stream.sampleRate ? `${Math.round(stream.sampleRate / 1000)} kHz` : "48 kHz";
  const channels =
    stream.channels === 2 ? "Stereo" : stream.channels === 1 ? "Mono" : `${stream.channels || 2} channels`;
  return `${container}/${codec} \u00b7 ${bitrate} kbps \u00b7 ${rate} \u00b7 ${channels}`;
}

function formatSessionTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString();
}

export function SettingsView() {
  const store = useControl();
  const [localVolume, setLocalVolume] = useState(() => store.getLocalVolume());
  const [hardwareOnly, setHardwareOnly] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const blocked = store.desktopLifecycleBlocked();
  const state = store.state;
  const caps = (state && state.capabilities) || {};
  const stream = state?.stream || null;
  const repeatDisabled = store.pending || store.transportDisabled || !caps.repeat;
  const serverOrigin = typeof location !== "undefined" ? location.origin : "";
  const lifecycleError = (state && state.lifecycle && state.lifecycle.error) || "";
  const serverVersion = store.health?.version || store.menuVersion.replace(/^v/, "");
  const serverVersionDisplay = formatVersionLabel(serverVersion) || "Not reported";
  const updateStatusMessage = store.updateUnsupported
    ? "Update checks are not available on this server."
    : updateStatusText(store.updateStatus, store.updateBusy && !store.updateStatus, store.updateError);
  const updateDetails = updateCommandDetails(store.updateStatus);

  useEffect(() => {
    const supported = store.applyLocalVolume(localVolume);
    setHardwareOnly(!supported);
  }, [store, localVolume]);

  useEffect(() => {
    if (store.contentView !== "settings") return;
    void store.checkHealth();
    // Re-enter Settings can retry a previous transient WebRTC status failure,
    // but a 401/expired session and permanent unsupported responses do not loop.
    void store.loadWebRtcStatus(store.webrtcStatusRetryable);
    if (store.isPrimarySession) void store.loadSessions(true);
    void store.loadUpdateStatus();
    void store.loadInstallStatus();
  }, [store, store.contentView, store.isPrimarySession]);

  return (
    <section
      id="view-settings"
      className="view settings-view"
      data-view="settings"
      aria-label="Settings"
      hidden={store.contentView !== "settings"}
    >
      <Button
        type="button"
        id="settings-back"
        className="back-button"
        onClick={() => store.backFromSettings()}
      >
        <ChevronLeft aria-hidden="true" size={20} />
        Back
      </Button>

      <div className="settings-group">
        <div className="section-head">
          <h2>Listening on this device</h2>
        </div>
        <div className="local-volume-row" hidden={hardwareOnly}>
          <label htmlFor="local-volume" className="volume-label">
            Local volume
          </label>
          <RangeSlider
            id="local-volume"
            ariaLabel="Local volume"
            value={localVolume}
            min={0}
            max={100}
            step={1}
            format={(value) => `${Math.round(value)}%`}
            onValueChange={(value) => setLocalVolume(Math.round(value))}
            onValueCommit={(value) => setLocalVolume(Math.round(value))}
            className="volume"
          />
          <output htmlFor="local-volume" className="volume-value" id="local-level">
            {localVolume}%
          </output>
        </div>
        <p className="hint" id="local-hint">
          {hardwareOnly
            ? "Use your device volume buttons to adjust local audio."
            : "Only affects this browser. Adjust Spotify volume in Now Playing."}
        </p>
      </div>

      <div className="settings-group" id="settings-playback">
        <div className="section-head">
          <h2>Playback</h2>
        </div>
        <p className="settings-intro" id="settings-stream">
          {streamSettingsText(stream)}
        </p>
        <div className="settings-section">
          <span className="settings-label" id="repeat-label">
            Repeat preference
          </span>
          <div className="settings-segmented" role="group" aria-labelledby="repeat-label">
            {REPEAT_CHOICES.map((choice) => (
              <button
                key={choice.mode}
                type="button"
                id={`repeat-${choice.mode}`}
                className={`settings-segment ${store.repeatMode === choice.mode ? "active" : ""}`.trim()}
                aria-pressed={store.repeatMode === choice.mode}
                disabled={repeatDisabled}
                onClick={() => void store.setRepeat(choice.mode)}
              >
                {choice.label}
              </button>
            ))}
          </div>
          <p className="hint" id="repeat-hint">
            {caps.repeat
              ? "Repeat cycles through off, all and one from the player too."
              : "Repeat is not available from this server."}
          </p>
        </div>
        <div className="settings-section" id="settings-transport-preference">
          <span className="settings-label" id="transport-label">
            Playback transport
          </span>
          <div className="settings-segmented" role="group" aria-labelledby="transport-label">
            {TRANSPORT_CHOICES.map((choice) => {
              const selected = store.transportPreference === choice.mode;
              const unavailable = choice.mode === "webrtc" && (!store.webrtcAvailable || store.webrtcStatusBusy);
              return (
                <button
                  key={choice.mode}
                  type="button"
                  id={`transport-${choice.mode}`}
                  className={`settings-segment ${selected ? "active" : ""}`.trim()}
                  aria-pressed={selected}
                  disabled={unavailable}
                  onClick={() => void store.setTransportPreference(choice.mode)}
                >
                  {choice.label}
                </button>
              );
            })}
          </div>
          <p className="hint" id="transport-hint">
            {store.webrtcAvailabilityText}
          </p>
          {store.webrtcStatusRetryable ? (
            <Button
              type="button"
              id="webrtc-retry"
              className="link-button"
              disabled={store.webrtcStatusBusy}
              onClick={() => void store.loadWebRtcStatus(true)}
            >
              {store.webrtcStatusBusy ? "Retrying\u2026" : "Retry"}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="settings-group">
        <div className="section-head">
          <h2>Spotify desktop</h2>
        </div>
        <p className="settings-intro">
          This temporary session gives you full access to the signed-in Spotify desktop. Open
          Marketplace there to manage extensions.
        </p>
        {store.canUseDesktop ? (
          <>
            <div className="settings-section desktop-card">
              <div className="desktop-card-text">
                <p>
                  Only install extensions you trust. They can access your Spotify session and may
                  interrupt playback.
                </p>
              </div>
              <Button
                type="button"
                id="desktop-open"
                className="desktop-open-button"
                disabled={blocked}
                onClick={() => store.openDesktop()}
              >
                <Monitor aria-hidden="true" size={17} />
                Manage Extensions
              </Button>
            </div>
            <p id="desktop-note" className="hint" hidden={!blocked}>
              {blocked ? "Start Spotify from the player first; the desktop view needs the running client." : ""}
            </p>
          </>
        ) : (
          <div className="settings-section desktop-card" id="desktop-paired-unavailable">
            <p className="hint">
              The temporary Spotify desktop and Marketplace are available only in the primary control
              session, not from a paired device credential.
            </p>
          </div>
        )}
      </div>

      {store.isPrimarySession ? (
        <div className="settings-group" id="settings-devices">
          <div className="section-head">
            <h2>Devices &amp; sessions</h2>
          </div>
          <p className="settings-intro">
            Pairing an Android device creates a separate revocable playback credential. Revoking a
            session signs that device out immediately.
          </p>
          <div className="settings-section devices-card">
            <div className="devices-actions">
              <Button
                type="button"
                id="settings-pair-android"
                className="desktop-open-button"
                onClick={() => store.openPairing()}
              >
                Pair Android
              </Button>
              <Button
                type="button"
                id="settings-refresh-sessions"
                className="settings-secondary"
                disabled={store.sessionsBusy}
                onClick={() => void store.loadSessions(true)}
              >
                {store.sessionsBusy ? "Refreshing\u2026" : "Refresh"}
              </Button>
            </div>
            {store.sessionsError ? (
              <p id="settings-sessions-error" className="settings-error" role="alert">
                {store.sessionsError}
              </p>
            ) : null}
            {store.sessions.length === 0 && !store.sessionsBusy ? (
              <p className="hint" id="settings-sessions-empty">
                No active sessions reported.
              </p>
            ) : null}
            <ul className="session-list" id="settings-session-list">
              {store.sessions.map((session, index) => (
                <li key={session.id || `session-${index}`} className="session-row" id={`session-row-${index}`}>
                  <div className="session-info">
                    <strong>{session.label || (session.role === "paired" ? "Paired device" : "Browser session")}</strong>
                    <span>
                      {session.role === "paired"
                        ? "Paired \u00b7 playback only"
                        : "Primary \u00b7 full control"}
                    </span>
                    <span>
                      {session.current
                        ? "This session"
                        : session.expiresAt
                          ? `Expires ${formatSessionTime(session.expiresAt)}`
                          : ""}
                    </span>
                  </div>
                  {session.current ? (
                    <span className="session-current" id={`session-current-${index}`}>
                      Current
                    </span>
                  ) : (
                    <Button
                      type="button"
                      id={`session-revoke-${index}`}
                      className="settings-danger session-revoke"
                      aria-label={`Revoke ${session.label || session.role} session`}
                      disabled={store.sessionsBusy}
                      onClick={() => void store.revokeSession(session.id)}
                    >
                      Revoke
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      <div className="settings-group" id="settings-server">
        <div className="section-head">
          <h2>Server &amp; connection</h2>
        </div>
        <dl className="settings-facts">
          <div>
            <dt>Server</dt>
            <dd id="settings-server-origin">{serverOrigin}</dd>
          </div>
          <div>
            <dt>Connection</dt>
            <dd id="settings-connection">{store.connectionText}</dd>
          </div>
          <div>
            <dt>Live updates</dt>
            <dd id="settings-live">{store.liveUpdatesText}</dd>
          </div>
          <div>
            <dt>Listener lease</dt>
            <dd id="settings-lease">{store.listenerLeaseText}</dd>
          </div>
          <div>
            <dt>Transport</dt>
            <dd id="settings-transport">{store.activeTransportLabel}</dd>
          </div>
          <div>
            <dt>Latency</dt>
            <dd id="settings-latency">{store.transportLatencyText}</dd>
          </div>
          {lifecycleError ? (
            <div>
              <dt>Error</dt>
              <dd id="settings-lifecycle-error" className="settings-error">
                {lifecycleError}
              </dd>
            </div>
          ) : null}
        </dl>
        <div className="health-row">
          <Button
            type="button"
            id="health-check"
            className="desktop-open-button"
            disabled={store.healthBusy}
            onClick={() => void store.checkHealth()}
          >
            <RefreshCw aria-hidden="true" size={16} />
            {store.healthBusy ? "Checking\u2026" : "Check health"}
          </Button>
          <p id="health-result" className="hint" aria-live="polite">
            {healthSummary(store.health, store.healthError, store.healthBusy)}
          </p>
        </div>
      </div>

      <div className="settings-group" id="settings-updates">
        <div className="section-head">
          <h2>Updates</h2>
        </div>
        <dl className="settings-facts">
          <div>
            <dt>Server version</dt>
            <dd id="settings-server-version">{serverVersionDisplay}</dd>
          </div>
          {store.updateStatus?.latestVersion ? (
            <div>
              <dt>Latest release</dt>
              <dd id="settings-latest-version">
                {formatVersionLabel(store.updateStatus.latestVersion)}
              </dd>
            </div>
          ) : null}
        </dl>
        <p className="settings-intro" id="settings-update-status" role="status" aria-live="polite">
          {updateStatusMessage}
        </p>
        {store.updateNotice ? (
          <p className="hint" id="settings-update-notice" role="status" aria-live="polite">
            {store.updateNotice}
          </p>
        ) : null}
        <div className="health-row">
          {!store.updateUnsupported ? (
            <Button
              type="button"
              id="settings-update-check"
              className="desktop-open-button"
              disabled={store.updateBusy || store.updateStatus?.state === "disabled"}
              onClick={() => void store.checkForUpdates()}
            >
              <RefreshCw aria-hidden="true" size={16} />
              {store.updateBusy ? "Checking\u2026" : "Check for updates"}
            </Button>
          ) : null}
          {store.updateStatus && store.updateStatus.state !== "disabled" ? (
            <Button
              type="button"
              id="settings-update-details"
              className="settings-secondary"
              onClick={() => store.openUpdateDialog()}
            >
              {store.updateAvailable ? "View update" : "Update instructions"}
            </Button>
          ) : null}
        </div>
        {store.updateStatus && store.updateStatus.state !== "disabled" ? (
          <p className="hint" id="settings-update-method">
            {updateDetails.method === "source-checkout"
              ? "Source checkout builds update with git pull and a local rebuild."
              : "Release Compose files update by pulling the latest images."}
          </p>
        ) : null}
      </div>

      <div className="settings-group" id="settings-account">
        <div className="section-head">
          <h2>Account</h2>
        </div>
        <p className="settings-intro" id="settings-account-text">
          Signed in to the {store.isPairedSession ? "paired device" : "primary control"} session
          {store.sessionInfo?.label ? ` (${store.sessionInfo.label})` : ""} at {serverOrigin}. The
          control token is never stored in this browser.
        </p>
        {confirmSignOut ? (
          <div id="signout-confirm" className="signout-confirm" role="alertdialog" aria-label="Sign out?">
            <p>Sign out? Playback on this device will stop and the listener lease will be released.</p>
            <div className="signout-actions">
              <Button
                type="button"
                id="signout-cancel"
                className="settings-secondary"
                onClick={() => setConfirmSignOut(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                id="signout-confirm-button"
                className="settings-danger"
                onClick={() => void store.signOut()}
              >
                Sign out
              </Button>
            </div>
          </div>
        ) : (
          <ViewSignOutButton onClick={() => setConfirmSignOut(true)} />
        )}
      </div>

      <div className="settings-group" id="settings-about">
        <div className="section-head">
          <h2>About</h2>
        </div>
        <p className="settings-intro" id="settings-version">
          Remote Audio web client
          {serverVersion ? ` \u00b7 server ${formatVersionLabel(serverVersion)}` : ""}
        </p>
        <p className="hint">
          Updates are installed outside this browser. Update checks only read the public
          GitHub release and never install anything automatically.
        </p>
        <Button
          type="button"
          id="settings-show-onboarding"
          className="settings-secondary"
          onClick={() => {
            store.showOnboarding();
            store.showView("home");
          }}
        >
          Show setup guide
        </Button>
      </div>
    </section>
  );
}

function ViewSignOutButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" id="settings-signout" className="settings-danger" onClick={onClick}>
      Sign out
    </Button>
  );
}

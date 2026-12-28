import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { useControl } from "../ControlContext";
import {
  copyText,
  formatVersionLabel,
  updateAvailable,
  updateCommandDetails,
  updateStatusText,
} from "../services/updates";

export function UpdateDialog() {
  const store = useControl();
  const status = store.updateStatus;
  const [copyState, setCopyState] = useState<"" | "copied" | "failed">("");
  const open = store.updateDialogOpen;
  const details = updateCommandDetails(status);
  const isAvailable = updateAvailable(status);
  const statusText = updateStatusText(status, store.updateBusy, store.updateError);

  const releaseUrl =
    status?.latestVersion && status.releaseUrl ===
      `https://github.com/StDensity/audio-share/releases/tag/${status.latestVersion}`
      ? status.releaseUrl
      : "";
  const apkUrl =
    status?.latestVersion &&
    status.apkName === `Audio-Share-${status.latestVersion}.apk` &&
    status.apkUrl ===
      `https://github.com/StDensity/audio-share/releases/download/${status.latestVersion}/${status.apkName}`
      ? status.apkUrl
      : "";

  useEffect(() => {
    if (!open) setCopyState("");
  }, [open]);

  const handleCopy = async () => {
    const ok = await copyText(details.command);
    setCopyState(ok ? "copied" : "failed");
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) store.closeUpdateDialog();
      }}
    >
      <DialogBackdrop className="takeover-backdrop" />
      <DialogContent
        id="update-dialog"
        className="update-dialog"
        initialFocus="#update-dialog-close"
        finalFocus="#settings-update-details"
      >
        <div className="update-panel">
          <DialogTitle id="update-dialog-title" className="login-title">
            {isAvailable ? "Server update available" : "Update instructions"}
          </DialogTitle>
          <DialogDescription id="update-dialog-status" className="takeover-text">
            {statusText}
          </DialogDescription>

          {status?.currentVersion || status?.latestVersion ? (
            <dl className="settings-facts update-facts">
              {status?.currentVersion ? (
                <div>
                  <dt>Server version</dt>
                  <dd id="update-current-version">{formatVersionLabel(status.currentVersion)}</dd>
                </div>
              ) : null}
              {status?.latestVersion ? (
                <div>
                  <dt>Latest release</dt>
                  <dd id="update-latest-version">{formatVersionLabel(status.latestVersion)}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}

          {releaseUrl || (apkUrl && status?.apkName) ? (
            <div className="update-links">
              {releaseUrl ? (
                <a
                  id="update-release-notes"
                  className="update-link"
                  href={releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Release notes
                </a>
              ) : null}
              {apkUrl && status?.apkName ? (
                <a
                  id="update-apk"
                  className="update-link"
                  href={apkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Download {status.apkName}
                </a>
              ) : null}
            </div>
          ) : null}

          <div className="update-command">
            <p className="settings-label" id="update-command-label">
              Update command <span className="update-command-method">({details.label})</span>
            </p>
            <pre className="update-command-code">
              <code id="update-command-text">{details.command}</code>
            </pre>
            <Button
              type="button"
              id="update-copy-command"
              className="settings-secondary"
              onClick={() => void handleCopy()}
            >
              {copyState === "copied" ? "Copied" : "Copy command"}
            </Button>
            <p id="update-copy-status" className="visually-hidden" role="status" aria-live="polite">
              {copyState === "copied"
                ? "Command copied to clipboard."
                : copyState === "failed"
                  ? "Could not copy command."
                  : ""}
            </p>
            <p id="update-command-hint" className="hint">
              {details.hint}
            </p>
          </div>

          <div className="takeover-actions">
            <Button
              type="button"
              id="update-dialog-close"
              className="settings-secondary"
              onClick={() => store.closeUpdateDialog()}
            >
              Close
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

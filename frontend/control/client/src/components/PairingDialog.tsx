import { useEffect, useMemo, useState } from "react";
import { Check, Copy, X } from "lucide-react";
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
import { formatPairingCode, pairingHost, pairingQrDataUrl } from "../services/qr";

export function PairingDialog() {
  const store = useControl();
  const pairing = store.pairing;
  const grant = pairing.grant;
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");

  useEffect(() => {
    if (!pairing.open) {
      setCopied(false);
      setCopyError("");
    }
  }, [pairing.open]);

  const payload = grant?.payload || "";
  const qrDataUrl = useMemo(() => {
    if (!payload) return "";
    try {
      return pairingQrDataUrl(payload);
    } catch {
      return "";
    }
  }, [payload]);

  const host = grant ? pairingHost(grant.origin) : "";
  const formattedCode = grant ? formatPairingCode(grant.grant) : "";
  const expiresMs = grant ? Date.parse(grant.expiresAt) : NaN;
  const remainingSeconds = Number.isFinite(expiresMs)
    ? Math.max(0, Math.ceil((expiresMs - Date.now()) / 1000))
    : 0;

  const copyCode = async () => {
    if (!formattedCode) return;
    setCopyError("");
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        setCopied(false);
        setCopyError("Clipboard unavailable. Select the code to copy it.");
        return;
      }
      await navigator.clipboard.writeText(formattedCode);
      setCopied(true);
    } catch {
      setCopied(false);
      setCopyError("Could not copy. Select the code to copy it.");
    }
  };

  const statusText = (() => {
    if (pairing.status === "creating") return "Creating a one-time pairing code\u2026";
    if (pairing.status === "pending") {
      return remainingSeconds > 0
        ? `Waiting for Android\u2026 Code expires in ${remainingSeconds}s.`
        : "Waiting for Android\u2026 Code is expiring.";
    }
    if (pairing.status === "exchanged") {
      const label = pairing.pairedSession?.label || "Android device";
      return `${label} connected.`;
    }
    if (pairing.status === "expired") return "This pairing code expired. Create a new code.";
    if (pairing.status === "error") return pairing.error || "Could not create a pairing code.";
    return "";
  })();

  return (
    <Dialog
      open={pairing.open}
      onOpenChange={(open) => {
        if (!open) store.closePairing();
      }}
    >
      <DialogBackdrop className="pairing-backdrop" />
      <DialogContent
        id="pairing-dialog"
        className="pairing-dialog"
        initialFocus="content"
      >
        <div className="pairing-head">
          <div>
            <DialogTitle id="pairing-title" className="pairing-title">
              Connect Android
            </DialogTitle>
            <DialogDescription className="pairing-description">
              Scan this one-time QR code in the Remote Audio Android app. The code works once and
              expires shortly. The app shows the HTTPS host before pairing.
            </DialogDescription>
          </div>
          <DialogClose
            id="pairing-close"
            className="icon-button pairing-close"
            aria-label="Close pairing"
          >
            <X aria-hidden="true" size={18} />
          </DialogClose>
        </div>

        <p id="pairing-status" className="pairing-status" role="status" aria-live="polite">
          {statusText}
        </p>

        {pairing.status === "pending" && grant ? (
          <>
            {qrDataUrl ? (
              <img
                id="pairing-qr"
                className="pairing-qr"
                src={qrDataUrl}
                alt={`Pairing QR code for ${host}`}
              />
            ) : (
              <p className="pairing-error" role="alert">
                The QR code could not be rendered locally. Use the manual pairing code below.
              </p>
            )}
            <dl className="pairing-facts">
              <div>
                <dt>Server</dt>
                <dd id="pairing-origin">{grant.origin}</dd>
              </div>
              <div>
                <dt>Host to confirm</dt>
                <dd id="pairing-host">{host}</dd>
              </div>
            </dl>
            <div className="pairing-manual">
              <label htmlFor="pairing-code" className="pairing-label">
                Manual pairing code
              </label>
              <div className="pairing-code-row">
                <input
                  id="pairing-code"
                  className="pairing-code"
                  readOnly
                  value={formattedCode}
                  aria-label="Manual pairing code"
                  data-agent-secret
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  type="button"
                  id="pairing-copy"
                  className="pairing-copy"
                  onClick={() => void copyCode()}
                >
                  {copied ? (
                    <Check aria-hidden="true" size={15} />
                  ) : (
                    <Copy aria-hidden="true" size={15} />
                  )}
                  {copied ? "Copied" : "Copy"}
                </Button>
              </div>
              <p className="hint">
                In the Android app, choose Enter pairing code manually, enter {grant.origin}, and
                paste this code. Spaces and dashes are optional.
              </p>
              {copyError ? (
                <p id="pairing-copy-error" className="pairing-error" role="alert">
                  {copyError}
                </p>
              ) : null}
            </div>
            <div className="pairing-actions">
              <Button
                type="button"
                id="pairing-new"
                className="pairing-secondary"
                onClick={() => {
                  setCopied(false);
                  setCopyError("");
                  store.retryPairingGrant();
                }}
              >
                New code
              </Button>
              <DialogClose id="pairing-done" className="pairing-primary">
                Done
              </DialogClose>
            </div>
          </>
        ) : null}

        {pairing.status === "creating" ? (
          <div className="pairing-actions">
            <DialogClose id="pairing-cancel" className="pairing-secondary">
              Cancel
            </DialogClose>
          </div>
        ) : null}

        {pairing.status === "exchanged" ? (
          <div className="pairing-exchanged" id="pairing-exchanged">
            <span className="pairing-check" aria-hidden="true">
              <Check size={18} />
            </span>
            <p>{statusText}</p>
            <DialogClose id="pairing-done" className="pairing-primary">
              Done
            </DialogClose>
          </div>
        ) : null}

        {pairing.status === "expired" || pairing.status === "error" ? (
          <div className="pairing-actions">
            <DialogClose id="pairing-cancel" className="pairing-secondary">
              Close
            </DialogClose>
            <Button
              type="button"
              id="pairing-new"
              className="pairing-primary"
              onClick={() => {
                setCopied(false);
                setCopyError("");
                store.retryPairingGrant();
              }}
            >
              New code
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

import qrcode from "qrcode-generator";

/**
 * Render a pairing payload as a local image data URL. The payload contains the
 * short-lived grant and never leaves this browser to an external QR service.
 */
export function pairingQrDataUrl(payload: string): string {
  if (typeof payload !== "string" || payload.length === 0 || payload.length > 2048) {
    throw new Error("invalid pairing payload");
  }
  const qr = qrcode(0, "M");
  qr.addData(payload, "Byte");
  qr.make();
  return qr.createDataURL(4, 4);
}

/** Group a 32-character base32 pairing code into readable blocks. */
export function formatPairingCode(grant: string): string {
  const normalized = String(grant || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, "");
  if (!normalized) return "";
  const parts: string[] = [];
  for (let i = 0; i < normalized.length; i += 4) {
    parts.push(normalized.slice(i, i + 4));
  }
  return parts.join("-");
}

/** The host shown to the user before they scan the QR code. */
export function pairingHost(origin: string): string {
  try {
    const url = new URL(origin);
    return url.host || origin;
  } catch {
    return origin;
  }
}

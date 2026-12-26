import type { AlbumDetailData, DetailKind } from "../types";

export const ARTIST_URI_RE = /^spotify:artist:[A-Za-z0-9]+$/;
export const ALBUM_URI_RE = /^spotify:album:[A-Za-z0-9]+$/;

export function detailHashFor(kind: DetailKind, uri: string): string {
  const id = uri.slice(`spotify:${kind}:`.length);
  return `#${kind}/${id}`;
}

export function parseDetailHash(hash: string): { kind: DetailKind; uri: string } | null {
  const match = /^#(artist|album)\/([A-Za-z0-9]+)$/.exec(String(hash || "").trim());
  if (!match) return null;
  const kind = match[1] as DetailKind;
  return { kind, uri: `spotify:${kind}:${match[2]}` };
}

export function formatMonthlyListeners(value: unknown): string {
  const count = Number(value);
  if (!Number.isFinite(count) || count <= 0) return "";
  return `${Math.floor(count).toLocaleString("en-US")} monthly listener${Math.floor(count) === 1 ? "" : "s"}`;
}

export function albumTypeLabel(value: unknown): string {
  switch (String(value || "").trim().toUpperCase()) {
    case "ALBUM":
      return "Album";
    case "EP":
      return "EP";
    case "SINGLE":
      return "Single";
    case "COMPILATION":
      return "Compilation";
    case "AUDIOBOOK":
      return "Audiobook";
    default:
      return "";
  }
}

export function albumReleaseMeta(
  album: AlbumDetailData | undefined,
  total: number,
): string {
  const data = album || {};
  const parts: string[] = [];
  const type = albumTypeLabel(data.albumType);
  if (type) parts.push(type);
  const date = typeof data.releaseDate === "string" ? data.releaseDate.trim() : "";
  const year = Number.isFinite(Number(data.year)) && Number(data.year) > 0 ? Math.floor(Number(data.year)) : 0;
  if (date) parts.push(date);
  else if (year) parts.push(String(year));
  const count = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  if (count > 0) parts.push(`${count} track${count === 1 ? "" : "s"}`);
  return parts.join(" \u00b7 ");
}

export function unavailableDetailMessage(kind: DetailKind, reason?: string): string {
  const label = kind === "artist" ? "Artist" : "Album";
  const lower = kind === "artist" ? "artist" : "album";
  if (reason === "not_found") return `This ${lower} is not available on Spotify.`;
  if (reason === "unsupported") return `${label} details are unavailable on this Spotify client.`;
  return `${label} details are unavailable.`;
}

export function detailUnavailableCanRetry(reason?: string): boolean {
  return reason !== "not_found" && reason !== "unsupported";
}

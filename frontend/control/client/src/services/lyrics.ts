import type { LyricsLine, LyricsState } from "../types";

export const LYRICS_MAX_LINES = 500;
export const LYRICS_MAX_TEXT_CHARS = 300;
export const LYRICS_MAX_TIME_MS = 86_400_000;

const UNAVAILABLE_REASONS = new Set(["no_lyrics", "instrumental", "unsupported", "unavailable"]);

export interface ParsedLyrics {
  available: boolean;
  synced: boolean;
  lines: LyricsLine[];
  reason: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Strictly validate the control service's normalized lyrics response. Invalid,
 * oversized or wrong-track payloads are rejected instead of being rendered.
 */
export function parseLyricsResponse(raw: unknown, expectedUri: string): ParsedLyrics | null {
  const body = asRecord(raw);
  if (!body || body.uri !== expectedUri) return null;
  if (typeof body.available !== "boolean" || typeof body.synced !== "boolean") return null;
  if (!Array.isArray(body.lines)) return null;

  if (!body.available) {
    if (body.synced || body.lines.length !== 0) return null;
    const reason = typeof body.reason === "string" && UNAVAILABLE_REASONS.has(body.reason)
      ? body.reason
      : "unavailable";
    return { available: false, synced: false, lines: [], reason };
  }

  if (body.lines.length === 0 || body.lines.length > LYRICS_MAX_LINES) return null;
  const synced = body.synced;
  const lines: LyricsLine[] = [];
  let lastTime = -1;
  let hasText = false;
  for (const entry of body.lines) {
    const line = asRecord(entry);
    if (!line) return null;
    const rawTime = line.startTimeMs;
    const rawText = line.text;
    if (typeof rawTime !== "number" || !Number.isInteger(rawTime) || rawTime < 0 || rawTime > LYRICS_MAX_TIME_MS) {
      return null;
    }
    if (typeof rawText !== "string" || Array.from(rawText).length > LYRICS_MAX_TEXT_CHARS) return null;
    const text = rawText.trim();
    if (synced) {
      if (rawTime < lastTime) return null;
      lastTime = rawTime;
      if (!text) continue;
    }
    if (text) hasText = true;
    lines.push({ startTimeMs: synced ? rawTime : 0, text });
  }
  if (!hasText || lines.length === 0 || lines.length > LYRICS_MAX_LINES) return null;
  return { available: true, synced, lines, reason: "" };
}

export function activeLyricIndex(lines: readonly LyricsLine[], positionMs: number): number {
  if (!lines.length || !Number.isFinite(positionMs)) return -1;
  let low = 0;
  let high = lines.length - 1;
  let active = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid].startTimeMs <= positionMs) {
      active = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return active;
}

export function lyricsUnavailableMessage(reason: string): string {
  switch (reason) {
    case "no_track":
      return "Nothing is playing right now.";
    case "no_uri":
      return "This track has no Spotify track ID.";
    case "no_lyrics":
      return "No lyrics available from Spotify for this track.";
    case "instrumental":
      return "Instrumental track \u2014 no lyrics.";
    case "unsupported":
      return "Lyrics aren't available from Spotify for this track.";
    default:
      return "Lyrics aren't available for this track.";
  }
}

export function lyricsFailedMessage(reason: string): string {
  switch (reason) {
    case "rate_limited":
      return "Lyrics are temporarily unavailable. Try again shortly.";
    case "timeout":
      return "Lyrics took too long to load.";
    default:
      return "Lyrics couldn't be loaded.";
  }
}

export function lyricsStateMessage(state: LyricsState): string {
  return state.status === "failed"
    ? lyricsFailedMessage(state.reason)
    : lyricsUnavailableMessage(state.reason);
}

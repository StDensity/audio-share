export interface ArtworkPalette {
  /** Upper dark panel surface derived from the artwork. */
  top: string;
  /** Lower dark panel surface derived from the artwork. */
  bottom: string;
  /** Upper decorative glow color. */
  glow: string;
  /** Lower decorative glow color. */
  glowLow: string;
  /** Accent readable against both panel surfaces. */
  accent: string;
  /** Hover/focus accent with stronger separation from its foreground. */
  accentStrong: string;
  /** Foreground with strong contrast on the accent surface. */
  onAccent: string;
  /** Primary ink on the dark panel. */
  ink: string;
  /** Secondary ink on the dark panel. */
  muted: string;
  /** True when the palette came from the dark/lime fallback. */
  fallback: boolean;
}

export const FALLBACK_GLOW = "#646568";

/** Charcoal/lime theme used when artwork is missing, unsafe to sample, or CORS-blocked. */
export const FALLBACK_PALETTE: ArtworkPalette = {
  top: "#303133",
  bottom: "#1b1d1e",
  glow: FALLBACK_GLOW,
  glowLow: FALLBACK_GLOW,
  accent: "#d8f36a",
  accentStrong: "#e6ff8a",
  onAccent: "#171a06",
  ink: "#f4f5ef",
  muted: "#a5a8a3",
  fallback: true,
};

const PANEL_INK = FALLBACK_PALETTE.ink;
const PANEL_MUTED = FALLBACK_PALETTE.muted;
const MAX_CACHE = 128;
const SAMPLE_SIZE = 24;
const LOAD_TIMEOUT_MS = 8000;

const paletteCache = new Map<string, ArtworkPalette>();
const palettePending = new Map<string, Promise<ArtworkPalette>>();

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 1) + 1) % 1;
  const hueToRgb = (p: number, q: number, t: number): number => {
    let value = t;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const red = Math.round(hueToRgb(p, q, hue + 1 / 3) * 255);
  const green = Math.round(hueToRgb(p, q, hue) * 255);
  const blue = Math.round(hueToRgb(p, q, hue - 1 / 3) * 255);
  return `#${[red, green, blue]
    .map((channel) => clamp(channel, 0, 255).toString(16).padStart(2, "0"))
    .join("")}`;
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseHexColor(value: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value || "").trim());
  if (!match) return null;
  const hex = match[1].length === 3
    ? match[1].split("").map((part) => part + part).join("")
    : match[1];
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: string): number {
  const rgb = parseHexColor(color);
  if (!rgb) return 0;
  return (
    0.2126 * channelLuminance(rgb.r) +
    0.7152 * channelLuminance(rgb.g) +
    0.0722 * channelLuminance(rgb.b)
  );
}

/** WCAG contrast ratio between two hex colors, from 1 to 21. */
export function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

interface ColorSample {
  hue: number;
  saturation: number;
  lightness: number;
  red: number;
  green: number;
  blue: number;
}

function sampleRegion(pixels: ArrayLike<number>, start: number, end: number): ColorSample | null {
  let red = 0;
  let green = 0;
  let blue = 0;
  let total = 0;
  for (let index = Math.max(0, start); index + 3 < Math.min(pixels.length, end); index += 4) {
    const alpha = pixels[index + 3] / 255;
    if (alpha < 0.15) continue;
    const r = pixels[index];
    const g = pixels[index + 1];
    const b = pixels[index + 2];
    const luma = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
    // Down-weight pure black/white borders so the cover's color carries the palette.
    if (luma < 0.045 || luma >= 0.95) continue;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    const weight = alpha * (0.08 + chroma / 120);
    red += r * weight;
    green += g * weight;
    blue += b * weight;
    total += weight;
  }
  if (total <= 0) return null;

  const r = red / total / 255;
  const g = green / total / 255;
  const b = blue / total / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  let hue = 0;
  let saturation = 0;
  if (max !== min) {
    const delta = max - min;
    saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    if (max === r) hue = (g - b) / delta + (g < b ? 6 : 0);
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue /= 6;
  }
  return { hue, saturation, lightness, red: r, green: g, blue: b };
}

function mutedGlow(sample: ColorSample | null): string {
  if (!sample || sample.saturation < 0.06) return FALLBACK_GLOW;
  const mutedSaturation = Math.min(sample.saturation * 0.72, 0.5);
  const mutedLightness = clamp(sample.lightness, 0.39, 0.59);
  return hslToHex(sample.hue, mutedSaturation, mutedLightness);
}

/** Convert sampled RGBA pixels into a muted, mid-lightness glow color. */
export function glowColorFromPixels(pixels: ArrayLike<number>): string {
  return mutedGlow(sampleRegion(pixels, 0, pixels.length));
}

function darkPanelColor(sample: ColorSample, saturationScale: number, maxSaturation: number, targetLightness: number): string {
  const hue = sample.hue;
  const saturation = sample.saturation < 0.04
    ? 0
    : clamp(sample.saturation * saturationScale, 0.08, maxSaturation);
  let lightness = targetLightness;
  let color = hslToHex(hue, saturation, lightness);
  // Keep both player text tokens comfortably readable on the tinted panel.
  while (lightness > 0.07 && (contrastRatio(PANEL_MUTED, color) < 4.5 || contrastRatio(PANEL_INK, color) < 7)) {
    lightness = Math.max(0.07, lightness - 0.01);
    color = hslToHex(hue, saturation, lightness);
  }
  return color;
}

function readableAccent(sample: ColorSample, background: string): string {
  if (sample.saturation < 0.12) return FALLBACK_PALETTE.accent;
  const hue = sample.hue;
  const saturation = clamp(sample.saturation * 0.9, 0.45, 0.78);
  let lightness = 0.66;
  let color = hslToHex(hue, saturation, lightness);
  while (contrastRatio(color, background) < 4.5 && lightness < 0.92) {
    lightness = Math.min(0.92, lightness + 0.02);
    color = hslToHex(hue, saturation, lightness);
  }
  const darkInk = "#171a06";
  const lightInk = "#ffffff";
  while (
    contrastRatio(color, background) >= 4.5 &&
    Math.max(contrastRatio(darkInk, color), contrastRatio(lightInk, color)) < 4.5 &&
    lightness < 0.98
  ) {
    lightness = Math.min(0.98, lightness + 0.01);
    color = hslToHex(hue, saturation, lightness);
  }
  return contrastRatio(color, background) >= 4.5 &&
      Math.max(contrastRatio(darkInk, color), contrastRatio(lightInk, color)) >= 4.5
    ? color
    : FALLBACK_PALETTE.accent;
}

function readableAccentInk(accent: string): string {
  const darkInk = "#171a06";
  const lightInk = "#ffffff";
  return contrastRatio(darkInk, accent) >= contrastRatio(lightInk, accent)
    ? darkInk
    : lightInk;
}

function strongerAccent(accent: string, onAccent: string): string {
  const source = parseHexColor(accent);
  const target = parseHexColor(onAccent === "#ffffff" ? "#000000" : "#ffffff");
  if (!source || !target) return accent;
  const amount = 0.16;
  const mix = (from: number, to: number) => Math.round(from + (to - from) * amount);
  return `#${[mix(source.r, target.r), mix(source.g, target.g), mix(source.b, target.b)]
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * Build a contrast-checked palette from RGBA pixels. Dark panel surfaces carry
 * the artwork hue, the accent stays readable on those surfaces, and nearly
 * monochrome or empty artwork falls back to the charcoal/lime theme.
 */
export function paletteFromPixels(pixels: ArrayLike<number>): ArtworkPalette {
  if (!pixels || pixels.length < 4) return FALLBACK_PALETTE;
  const whole = sampleRegion(pixels, 0, pixels.length);
  // Mid-grey/monochrome covers carry no reliable hue; keep the charcoal/lime theme.
  if (!whole || whole.saturation < 0.06) return FALLBACK_PALETTE;
  const midpoint = Math.floor(pixels.length / 8) * 4;
  const topSample = sampleRegion(pixels, 0, midpoint);
  const bottomSample = sampleRegion(pixels, midpoint, pixels.length);
  const top = darkPanelColor(whole, 0.55, 0.24, 0.19);
  const bottom = darkPanelColor(whole, 0.45, 0.2, 0.115);
  const accent = readableAccent(whole, top);
  const onAccent = readableAccentInk(accent);
  return {
    top,
    bottom,
    glow: mutedGlow(topSample || whole),
    glowLow: mutedGlow(bottomSample || whole),
    accent,
    accentStrong: strongerAccent(accent, onAccent),
    onAccent,
    ink: PANEL_INK,
    muted: PANEL_MUTED,
    fallback: false,
  };
}

export function applyArtworkPalette(
  palette: ArtworkPalette,
  target: HTMLElement | null = typeof document !== "undefined" ? document.body : null,
): void {
  if (!target) return;
  target.style.setProperty("--light", palette.glow);
  target.style.setProperty("--light-low", palette.glowLow);
  target.style.setProperty("--art-accent", palette.accent);
  target.style.setProperty("--art-accent-strong", palette.accentStrong);
  target.style.setProperty("--art-on-accent", palette.onAccent);
  target.style.setProperty("--art-bg-top", palette.top);
  target.style.setProperty("--art-bg-bottom", palette.bottom);
}

/**
 * Load exactly one anonymous-CORS image and sample it on a small canvas.
 * CSP img-src already allows Spotify artwork; no new connect-src or fetch is
 * needed. Tainted canvases, network failures and timeouts resolve to fallback.
 */
export function extractArtworkPalette(url: string): Promise<ArtworkPalette> {
  const source = String(url || "").trim();
  if (!source) return Promise.resolve(FALLBACK_PALETTE);
  const cached = paletteCache.get(source);
  if (cached) return Promise.resolve(cached);
  const pending = palettePending.get(source);
  if (pending) return pending;
  if (typeof Image === "undefined" || typeof document === "undefined") {
    return Promise.resolve(FALLBACK_PALETTE);
  }
  let settled = false;
  const promise = new Promise<ArtworkPalette>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (palette: ArtworkPalette) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // Only success palettes are cached; network errors, timeouts and tainted
      // canvases stay retryable when artwork is requested again.
      if (!palette.fallback) {
        if (paletteCache.size >= MAX_CACHE) {
          const oldest = paletteCache.keys().next().value;
          if (oldest !== undefined) paletteCache.delete(oldest);
        }
        paletteCache.set(source, palette);
      }
      palettePending.delete(source);
      resolve(palette);
    };
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.decoding = "async";
    image.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = SAMPLE_SIZE;
        canvas.height = SAMPLE_SIZE;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) {
          finish(FALLBACK_PALETTE);
          return;
        }
        context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const pixels = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
        finish(paletteFromPixels(pixels));
      } catch {
        // A cross-origin image without CORS headers taints the canvas.
        finish(FALLBACK_PALETTE);
      }
    };
    image.onerror = () => finish(FALLBACK_PALETTE);
    timer = setTimeout(() => finish(FALLBACK_PALETTE), LOAD_TIMEOUT_MS);
    image.src = source;
  });
  if (!settled && !paletteCache.has(source)) palettePending.set(source, promise);
  return promise;
}

/** Test helper: clear cached/pending artwork palettes. */
export function clearArtworkPaletteCache(): void {
  paletteCache.clear();
  palettePending.clear();
}

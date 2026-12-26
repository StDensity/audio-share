import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  FALLBACK_GLOW,
  FALLBACK_PALETTE,
  applyArtworkPalette,
  clearArtworkPaletteCache,
  contrastRatio,
  extractArtworkPalette,
  glowColorFromPixels,
  paletteFromPixels,
} from "./services/artworkPalette";
import { useArtworkPalette } from "./hooks/useArtworkPalette";

function solidPixels(r: number, g: number, b: number, pixelCount = 24 * 24): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(pixelCount * 4);
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = r;
    pixels[index + 1] = g;
    pixels[index + 2] = b;
    pixels[index + 3] = 255;
  }
  return pixels;
}

function twoTonePixels(): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(24 * 24 * 4);
  const middle = pixels.length / 2;
  for (let index = 0; index < pixels.length; index += 4) {
    const top = index < middle;
    pixels[index] = top ? 210 : 30;
    pixels[index + 1] = top ? 55 : 90;
    pixels[index + 2] = top ? 35 : 220;
    pixels[index + 3] = 255;
  }
  return pixels;
}

class FakeImage {
  static instances: FakeImage[] = [];
  crossOrigin = "";
  referrerPolicy = "";
  decoding = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pixels = solidPixels(210, 55, 35);
  private source = "";
  constructor() {
    FakeImage.instances.push(this);
  }
  set src(value: string) {
    this.source = value;
  }
  get src() {
    return this.source;
  }
  load() {
    this.onload?.();
  }
  fail() {
    this.onerror?.();
  }
}

function cleanupTheme() {
  for (const name of [
    "--light",
    "--light-low",
    "--art-accent",
    "--art-accent-strong",
    "--art-on-accent",
    "--art-bg-top",
    "--art-bg-bottom",
  ]) {
    document.body.style.removeProperty(name);
  }
}

afterEach(() => {
  cleanupTheme();
  clearArtworkPaletteCache();
  FakeImage.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("artwork palette", () => {
  test("dark/lime fallback keeps readable text and accent contrast", () => {
    expect(FALLBACK_PALETTE.fallback).toBe(true);
    expect(FALLBACK_PALETTE.top).toBe("#303133");
    expect(FALLBACK_PALETTE.bottom).toBe("#1b1d1e");
    expect(FALLBACK_PALETTE.accent).toBe("#d8f36a");
    expect(FALLBACK_PALETTE.accentStrong).toBe("#e6ff8a");
    expect(FALLBACK_PALETTE.onAccent).toBe("#171a06");
    expect(contrastRatio(FALLBACK_PALETTE.ink, FALLBACK_PALETTE.top)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(FALLBACK_PALETTE.muted, FALLBACK_PALETTE.top)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(FALLBACK_PALETTE.accent, FALLBACK_PALETTE.top)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(FALLBACK_PALETTE.onAccent, FALLBACK_PALETTE.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(FALLBACK_PALETTE.onAccent, FALLBACK_PALETTE.accentStrong)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
  });

  test("colorful artwork produces contrast-checked dark surfaces, glows and accent", () => {
    const palette = paletteFromPixels(twoTonePixels());
    expect(palette.fallback).toBe(false);
    expect(palette.top).toMatch(/^#[0-9a-f]{6}$/);
    expect(palette.bottom).toMatch(/^#[0-9a-f]{6}$/);
    expect(palette.accent).toMatch(/^#[0-9a-f]{6}$/);
    expect(palette.accentStrong).toMatch(/^#[0-9a-f]{6}$/);
    expect(palette.onAccent).toMatch(/^#[0-9a-f]{6}$/);
    expect(palette.top).not.toBe(FALLBACK_PALETTE.top);
    expect(contrastRatio(palette.ink, palette.top)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(palette.muted, palette.top)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.muted, palette.bottom)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.accent, palette.top)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.onAccent, palette.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.onAccent, palette.accentStrong)).toBeGreaterThanOrEqual(4.5);
    expect(palette.glow).not.toBe(FALLBACK_GLOW);
    expect(palette.glowLow).not.toBe(palette.glow);
    // Decorative colors stay muted rather than using raw saturated pixels.
    const muted = glowColorFromPixels([250, 40, 20, 255, 220, 60, 30, 255]);
    expect(muted).toMatch(/^#[0-9a-f]{6}$/);
    expect(muted).not.toBe("#fa2814");
  });

  test("artwork accents retain readable ink across different hues", () => {
    for (const [red, green, blue] of [
      [220, 50, 30],
      [30, 80, 220],
      [180, 35, 205],
      [20, 180, 190],
      [230, 150, 25],
    ]) {
      const palette = paletteFromPixels(solidPixels(red, green, blue));
      expect(contrastRatio(palette.accent, palette.top)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.onAccent, palette.accent)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.onAccent, palette.accentStrong)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("empty, transparent, mid-grey and nearly monochrome artwork use the fallback", () => {
    expect(paletteFromPixels([])).toEqual(FALLBACK_PALETTE);
    expect(paletteFromPixels(solidPixels(0, 0, 0))).toEqual(FALLBACK_PALETTE);
    expect(paletteFromPixels(solidPixels(255, 255, 255))).toEqual(FALLBACK_PALETTE);
    expect(paletteFromPixels(solidPixels(128, 128, 128))).toEqual(FALLBACK_PALETTE);
    expect(glowColorFromPixels([128, 128, 128, 255, 128, 128, 128, 255])).toBe(FALLBACK_GLOW);
    const transparent = solidPixels(210, 55, 35);
    for (let index = 3; index < transparent.length; index += 4) transparent[index] = 0;
    expect(paletteFromPixels(transparent)).toEqual(FALLBACK_PALETTE);
  });

  test("extracts with anonymous CORS/no-referrer, caches, and falls back on tainted canvas", async () => {
    vi.stubGlobal("Image", FakeImage);
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({
        drawImage: vi.fn(),
        getImageData: () => ({ data: twoTonePixels() }),
      } as unknown as CanvasRenderingContext2D);

    const url = "https://i.scdn.co/image/palette-test-1";
    const first = extractArtworkPalette(url);
    const second = extractArtworkPalette(url);
    expect(FakeImage.instances).toHaveLength(1);
    const image = FakeImage.instances[0];
    expect(image.crossOrigin).toBe("anonymous");
    expect(image.referrerPolicy).toBe("no-referrer");
    expect(image.decoding).toBe("async");
    image.load();
    const [paletteA, paletteB] = await Promise.all([first, second]);
    expect(paletteA).toEqual(paletteB);
    expect(paletteA.fallback).toBe(false);

    // Caching avoids constructing another image for the same URL.
    await extractArtworkPalette(url);
    expect(FakeImage.instances).toHaveLength(1);

    // A cross-origin image without CORS headers throws when canvas pixels are read.
    getContext.mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => {
        throw new DOMException("tainted canvas", "SecurityError");
      },
    } as unknown as CanvasRenderingContext2D);
    const tainted = extractArtworkPalette("https://i.scdn.co/image/palette-test-2");
    FakeImage.instances[1].load();
    expect(await tainted).toEqual(FALLBACK_PALETTE);

    // Missing artwork/network failure resolves fallback rather than throwing.
    const failed = extractArtworkPalette("https://i.scdn.co/image/palette-test-3");
    FakeImage.instances[2].fail();
    expect(await failed).toEqual(FALLBACK_PALETTE);

    // Transient failures are not cached, so a later attempt can succeed.
    expect(FakeImage.instances).toHaveLength(3);
    getContext.mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: twoTonePixels() }),
    } as unknown as CanvasRenderingContext2D);
    const retried = extractArtworkPalette("https://i.scdn.co/image/palette-test-3");
    expect(FakeImage.instances).toHaveLength(4);
    FakeImage.instances[3].load();
    expect((await retried).fallback).toBe(false);
    await extractArtworkPalette("https://i.scdn.co/image/palette-test-3");
    expect(FakeImage.instances).toHaveLength(4);
  });

  test("applies theme variables and ignores stale artwork after a track switch", async () => {
    vi.stubGlobal("Image", FakeImage);
    let current: FakeImage | null = null;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: (image: FakeImage) => {
        current = image;
      },
      getImageData: () => ({ data: current?.pixels || new Uint8ClampedArray(0) }),
    } as unknown as CanvasRenderingContext2D);

    function Probe({ url }: { url: string }) {
      useArtworkPalette(url);
      return null;
    }

    const view = render(<Probe url="https://i.scdn.co/image/stale-a" />);
    const imageA = FakeImage.instances[0];
    imageA.pixels = solidPixels(220, 50, 30);

    view.rerender(<Probe url="https://i.scdn.co/image/stale-b" />);
    const imageB = FakeImage.instances[1];
    imageB.pixels = solidPixels(30, 80, 220);

    await act(async () => {
      imageB.load();
      await Promise.resolve();
    });
    const expectedB = paletteFromPixels(solidPixels(30, 80, 220));
    expect(document.body.style.getPropertyValue("--art-accent")).toBe(expectedB.accent);
    expect(document.body.style.getPropertyValue("--art-accent-strong")).toBe(expectedB.accentStrong);
    expect(document.body.style.getPropertyValue("--art-on-accent")).toBe(expectedB.onAccent);
    expect(document.body.style.getPropertyValue("--light")).toBe(expectedB.glow);
    expect(document.body.style.getPropertyValue("--art-bg-top")).toBe(expectedB.top);

    // The older track's extraction completing late must not overwrite the current colors.
    await act(async () => {
      imageA.load();
      await Promise.resolve();
    });
    expect(document.body.style.getPropertyValue("--art-accent")).toBe(expectedB.accent);
    expect(document.body.style.getPropertyValue("--light")).toBe(expectedB.glow);

    view.rerender(<Probe url="" />);
    expect(document.body.style.getPropertyValue("--art-accent")).toBe(FALLBACK_PALETTE.accent);
    expect(document.body.style.getPropertyValue("--light")).toBe(FALLBACK_GLOW);

    applyArtworkPalette(FALLBACK_PALETTE);
    expect(document.body.style.getPropertyValue("--art-bg-bottom")).toBe(FALLBACK_PALETTE.bottom);
    view.unmount();
  });
});

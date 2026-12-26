import { useEffect } from "react";
import {
  FALLBACK_PALETTE,
  applyArtworkPalette,
  extractArtworkPalette,
} from "../services/artworkPalette";

/**
 * Apply artwork-derived colors to the document theme. Stale extractions for a
 * previous track never overwrite the current track's palette.
 */
export function useArtworkPalette(artworkUrl: string): void {
  useEffect(() => {
    let active = true;
    if (!artworkUrl) {
      applyArtworkPalette(FALLBACK_PALETTE);
      return () => {
        active = false;
      };
    }
    void extractArtworkPalette(artworkUrl).then((palette) => {
      if (active) applyArtworkPalette(palette);
    });
    return () => {
      active = false;
    };
  }, [artworkUrl]);

  // Central palette owner: clear theme overrides when the owner tears down.
  useEffect(
    () => () => {
      applyArtworkPalette(FALLBACK_PALETTE);
    },
    [],
  );
}

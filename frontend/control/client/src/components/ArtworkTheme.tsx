import { useControl } from "../ControlContext";
import { useArtworkPalette } from "../hooks/useArtworkPalette";

/** Single owner for document-level artwork-derived theme variables. */
export function ArtworkTheme() {
  const store = useControl();
  const state = store.state;
  const playback = store.playbackState;
  const visibleTrack = playback === "idle" || playback === "playing";
  const track = visibleTrack ? store.displayedTrack || state?.track : undefined;
  const artwork = visibleTrack && track?.artworkUrl ? track.artworkUrl : "";
  useArtworkPalette(artwork);
  return null;
}

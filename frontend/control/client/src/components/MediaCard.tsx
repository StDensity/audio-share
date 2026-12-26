import { Play } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { mediaCardMeta } from "../services/playback";
import type { MediaItem } from "../types";
import { Artwork } from "./Artwork";

interface MediaCardProps {
  item: MediaItem;
  type: "artist" | "album" | "playlist";
}

export function MediaCard({ item, type }: MediaCardProps) {
  const store = useControl();
  const uri = typeof item.uri === "string" ? item.uri.trim() : "";
  const name = item.name || "Untitled";
  const sleeve = Array.from(uri || name).reduce(
    (hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0,
  ) % 5;
  const openCard = () => {
    if (!uri) return;
    if (type === "playlist") store.openPlaylist({ ...item, uri } as never, `card-${uri}`);
    else if (type === "album") store.openAlbum({ ...item, uri });
    else store.openArtist({ ...item, uri });
  };

  return (
    <div className="media-card media-card-browse">
      <button
        type="button"
        className="card-open"
        aria-label={`Open ${name}`}
        onClick={openCard}
      >
        <Artwork url={item.image} kind="card" className={`sleeve-${sleeve}`} />
        <span className="card-title">{name}</span>
        <span className="card-meta">{mediaCardMeta(item, type)}</span>
      </button>
      {uri ? (
        <Button
          type="button"
          className="card-play"
          aria-label={`Play ${item.name || type}`}
          title="Play"
          onClick={() => {
            void store.playURI(uri);
          }}
        >
          <Play aria-hidden="true" size={16} fill="currentColor" strokeWidth={1.5} />
        </Button>
      ) : null}
    </div>
  );
}

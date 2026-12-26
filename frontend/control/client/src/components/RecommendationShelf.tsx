import { Play } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { isPlayableRecommendationKind, recommendationMeta } from "../services/playback";
import type { RecommendationItem, RecommendationSection } from "../types";
import { Artwork } from "./Artwork";

function RecommendationCard({ item }: { item: RecommendationItem }) {
  const store = useControl();
  const uri = typeof item.uri === "string" ? item.uri.trim() : "";
  const name = item.name || "Untitled";
  const kind = item.kind || "";
  const sleeve = Array.from(uri || name).reduce(
    (hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0,
    0,
  ) % 5;
  const open = () => {
    if (!uri) return;
    if (kind === "playlist") {
      store.openPlaylist(
        {
          uri,
          name,
          owner: item.owner,
          tracks: item.tracks,
          image: item.image,
        },
        `recommendation-${uri}`,
      );
    } else if (kind === "album") {
      store.openAlbum({ uri, name, artists: item.artists, image: item.image });
    } else if (kind === "artist") {
      store.openArtist({ uri, name, image: item.image });
    } else {
      void store.playURI(uri);
    }
  };
  return (
    <div className="media-card media-card-browse recommendation-card">
      <button type="button" className="card-open" aria-label={`Open ${name}`} onClick={open}>
        <Artwork url={item.image} kind="card" className={`sleeve-${sleeve}`} />
        <span className="card-title">{name}</span>
        <span className="card-meta">{recommendationMeta(item)}</span>
      </button>
      {uri ? (
        <Button
          type="button"
          className="card-play"
          aria-label={`Play ${name}`}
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

export function RecommendationShelves({ sections }: { sections: RecommendationSection[] }) {
  const normalized = sections
    .map((section, sectionIndex) => ({
      title: typeof section.title === "string" ? section.title.trim() : "",
      sectionIndex,
      items: (section.items || []).filter(
        (item) =>
          Boolean(item && typeof item.uri === "string" && item.uri && typeof item.name === "string" && item.name.trim()) &&
          isPlayableRecommendationKind(item.kind),
      ),
    }))
    .filter((section) => section.title && section.items.length > 0);
  if (!normalized.length) return null;
  return (
    <div id="home-recommendations" className="home-recommendations">
      {normalized.map((section) => (
        <div
          key={`${section.title}-${section.sectionIndex}`}
          className="home-section home-shelf"
          data-shelf={section.title}
        >
          <div className="section-head">
            <h2>{section.title}</h2>
          </div>
          <div className="shelf-row" role="list" aria-label={section.title}>
            {section.items.map((item, itemIndex) => (
              <div role="listitem" className="shelf-item" key={`${item.uri || "item"}-${itemIndex}`}>
                <RecommendationCard item={item} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

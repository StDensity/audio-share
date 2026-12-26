import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { MediaCard } from "../components/MediaCard";
import { StatusLine } from "../components/StatusLine";
import { SkeletonRows } from "../components/Skeleton";
import { TrackRow } from "../components/TrackRow";
import { refreshAwareStatus, searchSections } from "../services/playback";
import type { DiscoveryTrack, MediaItem } from "../types";

export function SearchView() {
  const store = useControl();
  const inputRef = useRef<HTMLInputElement>(null);
  const lastFocusNonce = useRef(store.searchFocusNonce);

  useEffect(() => {
    if (store.activeView === "search" && lastFocusNonce.current !== store.searchFocusNonce) {
      lastFocusNonce.current = store.searchFocusNonce;
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [store.activeView, store.searchFocusNonce, store]);

  const sections = searchSections(store.searchResults);

  return (
    <section id="view-search" className="view search-view" data-view="search" aria-label="Search" hidden={store.contentView !== "search"}>
      <form
        id="search-form"
        className="search-bar"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          store.submitSearch();
        }}
      >
        <input
          ref={inputRef}
          id="search-input"
          type="search"
          autoComplete="off"
          spellCheck={false}
          placeholder="Search songs, artists, albums or playlists"
          aria-label="Search Spotify"
          value={store.searchQuery}
          onChange={(event) => store.onSearchInputValue(event.target.value)}
        />
        <Button
          type="button"
          id="search-clear"
          className="icon-button small"
          aria-label="Clear search"
          title="Clear search"
          hidden={store.searchQuery === ""}
          onClick={() => store.clearSearch()}
        >
          <X aria-hidden="true" size={18} />
        </Button>
      </form>
      {!store.searchQuery && store.recentSearches.length > 0 && (
        <section id="recent-searches" className="recent-searches">
          <div className="section-head">
            <h3 className="subhead">Recent searches</h3>
            <Button
              type="button"
              id="recent-searches-clear"
              className="link-button"
              onClick={() => store.clearRecentSearches()}
            >
              Clear
            </Button>
          </div>
          <div className="recent-search-list">
            {store.recentSearches.map((term) => (
              <Button
                key={term}
                type="button"
                className="recent-search-chip"
                title={`Search for ${term}`}
                onClick={() => store.submitRecentSearch(term)}
              >
                {term}
              </Button>
            ))}
          </div>
        </section>
      )}
      {!store.searchQuery && !!store.homeCache?.playlists?.length && (
        <section>
          <h3 className="subhead">Browse playlists</h3>
          <div className="card-grid">
            {store.homeCache.playlists.map((item, index) => (
              <MediaCard key={item.uri || index} item={item} type="playlist" />
            ))}
          </div>
        </section>
      )}
      <StatusLine id="search-status" status={refreshAwareStatus(store.searchStatus, store.pullRefreshing)} />
      {store.searchInitialLoading ? <SkeletonRows id="search-skeleton" count={5} /> : null}
      <div id="search-results" className="search-results" aria-live="polite">
        {sections.map((section) => (
          <section key={section.key} className="result-section">
            <h3 className="subhead">{section.title}</h3>
            {section.kind === "tracks" ? (
              <div className="track-list">
                {(section.items as DiscoveryTrack[]).map((track, index) => (
                  <TrackRow key={track.uri || `search-track-${index}`} track={track} />
                ))}
              </div>
            ) : (
              <div className="card-grid">
                {(section.items as MediaItem[]).map((item, index) => (
                  <MediaCard
                    key={item.uri || `search-${section.key}-${index}`}
                    item={item}
                    type={section.kind as "artist" | "album" | "playlist"}
                  />
                ))}
              </div>
            )}
          </section>
        ))}
      </div>
      <p id="search-empty" className="empty-state" hidden={!store.searchEmptyVisible || (!store.searchQuery && (!!store.homeCache?.playlists?.length || store.recentSearches.length > 0))}>
        {store.searchEmptyText}
      </p>
    </section>
  );
}

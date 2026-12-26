import { useEffect, useRef } from "react";
import { Search, X } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { useControl } from "../ControlContext";
import { MediaCard } from "../components/MediaCard";
import { StatusLine } from "../components/StatusLine";
import { SkeletonCards, SkeletonRows } from "../components/Skeleton";
import { TrackRow } from "../components/TrackRow";
import { filterLibrary, refreshAwareStatus } from "../services/playback";
import type { DiscoveryPlaylist, DiscoveryTrack } from "../types";

export function LibraryView() {
  const store = useControl();
  const filterRef = useRef<HTMLInputElement>(null);
  const lastFocusNonce = useRef(store.libraryFocusNonce);

  useEffect(() => {
    if (lastFocusNonce.current !== store.libraryFocusNonce) {
      lastFocusNonce.current = store.libraryFocusNonce;
      filterRef.current?.focus();
    }
  }, [store.libraryFocusNonce, store]);

  const history = store.libraryTab === "history";
  const cache = history ? store.historyCache : store.libraryCache;
  const available = Boolean(cache && cache.available);
  const items = available ? filterLibrary(store.libraryTab, cache, store.libraryFilter) : [];
  const placeholder = history ? "Find in history" : store.libraryTab === "liked" ? "Find in liked songs" : "Find a playlist";

  return (
    <section id="view-library" className="view library-view" data-view="library" aria-label="Library" hidden={store.contentView !== "library"}>
      <div className="library-toolbar">
        <Tabs
          value={store.libraryTab}
          onValueChange={(value) => {
            if (value === "liked" || value === "playlists" || value === "history") store.setLibraryTab(value);
          }}
        >
          <TabsList aria-label="Library sections" className="segmented">
            <TabsTab
              id="library-liked"
              className="segment"
              value="liked"
              data-library-tab="liked"
            >
              Liked songs
            </TabsTab>
            <TabsTab
              id="library-playlists"
              className="segment"
              value="playlists"
              data-library-tab="playlists"
            >
              Playlists
            </TabsTab>
            <TabsTab id="library-history" className="segment" value="history" data-library-tab="history">
              History
            </TabsTab>
          </TabsList>
        </Tabs>
      </div>
      <div className="search-bar library-filter-bar">
        <Search className="search-leading-icon" aria-hidden="true" size={18} />
        <input
          ref={filterRef}
          id="library-filter"
          type="search"
          placeholder={placeholder}
          aria-label="Filter library"
          autoComplete="off"
          value={store.libraryFilter}
          onChange={(event) => store.setLibraryFilter(event.target.value)}
        />
        <Button
          type="button"
          className="icon-button small"
          id="filter-clear"
          aria-label="Clear library filter"
          title="Clear library filter"
          hidden={!store.libraryFilter}
          onClick={() => store.clearLibraryFilter()}
        >
          <X aria-hidden="true" size={18} />
        </Button>
      </div>
      <StatusLine
        id="library-status"
        status={refreshAwareStatus(history ? store.historyStatus : store.libraryStatus, store.pullRefreshing)}
      />
      {store.libraryInitialLoading ? (
        store.libraryTab === "playlists" ? (
          <SkeletonCards id="library-skeleton" count={6} />
        ) : (
          <SkeletonRows id="library-skeleton" count={6} />
        )
      ) : (
        <div
          id="library-list"
          className={`card-list ${store.libraryTab !== "playlists" ? "track-list" : "card-grid"}`}
          aria-live="polite"
        >
          {store.libraryTab !== "playlists"
            ? (items as DiscoveryTrack[]).map((track, index) => (
                <TrackRow key={`${track.uri || "track"}-${index}`} track={track} />
              ))
            : (items as DiscoveryPlaylist[]).map((playlist, index) => (
                <MediaCard key={playlist.uri || `library-playlist-${index}`} item={playlist} type="playlist" />
              ))}
        </div>
      )}
      <p id="library-empty" className="empty-state" hidden={store.libraryInitialLoading || !available || items.length > 0}>
        {history ? (store.libraryFilter ? "No matches in history." : "Songs you play will appear here.") : store.libraryEmptyText}
      </p>
      {history && available && store.historyCanLoadMore && (
        <Button
          type="button"
          id="history-show-more"
          className="link-button history-more"
          disabled={store.historyLoadingMore}
          onClick={() => void store.loadMoreHistory()}
        >
          {store.historyLoadingMore ? "Loading\u2026" : "Show more"}
        </Button>
      )}
    </section>
  );
}

import { Clock, Heart, ListMusic, ListPlus } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { MediaCard } from "../components/MediaCard";
import { RecommendationShelves } from "../components/RecommendationShelf";
import { StatusLine } from "../components/StatusLine";
import { SkeletonRows } from "../components/Skeleton";
import { TrackRow } from "../components/TrackRow";
import { Onboarding } from "../components/Onboarding";
import { resolveHomeStatus } from "../services/homeStatus";

export function HomeView() {
  const store = useControl();
  const cache = store.homeCache;
  const available = Boolean(cache && cache.available);
  const playlists = available ? cache?.playlists || [] : [];
  const liked = available ? (cache?.liked || []).slice(0, 5) : [];
  const recent = available ? cache?.recent || [] : [];

  const homeStatus = resolveHomeStatus({
    playback: store.playbackState,
    lifecycle: store.lifecycleState,
    loginRequired: store.loginRequired,
    pending: store.pending,
    lifecycleBusy: store.lifecycleBusy,
    refreshing: store.pullRefreshing,
    stored: store.homeStatus,
    startSpotifyForHome: () => {
      void store.startSpotifyForHome();
    },
  });

  const scrollToRecent = () => {
    store.showView("home");
    const target = document.getElementById("recent-heading");
    if (target) {
      target.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
        block: "start",
      });
    }
  };

  return (
    <section
      id="view-home"
      className="view home-view"
      data-view="home"
      aria-label="Home"
      hidden={store.contentView !== "home"}
    >
      {store.loginRequired ? null : <Onboarding />}
      <StatusLine id="home-status" status={homeStatus} />

      {store.homeInitialLoading ? (
        <SkeletonRows id="home-skeleton" count={5} />
      ) : (
        <>
      <div id="home-playlists-section" className="home-section" hidden={!available || playlists.length === 0}>
        <div className="section-head">
          <h2>Your playlists</h2>
          <Button
            type="button"
            className="link-button"
            onClick={() => store.showLibraryTabView("playlists")}
          >
            See all
          </Button>
        </div>
        <div id="home-playlists" className="card-grid">
          {playlists.slice(0, 4).map((playlist, index) => (
            <MediaCard
              key={playlist.uri || `home-playlist-${index}`}
              item={playlist}
              type="playlist"
            />
          ))}
        </div>
      </div>

      <RecommendationShelves sections={store.recommendations} />

      <div className="section-head home-recent-head">
        <h2 id="recent-heading">Recently played</h2>
        <Button className="link-button" onClick={() => store.showLibraryTabView("history")}>History</Button>
      </div>
      <div id="home-recent" className="track-list" aria-live="polite">
        {recent.map((item, index) => (
          <TrackRow key={`${item.uri || "recent"}-${index}`} track={item} />
        ))}
      </div>
      <p id="home-empty" className="empty-state" hidden={!available || recent.length > 0}>
        Songs you play will appear here.
      </p>
      <div id="home-liked-section" className="home-section" hidden={!available || liked.length === 0}>
        <div className="section-head">
          <h2>Liked songs</h2>
          <Button
            type="button"
            className="link-button"
            onClick={() => store.showLibraryTabView("liked")}
          >
            See all
          </Button>
        </div>
        <div id="home-liked" className="track-list">
          {liked.map((item, index) => (
            <TrackRow key={item.uri || `home-liked-${index}`} track={item} />
          ))}
        </div>
      </div>

      <div className="shortcut-grid">
        <Button
          type="button"
          className="shortcut shortcut-liked"
          onClick={() => store.showLibraryTabView("liked")}
        >
          <Heart aria-hidden="true" size={18} />
          <span>Liked songs</span>
        </Button>
        <Button type="button" className="shortcut shortcut-recent" onClick={scrollToRecent}>
          <Clock aria-hidden="true" size={18} />
          <span>Recently played</span>
        </Button>
        <Button
          type="button"
          className="shortcut shortcut-playlists"
          onClick={() => store.showLibraryTabView("playlists")}
        >
          <ListMusic aria-hidden="true" size={18} />
          <span>Your playlists</span>
        </Button>
        <Button
          type="button"
          className="shortcut shortcut-queue"
          onClick={() => store.showView("queue")}
        >
          <ListPlus aria-hidden="true" size={18} />
          <span>Queue</span>
        </Button>
      </div>
        </>
      )}
    </section>
  );
}

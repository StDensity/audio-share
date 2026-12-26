import { useEffect, useRef } from "react";
import { ArrowLeft, Play } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import {
  albumReleaseMeta,
  detailUnavailableCanRetry,
  formatMonthlyListeners,
  unavailableDetailMessage,
} from "../services/details";
import { Artwork } from "./Artwork";
import { MediaCard } from "./MediaCard";
import { SkeletonRows } from "./Skeleton";
import { StatusLine } from "./StatusLine";
import { TrackRow } from "./TrackRow";

export function DetailOverlay() {
  const store = useControl();
  const page = store.activeDetail;
  const activeKey = page?.key || "";
  const scrollRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!activeKey) return;
    const target = store.activeDetail?.scrollTop || 0;
    const apply = () => {
      if (scrollRef.current) scrollRef.current.scrollTop = target;
      try {
        backRef.current?.focus({ preventScroll: true });
      } catch {
        backRef.current?.focus();
      }
    };
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(apply);
      return () => cancelAnimationFrame(frame);
    }
    apply();
    return undefined;
  }, [activeKey, store]);

  useEffect(() => {
    if (!activeKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (store.playlistDialog || store.trackSheet || store.loginRequired || store.lyricsOpen) return;
      event.preventDefault();
      store.closeDetail();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeKey, store]);

  if (!page) return null;

  const retryable = page.status === "unavailable" ? detailUnavailableCanRetry(page.reason) : true;
  const errorText =
    page.error ||
    (page.status === "unavailable"
      ? unavailableDetailMessage(page.kind, page.reason)
      : page.status === "failed"
        ? `${page.kind === "artist" ? "Artist" : "Album"} details could not be loaded.`
        : "");

  return (
    <div
      id="detail-overlay"
      className="detail-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="detail-title"
    >
      <div
        id="detail-scroll"
        className="detail-scroll"
        ref={scrollRef}
        onScroll={(event) => store.setDetailScroll(event.currentTarget.scrollTop)}
      >
        <div className="detail-page">
          <div className="detail-bar">
            <button
              type="button"
              id="detail-back"
              className="back-button detail-back"
              ref={backRef}
              onClick={() => store.closeDetail()}
            >
              <ArrowLeft aria-hidden="true" size={18} />
              <span>Back</span>
            </button>
          </div>

          {page.status === "loading" ? (
            <div id="detail-loading" className="detail-state-wrap" role="status" aria-live="polite">
              <div className="detail-state">
                <Artwork
                  url={page.image}
                  kind="card"
                  className={`detail-art ${page.kind === "artist" ? "detail-art-artist" : "detail-art-album"}`}
                />
                <div className="detail-state-copy">
                  <span className="detail-kicker">{page.kind === "artist" ? "Artist" : "Album"}</span>
                  <h1 id="detail-title" className="detail-title">
                    {page.name || (page.kind === "artist" ? "Artist" : "Album")}
                  </h1>
                  <p className="detail-state-text">
                    Loading {page.kind}
                    {"\u2026"}
                  </p>
                </div>
              </div>
              <SkeletonRows id="detail-skeleton" count={5} />
            </div>
          ) : null}

          {page.status === "failed" || page.status === "unavailable" ? (
            <div className="detail-state-wrap">
              <div className="detail-state">
                <Artwork
                  url={page.image}
                  kind="card"
                  className={`detail-art ${page.kind === "artist" ? "detail-art-artist" : "detail-art-album"}`}
                />
                <div className="detail-state-copy">
                  <span className="detail-kicker">{page.kind === "artist" ? "Artist" : "Album"}</span>
                  <h1 id="detail-title" className="detail-title">
                    {page.name || (page.kind === "artist" ? "Artist" : "Album")}
                  </h1>
                </div>
              </div>
              <StatusLine
                id="detail-status"
                status={{
                  text: errorText,
                  tone: "error",
                  actions:
                    page.status === "failed" || retryable
                      ? [{ label: "Retry", run: () => store.retryDetail() }]
                      : undefined,
                }}
              />
            </div>
          ) : null}

          {page.status === "ready" && page.kind === "artist" ? (
            (() => {
              const data = page.artist || {};
              const name = data.name || page.name || "Artist";
              const image = data.image || page.image;
              const listeners = formatMonthlyListeners(data.monthlyListeners);
              const tracks = data.topTracks || [];
              const tracksDegraded = data.topTracksDegraded === true;
              const albums = data.albums || [];
              const related = data.relatedArtists || [];
              return (
                <>
                  <div className="detail-hero">
                    <Artwork url={image} kind="card" className="detail-art detail-art-artist" />
                    <div className="detail-hero-info">
                      <span className="detail-kicker">Artist</span>
                      <h1 id="detail-title" className="detail-title">
                        {name}
                      </h1>
                      {listeners ? (
                        <p id="artist-listeners" className="detail-meta">
                          {listeners}
                        </p>
                      ) : null}
                      <Button
                        type="button"
                        id="artist-play"
                        className="detail-play"
                        onClick={() => void store.playURI(page.uri)}
                      >
                        <Play aria-hidden="true" size={16} fill="currentColor" strokeWidth={1.5} />
                        <span>Play artist</span>
                      </Button>
                    </div>
                  </div>

                  <section className="detail-section" aria-labelledby="artist-tracks-heading">
                    <div className="section-head">
                      <h2 id="artist-tracks-heading">Popular tracks</h2>
                    </div>
                    {tracks.length > 0 ? (
                      <div id="artist-tracks" className="track-list">
                        {tracks.map((track, index) => (
                          <TrackRow
                            key={track.uri || `artist-track-${index}`}
                            track={track}
                          />
                        ))}
                      </div>
                    ) : null}
                    {tracksDegraded ? (
                      <div
                        id="artist-tracks-degraded"
                        className="status-line info detail-degraded"
                        role="status"
                        aria-live="polite"
                      >
                        <span>
                          {tracks.length > 0
                            ? "Some popular tracks could not be loaded."
                            : "Popular tracks could not be loaded."}
                        </span>
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => store.retryDetail()}
                        >
                          Retry
                        </button>
                      </div>
                    ) : tracks.length === 0 ? (
                      <p id="artist-tracks-empty" className="detail-empty">
                        No popular tracks available.
                      </p>
                    ) : null}
                  </section>

                  <section className="detail-section" aria-labelledby="artist-albums-heading">
                    <div className="section-head">
                      <h2 id="artist-albums-heading">Albums</h2>
                    </div>
                    {albums.length > 0 ? (
                      <div id="artist-albums" className="card-grid">
                        {albums.map((album, index) => (
                          <MediaCard
                            key={album.uri || `artist-album-${index}`}
                            item={{ ...album, artists: album.artists && album.artists.length ? album.artists : [name] }}
                            type="album"
                          />
                        ))}
                      </div>
                    ) : (
                      <p id="artist-albums-empty" className="detail-empty">
                        No albums available.
                      </p>
                    )}
                  </section>

                  <section className="detail-section" aria-labelledby="artist-related-heading">
                    <div className="section-head">
                      <h2 id="artist-related-heading">Related artists</h2>
                    </div>
                    {related.length > 0 ? (
                      <div id="artist-related" className="card-grid">
                        {related.map((artist, index) => (
                          <MediaCard
                            key={artist.uri || `related-artist-${index}`}
                            item={artist}
                            type="artist"
                          />
                        ))}
                      </div>
                    ) : (
                      <p id="artist-related-empty" className="detail-empty">
                        No related artists available.
                      </p>
                    )}
                  </section>
                </>
              );
            })()
          ) : null}

          {page.status === "ready" && page.kind === "album" ? (
            (() => {
              const album = page.album || {};
              const name = album.name || page.name || "Album";
              const image = album.image || page.image;
              const artists = album.artists || [];
              const releaseMeta = albumReleaseMeta(album, page.total);
              const copyrights = album.copyrights || [];
              const loadMoreRetryable = detailUnavailableCanRetry(page.reason);
              return (
                <>
                  <div className="detail-hero">
                    <Artwork url={image} kind="card" className="detail-art detail-art-album" />
                    <div className="detail-hero-info">
                      <span className="detail-kicker">Album</span>
                      <h1 id="detail-title" className="detail-title">
                        {name}
                      </h1>
                      <p id="album-artists" className="detail-artists">
                        {artists.length > 0
                          ? artists.map((artist, index) => (
                              <span key={`${artist.uri || artist.name || "artist"}-${index}`}>
                                {index > 0 ? ", " : ""}
                                {artist.uri && artist.name ? (
                                  <button
                                    type="button"
                                    className="detail-artist-link"
                                    onClick={() => store.openArtist(artist)}
                                  >
                                    {artist.name}
                                  </button>
                                ) : (
                                  <span>{artist.name || "Unknown artist"}</span>
                                )}
                              </span>
                            ))
                          : "Unknown artist"}
                      </p>
                      {releaseMeta ? (
                        <p id="album-meta" className="detail-meta">
                          {releaseMeta}
                        </p>
                      ) : null}
                      {copyrights.length > 0 ? (
                        <p id="album-copyright" className="detail-copyright">
                          {copyrights.join(" \u00b7 ")}
                        </p>
                      ) : null}
                      <Button
                        type="button"
                        id="album-play"
                        className="detail-play"
                        onClick={() => void store.playURI(page.uri)}
                      >
                        <Play aria-hidden="true" size={16} fill="currentColor" strokeWidth={1.5} />
                        <span>Play album</span>
                      </Button>
                    </div>
                  </div>

                  {page.error ? (
                    <StatusLine
                      id="detail-status"
                      status={{
                        text: page.error,
                        tone: "error",
                        actions: loadMoreRetryable
                          ? [{ label: "Retry", run: () => store.retryDetail() }]
                          : undefined,
                      }}
                    />
                  ) : null}

                  <section className="detail-section" aria-labelledby="album-tracks-heading">
                    <div className="section-head">
                      <h2 id="album-tracks-heading">Tracks</h2>
                    </div>
                    {page.tracks.length > 0 ? (
                      <div id="album-tracks" className="track-list">
                        {page.tracks.map((track, index) => (
                          <TrackRow
                            key={`${track.uri || "album-track"}-${index}`}
                            track={track}
                            options={{ showNumber: true, number: index + 1 }}
                          />
                        ))}
                      </div>
                    ) : !page.loadingMore ? (
                      <p id="album-tracks-empty" className="detail-empty">
                        No playable tracks available.
                      </p>
                    ) : null}
                    {page.loadingMore ? (
                      <p id="album-loading-more" className="detail-loading-more" role="status" aria-live="polite">
                        Loading more{"\u2026"}
                      </p>
                    ) : null}
                    {page.hasMore && !page.loadingMore && loadMoreRetryable ? (
                      <div className="detail-more-row">
                        <Button
                          type="button"
                          id="album-more"
                          className="link-button detail-more"
                          onClick={() => store.loadMoreAlbum()}
                        >
                          Load more
                        </Button>
                      </div>
                    ) : null}
                  </section>
                </>
              );
            })()
          ) : null}
        </div>
      </div>
    </div>
  );
}

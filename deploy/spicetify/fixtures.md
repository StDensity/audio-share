# Redacted Platform API shapes (pinned client)

Observed on Spotify `1.3.4.258.gc60b10b0946a` with Spicetify `2.46.7`. These are
field-shape notes only; names, IDs and artwork URLs are omitted. They document
the mapping in `remote-bridge.js` and the content checks in the bridge tests.

## Search (client-owned `searchTopResultsList`)

`data.searchV2.topResultsV2.itemsV2[]` items are mixed `TopResultHit` entities:

```text
item.data = {
  uri: "spotify:track:…",
  name: "…",
  artists: { items: [ { profile: { name: "…" }, uri: "spotify:artist:…" } ] },
  albumOfTrack: { name: "…", coverArt: { sources: [ { url: "…" } ] } },
  duration: { totalMilliseconds: 320357 },
  visualIdentity: { sixteenByNineCoverImage: { sources: [ … ] } }
}
```

Artist results use `profile.name`; album results use `name`, `artists.items[]`
and `coverArt`; playlist results use `name`, `ownerV2.data.name`,
`attributes.trackCount` and `images`. `tracksV2`/`artists`/etc. in this query
only provide totals; the top-results list contains the mixed entities.

## Liked songs — `Platform.LibraryAPI.getTracks({limit, offset})`

```text
{
  items: [ {
    type: "track", uri: "spotify:track:…", name: "…",
    duration: { totalMilliseconds: 228000 },
    album: { name: "…", images: [] },
    artists: [ { name: "…" } ],
    …
  } ],
  offset, limit, totalLength, unfilteredTotalLength
}
```

`album.images` can be empty for this endpoint; the bridge leaves `image` empty
and the UI must use its artwork fallback. `platformTrack` unwraps
`entry.track || entry.item || entry` and drops entries without `uri`/`name`.

## Recently played — `Platform.PlayHistoryAPI.getContents()`

```text
{ items: [ {
  type: "track", uri: "spotify:track:…", name: "…",
  duration: { totalMilliseconds: 230192 },
  album: { name: "…", images: [ { url: "…" } ] },
  artists: [ { name: "…" } ], uid, provider, …
} ] }
```

Verified against the pinned Spotify `1.3.4.258.gc60b10b0946a` bundle: the
signed-in `PlayHistoryAPI` implementation takes no arguments, calls the
player's `getPlayHistory({})`, drops the first history record, and normalizes
every remaining track into the `items` array above. It does not expose
server-side paging or a total field, and repeated plays of the same track stay
as separate entries. The bridge `history` operation slices that full returned
list with bounded `offset`/`limit`, computes `total` from the actual returned
length, preserves repeats, and reports `hasMore` from the real end; `/api/home`
still asks `recent` for only 10 preview items.

## Playlists — `Platform.RootlistAPI.getContents()`

```text
root.items[] = {
  addedAt, type: "playlist" | "folder", uri, name, description,
  images: [ { url: "…" } ], owner, totalLength, isLoaded, canPlay, …
}
```

Folders may contain nested `items`; the bridge flattens them and keeps playlist
entries with `uri`/`name`. No artists/album/duration fields apply here.

## Playlist tracks — `Platform.PlaylistAPI.getContents(uri, {offset, limit})`

The pinned client returns a paginated playlist contents object:

```text
{
  items: [ {
    type: "track" | "episode" | …,
    uri: "spotify:track:…", name: "…",
    duration: { milliseconds: 228000 },
    album: { uri, name, images: [...] },
    artists: [ { name: "…", uri: "spotify:artist:…" } ],
    uid, addedAt, …
  } | null ],
  offset, limit, totalLength, unfilteredTotalLength
}
```

`PlaylistAPI` also has `getMetadata(uri)` and `getPlaylist(uri)`. The bridge
accepts only validated `spotify:playlist:…` URIs, passes bounded `offset` and
`limit` values to `getContents`, and normalizes non-null items through
`platformTrack` (so `duration.milliseconds`, alternate artwork shapes and
bounded artwork lookups reuse the same mapping). `totalLength` is returned as
`total`; the bridge never exposes raw playlist metadata or item extensions.

## Queue — `Platform.PlayerAPI.getQueue()`

```text
{
  current: { uri, name, artists: [ { name } ], album: { name, images }, duration: { totalMilliseconds } },
  queued: [ track-like objects ],
  nextUp: [ track-like objects ]
}
```

`queued`/`nextUp` are passed through the same `platformTrack` unwrap, which
accepts either bare track objects or `{track}`/`{item}` wrappers.

## Home recommendations — `Spicetify.GraphQL.Definitions.home`

The pinned XPUI home route defines `home`, `homeSection` and
`homePinnedSections` as persisted query objects. The root `home` operation is
requested with:

```text
{
  homeEndUserIntegration: "INTEGRATION_DESKTOP",
  timeZone: "…",
  sp_t: "<cookie value or empty>",
  facet: "<URL facet or empty>",
  sectionItemsLimit: 10,
  includeEpisodeContentRatingsV2: false
}
```

The response shape is:

```text
data.home = {
  __typename: "HomeResponsePayload",
  sectionContainer: {
    sections: {
      items: [ {
        uri: "spotify:section:…",
        data: {
          __typename: "HomeGenericSectionData" | "HomeGridSectionData" | …,
          title: { transformedLabel: "…" },   // rendered title
          headerEntity: …
        },
        sectionItems: {
          items: [ {
            uri: "spotify:…",
            content: {
              __typename: "PlaylistResponseWrapper" | "AlbumResponseWrapper" | "TrackResponseWrapper" | …,
              data: {
                __typename: "Playlist" | "Album" | "Track" | "Artist" | "Episode",
                uri, name,
                images: { items: [ { sources: [ { url } ] } ] },       // Playlist
                ownerV2: { data: { __typename: "User", name } },       // Playlist
                content: { __typename: "PlaylistItemsPage", totalCount }, // Playlist
                artists: { items: [ { uri, profile: { name } } ] },    // Album/Track
                albumOfTrack: { name, coverArt: { sources: [ { url } ] } }, // Track
                duration: { totalMilliseconds },                       // Track/Episode
                playability: { playable }
              }
            }
          } ]
        }
      } ]
    }
  }
}
```

The bridge accepts only the two generic/grid shelf types, keeps playable
`playlist`/`album`/`artist`/`track`/`episode` cards, drops invalid, duplicate,
restricted or unsupported items, normalizes artwork through the existing
allowlisted helper, and never returns raw GraphQL payloads. Ads, promotions,
shorts, recently played and other unsupported section types are omitted rather
than invented.

## Artist overview and popular tracks (pinned client)

Verified against the expanded `xpui` sources in the Spotify
`1.3.4.258.gc60b10b0946a` container with Spicetify `2.46.7` (read-only
inspection):

- `Spicetify.GraphQL.Definitions.queryArtistOverview` is defined in
  `xpui-modules.js` with hash `9f8134ef...` and called with
  `{uri, locale, preReleaseV2}`. The response `data.artistUnion` has
  `__typename: "Artist" | "NotFound" | ...`, `profile.name`,
  `visuals.avatarImage.sources`, `stats.monthlyListeners`,
  `discography.{latest,popularReleasesAlbums,albums,singles,compilations}.items`,
  and `relatedContent.relatedArtists.items`. Release-group items may wrap their
  album in `releases.items[]`; the bridge flattens the first release per group.
- Popular track URIs come from `getArtistNameAndTracks` (hash `0adaf1a1...`)
  with `{uri, offset: 0, limit: 10}` at
  `data.artistUnion.discography.topTracks.items[].track.uri`. The newer
  desktop route renders them through `ListPlatformAPI.getList` with internal
  metadata statements that are not available to an extension, so the bridge
  reuses the client's persisted `getArtistNameAndTracks` definition for the same
  ranking and hydrates each URI through the client's `getTrack` definition with
  bounded concurrency and a short deadline. The pinned track route
  (`xpui-routes-track-v2.js`) consumes `getTrack`'s
  `trackUnion.firstArtist.items[].profile.name` and
  `trackUnion.otherArtists.items[].profile.name` for credits (there is no
  `artists` connection on that response); album tracks still use
  `artists.items[].profile.name`. `detailTrack` maps genuine
  `firstArtist`/`otherArtists` credits (in order) and falls back to
  `artists.items`/`artists` for album tracks and other response shapes; missing
  credits stay empty rather than borrowing the artist-page name or guessing
  attribution. Missing or failed track metadata is omitted rather than invented.

## Album details - `getAlbum` / `queryAlbumTracks`

`getAlbum` and `queryAlbumTracks` share hash `6a74b456...` and accept
`{uri, locale, offset, limit}`. `data.albumUnion` has
`__typename: "Album"`, `name`, `type`, `coverArt.sources`,
`artists.items[].{uri, profile.name, visuals.avatarImage.sources}`,
`date.{year, isoString}`, `copyright.items[].text`,
`tracksV2.{totalCount, items[]}` where each item is `{track}` with `uri`, `name`,
`artists.items[].profile.name`, `duration.totalMilliseconds`,
`discNumber`, `trackNumber` and `playability.playable`. The bridge maps these to
ordered normalized tracks, carrying `playable: false` only when Spotify reports
the track as unavailable, and returns the requested page's `offset`, `limit`,
`total` and `hasMore`. When `totalCount` is missing it falls back to
`tracksV2.pagingInfo.nextOffset` or a full raw page as the continuation signal
(`total: 0` means unknown), and the control server preserves that `hasMore`.
Only explicit `NotFound` shapes map to `not_found`; unknown shapes are
retryable `unavailable`. Lazy definition loading only borrows `/` or `/search`
and restores the prior route only if it is still the borrowed route.

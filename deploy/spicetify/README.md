# Spicetify integration layer

This directory provides the Spicetify integration layer for Remote Audio's
self-hosted Spotify setup. It configures the pinned official Spotify client with
Spicetify, installs the required Remote Audio bridge and Marketplace, and
exposes a loopback-only, allowlisted bridge for the client's own APIs.

The public runtime image (`ghcr.io/stdensity/audio-share-runtime`) contains only
Remote Audio components and excludes Spotify, Spicetify and Marketplace. On
first start, the runtime downloads pinned, checksum-verified upstream releases
into a local persisted volume and shows progress in the browser.

Do not distribute the persisted runtime volume, backups, or built images
containing Spotify/Spicetify/Marketplace, publish the bridge, add ad-blocking
extensions, or treat the integration as a Spotify-supported component.
Marketplace installation is not a licence to run arbitrary third-party code;
anything installed there has the full authority of the signed-in Spotify
account. Review Spotify's terms and distribution requirements for your own use
before any shared or managed deployment.

## What was validated

Tested on the pinned client (`Spotify 1.3.4.258.gc60b10b0946a`) with Spicetify
CLI `2.46.7` (pinned with checksum verification by the project).

| Capability | Result |
|---|---|
| Client still starts and plays after `spicetify apply` | Yes |
| Local extension connects to the loopback bridge (CORS/mixed-content) | Yes |
| Search via the client's own `searchTopResultsList` definition | **Yes**; returns mixed top-result tracks, artists, albums and playlists for the test query, normalized by the extension |
| Play a search result by URI (`Spicetify.Player.playUri`) | Yes; MPRIS reported `Playing`, and `playerState` matched the URI |
| Liked songs (`Spicetify.Platform.LibraryAPI.getTracks`) | Yes; returns the requested page of liked tracks |
| Playlists (`Spicetify.Platform.RootlistAPI.getContents`) | Yes; returns rootlist entries with playlist and folder items normalized |
| Recently played (`Spicetify.Platform.PlayHistoryAPI.getContents`) | Yes; returns the available history, paged locally by the bridge `history` operation |
| Queue list (`Spicetify.Platform.PlayerAPI.getQueue`) | Yes; current/queued/next-up reported |
| Add to queue (`Spicetify.addToQueue`) | Yes |
| Remove from queue (`Spicetify.removeFromQueue`) | Yes; added item removed again in the live run |
| Context play (playlist, album, artist URIs via `Spicetify.Player.playUri`) | Yes; all three started playback and updated MPRIS |
| Shuffle read/write (`Spicetify.Player.getShuffle/setShuffle`) | Yes (state read back) |
| Playback events (`songchange`, `onplaypause`) | Yes; normalized state is delivered to the bridge |
| Personalized home feed / daily mixes | Implemented via the root `home` definition with the client's exact variables and normalized playable shelf cards; unit-tested, live probe requires restarting the updated bridge/extension |
| Public Web API (`api.spotify.com`) from the desktop session | **HTTP 429 rate limit** (`Retry-After: 38`, body `API rate limit exceeded`); not bypassed and no longer used |

Search was initially returning **HTTP 400** because the first probe used the
wrong operation and variables (`searchDesktop` plus `searchTerm`). The client
actually uses the persisted `searchTopResultsList` operation with `query`,
`limit`, `numberOfTopResults`, a set of `include*` flags and
`sectionFilters: ["GENERIC","VIDEO_CONTENT"]`. That definition is exposed through
Spicetify after the lazy search route loads; calling it with those variables
returns 200. The bridge therefore reuses the client-owned definition instead of
reconstructing a query/hash. The first search may navigate the client to
`/search` to register the definition; this is a compatibility workaround.

The public Web API **429** was confirmed as rate limiting: a single `/me`
request returned `429`, `Retry-After: 38`, and `{"error":{"status":429,
"message":"API rate limit exceeded"}}`. It is not a permanent token failure, but
the desktop session token is not a general-purpose Web API credential for this
bridge; the bridge does not attempt to bypass the limit and uses the client's
own Platform APIs instead.

Content-level validation (not just counts): every returned search, liked,
history and queue item had a URI and name; artists, album and duration were
present where applicable; playlist rows had URI/name/image. Liked songs can
return no artwork, so the UI must use its fallback. The redacted
shapes are recorded in [fixtures.md](fixtures.md). The extension retries until
`window.Spicetify` exists, because the injected script can run before the
wrapper finishes loading.

Interpretation: Spicetify is usable for **search, track selection, library,
playlists, recent history, queue writes/reads, shuffle, playback events and the
client's Home recommendations** on the pinned build. The root Home query uses
the client's persisted `home` definition with its full variable set
(`homeEndUserIntegration: "INTEGRATION_DESKTOP"`, `timeZone`, `sp_t`, `facet`,
`sectionItemsLimit` and `includeEpisodeContentRatingsV2`); the earlier probe
sent section-level variables and a boolean integration flag, so it returned
HTTP 400. The extension now reads only `HomeGenericSectionData` /
`HomeGridSectionData` shelves (Daily Mixes, recommended albums/artists/tracks,
radio/playlists as supplied), normalizes playable cards and drops ads,
promotions, shorts, recently played and unsupported entities. Control exposes
these separately at `GET /api/recommendations` so Home's existing library/recents
response is not delayed or failed by a shelf error. Any shared deployment still
needs to pin the client/Spicetify versions and accept the internal-API
maintenance and terms risk.

The container entrypoint generates both tokens at container start (`session.sh`),
writes the socket token to `/run/audiocontrol/bridge.token` `0640` and substitutes the
extension token into the injected file; the baked placeholder is never a live
secret. The extension polls with `cache: 'no-store'`, so the bridge CORS
allow-list must include `Cache-Control` and `Pragma` as well as `Authorization`
and `Content-Type`.

## Build

Development images can be built from the repository root:

```sh
docker build -f deploy/spicetify/Dockerfile -t spotify-spicetify:dev .
```

`compose.dev.yaml` builds the same development image with the `dev` tag and
binary version; the tracked `compose.yaml` builds local source images with the
`prod` tag/version. Published runtime releases use
`ghcr.io/stdensity/audio-share-runtime` and exclude third-party application
binaries.

The runtime downloads pinned Spotify, Spicetify CLI and the official Marketplace
v1.0.12 release zip from upstream into the local persisted volume at startup
after checksum verification, then applies the mandatory `remote-bridge.js` and
the Marketplace custom app as the `spike` user. Progress is shown in the
browser. The apply step also fetches Spicetify's remote CSS map; runtime setup
is pinned at the client/CLI level, not byte-for-byte for that map. The agent has
no runtime extension manager and never downloads or applies arbitrary
extensions.

## Run

For manual experiments, use a separate copy of a logged-in profile. Never point
this at the live control deployment profile. The machine-ID volume is required
for the copied login to decrypt.

```sh
docker volume create spx-shared
docker run --rm -u 0 \
  -v spx-shared:/run/audiocontrol \
  debian:trixie chown 1000:1000 /run/audiocontrol

docker run -d --name spotify-spicetify \
  --user spike --workdir /home/spike \
  --memory 2g --memory-swap 4g --cpus 2.0 --shm-size 1g \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 \
  -v spx-config:/home/spike/.config/spotify \
  -v spx-cache:/home/spike/.cache/spotify \
  -v spx-data:/home/spike/.local/share/spotify \
  -v spx-machine:/var/lib/dbus \
  -v spx-shared:/run/audiocontrol \
  -e LIFECYCLE_TOKEN="$(openssl rand -hex 32)" \
  spotify-spicetify:dev
```

No VNC port is published. The temporary noVNC recovery session is created by
`POST /desktop/start` on the agent's authenticated Unix socket, proxied through
`GET /desktop/vnc/` and closed explicitly or by its hard TTL (15 minutes at
most).

The container entrypoint generates both bridge tokens per run and writes them
into the shared volume; no bridge token is passed in the environment. The
control container reads the socket token from
`/run/audiocontrol/bridge.token`.

The bridge socket is `/run/audiocontrol/bridge.sock` (mode 0660) in the shared
volume. The control service mounts the shared volume read-only. After setup,
it calls this socket using the per-run token in `/run/audiocontrol/bridge.token`.
The supervisor starts the bridge with every session. Basic playback stays
available while the bridge reconnects.

## Marketplace and bridge

The public images do not include Marketplace. Runtime setup installs the
official pinned Marketplace v1.0.12 custom app from the release zip, verifies
the pinned checksum and fails if the download does not match. Marketplace is
installed into `/home/spike/.config/spicetify/CustomApps/marketplace` in the
local persisted volume and referenced by the generated client index when
Spicetify is applied during startup setup. The agent has no runtime marketplace
or extension manager: there is no catalog, no toggle endpoint, no download and
no apply of arbitrary extensions at runtime. Changing what is installed means
updating the pinned runtime inputs and re-verifying the runtime.

The `audio-share-bridge` extension (`remote-bridge.js`) is mandatory. The
container entrypoint replaces its baked `__BRIDGE_TOKEN__` placeholder with a
per-run token and writes a `0640` socket token to the shared volume. The agent
never rewrites or disables the bridge.

Marketplace entries run with the full authority of the signed-in Spotify
account. Ad-blocking, subscription/entitlement bypass and unreviewed third-party
code remain out of scope. Treat the locally installed Marketplace as a
laboratory surface, not as a supported distribution channel.

## Bridge API

```sh
SOCK=/run/audiocontrol/bridge.sock
TOKEN="$BRIDGE_SOCKET_TOKEN"

curl --unix-socket "$SOCK" -H "Authorization: Bearer $TOKEN" \
  http://localhost/api/status

curl --unix-socket "$SOCK" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"op":"play","params":{"uri":"spotify:track:..."}}' \
  http://localhost/api/call
```

Allowlisted operations: `search`, `play`, `liked`, `trackLiked`,
`setTrackLiked`, `lyrics`, `playlists`, `playlistTracks`, `home`, `artist`,
`album`, `dailyMixes`, `recent`, `history`, `queueAdd`, `queueList`, `getShuffle`,
`setShuffle`, `playerState`, `session`. Search, liked songs, playlists, playlist
tracks, recent history, the queue, `home`, `artist` and `album` use the client's
own exposed definition/Platform APIs. `artist` accepts only a validated
`spotify:artist:...` URI, calls the pinned client's `queryArtistOverview`
definition, resolves bounded popular track URIs through `getArtistNameAndTracks`
and `getTrack` (mapping `firstArtist`/`otherArtists` credits and legacy
`artists` shapes without guessing missing credits), and returns normalized
profile, top-track, album and related artist fields with artwork restricted to
Spotify CDN hosts. `album` accepts only
a validated `spotify:album:...` URI with bounded `offset`/`limit` paging (default
and maximum 50), calls `getAlbum`/`queryAlbumTracks`, and returns normalized
release metadata, artist links, copyright lines and ordered tracks with an
explicit `playable: false` only when Spotify marks a track unplayable. Both
return honest `available: false` states with allowlisted
`unsupported`/`not_found`/`unavailable` reasons (only explicit `NotFound` is
`not_found`; unknown shapes are retryable `unavailable`) and never expose raw
GraphQL diagnostics or payloads. Both operations use bounded total budgets
(artist 4 s including concurrent overview/top-track reads and bounded hydration;
album 3.4 s) and stop optional track work at the deadline; the artist result
carries `topTracksDegraded: true` when optional popular tracks time out or are
missing. Lazy definition loading only borrows the `/` or `/search` route and
restores the previous route only if it is still the borrowed route. The control
API exposes them at `GET /api/artist` and `GET /api/album`; both return
allowlisted normalized fields only. `home` calls the root `home` persisted definition
with the pinned client's variables and returns normalized `{title, items}`
shelves whose cards are limited to playable `playlist`/`album`/`artist`/`track`/
`episode` URIs (no ads, promotions, shorts or recently played). `dailyMixes` is
the legacy experimental `browsePage` probe and is not used by control; the
control UI reads the shelves through `GET /api/recommendations` and degrades to
the existing Home when shelves are unavailable. `lyrics`
accepts only a validated `spotify:track:…` URI and calls Spotify's own
color-lyrics v2 endpoint through `Spicetify.CosmosAsync.get`, normalizing
`LINE_SYNCED`/`UNSYNCED` lines into bounded text and timestamps (or an
allowlisted unavailable reason). No third-party lyrics provider is used.
`playlistTracks` accepts only validated
`spotify:playlist:…` URIs and bounded
`offset`/`limit` pagination through `Platform.PlaylistAPI.getContents`.
`history` accepts bounded `offset`/`limit` paging over the full list returned by
`Platform.PlayHistoryAPI.getContents`, preserves repeated plays, and reports the
actual returned total/`hasMore`.
The bridge rejects unknown operations, never accepts arbitrary URLs or code, and
caps request/response sizes. Results are normalized to allowlisted fields (no
raw GraphQL payloads), and the session token is never returned. The first
`search` may navigate the client to `/search` so the lazy definition registers;
a production integration should preload it or use a supported interface.
Discovery of internal API names was done during initial validation and is not
part of the shipped allowlist.

## Extra notes

- Spicetify patches `Apps/xpui.spa`; the runtime is tied to the pinned Spotify
  version. A client update invalidates the patch and the bridge; update the
  pinned inputs and re-verify. Roll back with `AUDIO_SHARE_VERSION` in release
  Compose, or by restoring the previous images and checkout.
- After applying Spicetify, runtime setup locks the generated index, parent
  directories and bridge template. Startup injects a fresh credential into the
  existing bridge file. Do not run a second apply at runtime.
- Marketplace code has the full authority of the logged-in client. Installing
  it does not verify third-party extensions. Remote code may change after
  installation.
- The client's desktop session token was **not** copied, logged or exposed by
  the bridge. The observed 429/400 results show why a naive Web API bridge is
  not viable.

# Control frontend

React + TypeScript control UI for the `audiocontrol` service. It is built with
Vite, Tailwind CSS and `@ui-sdk/react` behaviors, with Lucide icons and bundled
Inter and Space Grotesk variable fonts (SIL OFL-1.1; see
[`THIRD_PARTY_NOTICES.md`](../../../THIRD_PARTY_NOTICES.md)). The Balanced layout keeps the player on the right above 850px.
Smaller screens use the expandable mini-player and bottom navigation.

## Layout

- `src/store/ControlStore.ts` — single playback/session engine (listener lease,
  SSE, audio recovery, intent ordering, playback commands, discovery caches and
  UI notice state) ported from the tested control implementation.
- `src/services/` — API client, storage keys/helpers and pure playback/display
  helpers.
- `src/components/` — shell, navigation, artwork, rows, cards, transport and
  dialogs (including the full-screen charcoal/lime `LyricsOverlay`).
- `src/views/` — Home, Search, Library, Queue, Settings and Now Playing.
- `src/test/setup.ts` — jsdom/ui-sdk test stubs.

The Go server embeds `frontend/control/index.html`, `frontend/control/login.html`,
`frontend/control/desktop.html` and `frontend/control/static`. The build script writes
the Vite output into `frontend/control/static/assets`, copies the generated
`index.html` to `frontend/control/index.html`, and leaves hand-authored static
files (`login.html`, `style.css`, `desktop.*`, icons, manifest and fonts) in
place.

## Playback transport and connection details

Settings → Playback → Playback transport stores one per-browser preference in
`localStorage["ra_transport_preference"]`:

- **Auto** (default when the key is absent) starts playback with WebRTC when
  the browser and server support it, otherwise HTTP. It never changes the saved
  preference.
- **HTTP only** always uses the existing `/stream` transport and never creates
  a peer connection.
- **WebRTC** is explicit. It never silently falls back to HTTP: sustained
  trouble or failure keeps the preference selected, shows a persistent notice,
  and offers an actionable **Switch to HTTP** button (also available in
  Connection details).

Legacy `ra_webrtc_preferred = "1"` (or `"true"`) maps to explicit WebRTC;
writes set that old key to `"1"` only for explicit WebRTC and remove it for
Auto/HTTP so older readers stay correct. Absent storage maps to Auto.

Auto watches inbound WebRTC `getStats()` samples over a rolling ~10 s window
(bounded against sparse/stale stretches) using interval deltas, not lifetime
totals. At least 3% packet loss (`packetsLost` / lost + received) or at least
3% concealed audio samples (`concealedSamples` / `totalSamplesReceived`)
switches playback to HTTP on the same lease with a short reason banner and a
30 s cooldown, but only with enough evidence (at least 50 packets / 4800
samples); tiny samples stay measuring. Counter resets, stale gaps, missing
reports and visibility resume start a fresh window and missing fields stay
unavailable instead of becoming zero. After cooldown, Auto retries WebRTC only
at a safe transport boundary (pause → resume, new playback/recovery, track
change, takeover), validating a deferred track boundary against the current
track key; failed retries grow the cooldown exponentially up to 5 minutes. A
stable 60 s WebRTC session resets the backoff. The return banner is shown only
after real WebRTC audio is playing, never when an offer merely succeeds.

The player three-dot menu has **Connection details** (the permanent transport
label is gone). The compact dialog compares the saved preference with the
actual live transport and reports packet loss, jitter, jitter buffer and
concealment. HTTP, missing, still-measuring, and stale (over 3 s old) states are
labelled honestly. Opening the dialog only reads store state and never restarts
or interrupts playback; focus enters the dialog and returns to the player menu
on close, and a dialog-local timer marks live stats stale without store-wide
notifications. `src/services/webrtc.ts` holds the pure stats-window
helpers; `src/store/ControlStore.ts` owns the transport state machine and
`src/components/ConnectionDetailsDialog.tsx` renders the dialog.

## Player gestures, artwork palette and row actions

- **Artwork palette:** a single `ArtworkTheme` owner applies the current
  cover's palette and resets document variables on teardown. It samples at
  24x24 with `crossOrigin="anonymous"` and `referrerPolicy="no-referrer"`, keeps
  only CSP-allowed artwork requests, and derives dark panel surfaces, muted
  glows and an accent color. Both panel text tokens keep at least 4.5:1 contrast
  and the accent stays readable on the tinted panel. Missing artwork, network
  failures, timeouts, tainted canvases (no CORS header), mid-grey and other
  monochrome covers fall back to the charcoal/lime theme (`#303133`/`#1b1d1e`
  with `#d8f36a`). Only successful palettes are cached (128 entries); transient
  failures remain retryable, requests are deduplicated in flight, and stale
  extractions never overwrite a newer track.
- **Swipe gestures:** swiping the full-player artwork left advances and right
  goes to the previous track; swiping down at the top scroll position dismisses
  the mobile player (a scrolled panel keeps scrolling). The mini-player accepts
  only swipe up to expand: horizontal mini swipes never skip, and swipes
  starting on transport/queue buttons are excluded. Gesture surfaces reserve
  only their custom axis with `touch-action` (artwork and track rows use
  `pan-y pinch-zoom`, the mini-player uses `pinch-zoom`), ignore multi-touch
  pinch starts and drop cancelled gestures. Taps, vertical scrolling, pinch
  zoom, seek and volume controls remain untouched.
- **Double-tap like:** double-tapping (or double-clicking) the artwork calls
  the like-only store path: it never unlikes, waits for the server's confirmed
  `{uri, liked:true}` response, ignores mismatches/failures, and guards against
  stale tracks or delayed pipeline updates. A 401 during like mutations resets
  the busy state to failed instead of leaving the heart stuck. A subtle heart
  fades over the artwork only after confirmation; the existing heart button
  still toggles like/unlike and retries reads explicitly. Reduced motion shows
  a static brief heart without the scale animation.
- **Transitions:** artwork changes crossfade from the previous cover in both
  the full player and mini-player (the fallback no longer covers the old cover
  while the new image loads); palette custom properties transition over 600ms.
  Progress ticks do not remount artwork or replay animations.
- **Initial-load skeletons:** Home, Library, Search, Queue, playlist loading
  and artist/album detail loading show visual-only skeletons (with the nearby
  status line carrying the accessible announcement) only while their first
  payload is missing. Cached unavailable responses never show skeletons; search
  visibility uses an explicit in-flight flag rather than matching status copy;
  Queue hides its empty Now playing/Next up/Queued headings during its first
  load. Pull-to-refresh, background refreshes, load-more and later searches
  keep existing content visible.
- **Long-press rows:** holding a playable song row for 450ms opens the track
  sheet; moving more than 8px or cancelling the touch cancels the hold so
  scrolling is unaffected. A short capture-phase click guard blocks delayed or
  synthetic click-through onto the newly opened sheet and row (including
  Safari after release) without affecting the ellipsis options button or
  `ContextMenu`/`Shift+F10` keyboard paths. The sheet offers Play now,
  Add/Remove from queue (where available), and Go to artist/album when the
  track carries those names. Lookups keep the sheet open with pending feedback
  and disabled actions, require an exact artist match or exact album + artist
  match, open the real detail page, and otherwise fall back to Search; stale
  responses are discarded by lookup sequence, view, search sequence and the
  actual top detail identity. No new permissions are added. Trusted clicks on
  playback controls keep the existing subtle 8ms `navigator.vibrate` cue on
  supported devices, suppressed when reduced motion is requested.

## Local workflow

```powershell
cd frontend/control/client
npm ci
npm run typecheck
npm test
npm run build
```

Use `npm run dev` for the Vite dev server on `http://127.0.0.1:5173`; API,
stream, health, login and desktop requests proxy to `CONTROL_DEV_ORIGIN`
(default `http://127.0.0.1:8090`). Never target the live stack with mutating
browser tests.

The Docker `control` target rebuilds the frontend in a digest-pinned Node stage
using `npm ci` and `npm run build`, then copies the generated files into the Go
build stage. This keeps deployment builds reproducible from the committed
lockfile.

## Regression checks

Browser suites run against isolated mock/synthetic containers, never 8090:

- `tests/browser/control.spec.js` (`playwright.control.config.js`) — functional
  UI, auth, discovery, lifecycle and listener-lease contracts.
- `tests/browser/visual.spec.js` (`playwright.visual.config.js`) — 390x844 and
  1440x900 layout, state, touch/swipe and screenshot captures in
  `tests/browser/artifacts/overnight/`.
- `tests/browser/release-features.spec.js`
  (`playwright.release-features.config.js`) — focused touch and media-query
  browser checks for swipe gestures, long-press click-through safety,
  double-tap like-only, artwork palette fallback, initial skeletons and reduced
  motion, without screenshot captures.
- `tests/browser/phase3-reliability.spec.js` (`playwright.phase3.config.js`) —
  stream cuts, recovery windows, SSE loss, intent ordering and takeover.
- `tests/browser/phase5-desktop.spec.js` (`playwright.phase5.config.js`) —
  temporary desktop settings/viewer flow and narrow-phone overflow.

`npm test` runs Vitest parity tests for playback helpers, storage keys and
mounted UI contracts, plus the ui-sdk agent snapshot/action test.
`src/store/webrtc.test.tsx` and `src/services/webrtc.test.ts` cover Auto/HTTP/
explicit preference migration, rolling-window loss/concealment detection,
cooldown/backoff and safe-boundary retries, explicit-WebRTC
trouble actions, stats/pause/takeover resets, Connection details states and
non-interrupting dialog opening. `lyrics.test.tsx` covers Spotify-only lyrics
parsing, synced highlight/seek/follow, manual-scroll pause, swipe/back/Escape
dismissal, plain/unavailable/retry states, stale requests and track switches.

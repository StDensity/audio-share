# Tabbed control UI browser tests

`control.spec.js` covers the tabbed mobile control app (`frontend/control/*`) with
the mock playback provider, its deterministic discovery fixtures and synthetic
audio. No Spotify account, remote artwork host or successful audio decode is
required.

The suite runs in two Chromium projects:

- `mobile` — 390x844, includes the two mobile-only layout checks.
- `desktop` — 1280x720.

## Run against an isolated container

The live stack owns port 8090. Always start a separate test container on an
unused port such as 8190 and never stop, recreate or remove the live
containers/volumes.

From the repository root (PowerShell):

```powershell
docker build --target control -t remote-audio-control:ui-test .
docker run -d --rm --name rac-ui-test -p 127.0.0.1:8190:8090 `
  -e APP_ENV=development -e CONTROL_PROVIDER=mock -e AUDIO_SOURCE=synthetic `
  -e CONTROL_TOKEN=dev-insecure-control-token-change-me `
  remote-audio-control:ui-test
```

Wait for the service, then run the suite from `tests/browser`:

```powershell
$deadline = (Get-Date).AddSeconds(60)
do {
  try { Invoke-RestMethod http://127.0.0.1:8190/healthz -TimeoutSec 2 | Out-Null; break }
  catch { Start-Sleep -Milliseconds 500 }
} while ((Get-Date) -lt $deadline)

$env:CONTROL_BASE_URL = 'http://127.0.0.1:8190'
npx playwright test -c playwright.control.config.js
```

The config defaults to `http://127.0.0.1:8190` and refuses port 8090, so the
suite cannot accidentally mutate the live stack.

Remove only the test container when finished (the image can stay):

```powershell
docker rm -f rac-ui-test
```

`playwright.control.config.js` reads `CONTROL_BASE_URL` (default
`http://127.0.0.1:8190`) and `CONTROL_TOKEN` (default
`dev-insecure-control-token-change-me`). Always use the control config for
these isolated mock/synthetic tests; the default `npm test` targets it too.

## Visual and functional validation

`visual.spec.js` runs the same isolated mock container in two viewports:
**390×844** (mobile) and **1440×900** (desktop). It renders and captures Home,
Search (loading/empty/results/no-results/error), Library, Queue, the mini player
and full player, long titles, missing artwork, unavailable and stopped/starting
lifecycle states, bridge-unavailable discovery and the login-required overlay.
The login-required QR and error/lifecycle states come from route fixtures, never
a live Spotify login.

Run it from `tests/browser`:

```powershell
$env:CONTROL_BASE_URL = 'http://127.0.0.1:8190'
$env:CONTROL_TOKEN = 'dev-insecure-control-token-change-me'
npx playwright test -c playwright.visual.config.js
```

Screenshots are written to `tests/browser/artifacts/overnight/` (ignored by
git) and attached to the report. The project also asserts no horizontal
overflow, that the fixed mini player and tab bar do not cover the last content
row, and that the player transport controls stay visible and non-overlapping.

## What the mock fixtures provide

`CONTROL_PROVIDER=mock` serves both a playback snapshot and deterministic
discovery data:

- Playback: `Mock Track One` / `Mock Track Two` / `Mock Track Three`.
- Discovery tracks: `Discovery Track A/B/C`.
- Artists: `Mock Ensemble`, `Another Fixture`.
- Albums: `Fixture Album`, `Fixture Album Two`.
- Playlists: `Fixture Playlist One`, `Fixture Playlist Two`.
- Search for `fixture` matches every discovery group.
- Search for `ratelimit` returns HTTP 429 with `Retry-After: 2`.

The mock Spotify player reports lifecycle `unavailable` (there is no agent), so
discovery still works in this configuration by design.

## Coverage

- Login, sign-out and Home discovery loading.
- Navigation between Home, Search and Library, the queue dialog, and the
  transition between the mini player at 850px and the desktop player at 851px.
- Mini player play/pause, expansion to `#view-player` and back to the
  originating tab.
- Player metadata, artwork fallback, play/pause, next/previous, repeat, seek
  and volume.
- Settings transport preference (`Auto` default, `HTTP only`, WebRTC
  availability honesty and persisted reload) and the Now Playing three-dot
  **Connection details** dialog (no permanent transport label, honest HTTP
  metric states, and playback continuity while opening/closing).
- Search debounce (one request per settled query), grouping, empty and
  no-results states, and the 429 retry countdown.
- Library liked/playlists switching and playlist playback; queue add from the
  library and remove from the queue dialog.
- Keyboard/focus activation of tab buttons.
- Provider failure modes: unavailable, stale, lifecycle start/ready/stop,
  login-required overlay and login QR recovery/retry/refresh.
- Unexpected `console`/`pageerror` output; known media, login-QR and the
  intentional search-429 resource errors are filtered as expected noise.

## Mock fixture behaviour

- A mock discovery `play` is mirrored into the mock playback provider, so
  `POST /api/play-uri` changes `GET /api/state` and the mini/full player titles
  exactly as the real MPRIS provider does. No state stubbing is needed for the
  search-play journey.
- The tabbed DOM (`.tabbar`, `.mini-player`, `.views`, `.login-overlay`) is
  styled by the shipped stylesheet; the suite runs without layout overrides.

## Control frontend build

The control UI is a React + TypeScript Vite app in `frontend/control/client`
(Tailwind, `@ui-sdk/react` behaviors, Lucide, bundled Inter and Space Grotesk
fonts). Before
running the isolated container tests, rebuild the frontend and image from the
repository root:

```powershell
cd frontend/control/client
npm ci
npm run typecheck
npm test
npm run build
cd ../../..
docker build --target control -t remote-audio-control:ui-test .
```

The Docker `control` target also rebuilds the frontend from the committed
lockfile in a pinned Node stage. The frontend build writes hashed assets into
`frontend/control/static/assets` and refreshes `frontend/control/index.html`; local
verification steps and architecture notes are in
`frontend/control/client/README.md`.

## Focused release feature suite

`release-features.spec.js` (`playwright.release-features.config.js`) runs
real-browser touch and media-query checks against the same isolated mock
container on `CONTROL_BASE_URL` (default `http://127.0.0.1:8190`; port 8090 is
refused) in the 390x844 and 1440x900 projects. It does not write screenshots.

```powershell
$env:CONTROL_BASE_URL = 'http://127.0.0.1:8190'
$env:CONTROL_TOKEN = 'dev-insecure-control-token-change-me'
npm run test:release-features
```

It covers mini-player horizontal-swipe/control exclusions and swipe-up expand,
full-player artwork horizontal skip and top-only downward dismiss, long-press
cancel on movement plus click-through suppression with context-menu/options/
keyboard alternatives, double-tap like-only confirmation (never unlike; the
heart button remains the explicit toggle), CORS artwork palette extraction with
monochrome/missing fallback, Home/Search/Library/Queue initial-load skeletons
and refresh retention, and reduced-motion animation/haptic suppression with the
normal-motion cues restored.

## Other integration suites

Run each command from `tests/browser` against its own isolated mock control container. Use the mock container command above with the specified name and loopback port. Clear `CONTROL_BASE_URL` first so each config uses its own default.

| Command | Service |
| --- | --- |
| `npm test` | Mock control on 18190+ (never 8090), same isolated suite |
| `npm run test:phase5` | Mock control on 18128 with intercepted desktop APIs |
| `npm run test:release-features` | Mock control on 18190+ (never 8090) |
| `npx playwright test -c playwright.phase3.config.js` | Mock control named `rac-phase3` on 8191. The last test restarts this container. |
| `npx playwright test -c playwright.phase3-latency.config.js` | Mock control on 8192 plus a second instance on 8193 with `LISTENER_GRACE=1s` and `LISTENER_RECOVERY_WINDOW=5s` |
| `node track-switch-fix.js 8192 <label>` | Mock control on 8192 (or another isolated port; never 8090) for the track-switch measurement harness |

The latency suite writes measurements to `test-results/phase3-latency/` and
writes screenshots to the git-ignored `artifacts/phase-3-screenshots/`
directory.

`track-switch-fix.js` measures track selection, rapid switching, bounded muted
fallback, paused selection, pending-pause, takeover, and offline/online
recovery against an isolated mock/synthetic control container. It writes JSON
reports under the git-ignored `artifacts/track-switch-fix/` directory and uses
the same visible mini/full player controls as the current responsive UI.

# Contributing

Thanks for helping improve Remote Audio. For substantial changes, open an issue
first to discuss the approach. Keep pull requests focused and include tests for
behavior changes.

## Local development stack

Requirements: Docker with Compose on a host that can run the Linux AMD64 Spotify
Desktop runtime. The development Compose file builds the development images
from this checkout, uses development-only tokens, and publishes HTTP only on
loopback.

```sh
docker compose -f compose.dev.yaml up --build -d
```

Open <http://127.0.0.1:18091> and sign in with the development control token
`dev-insecure-control-token-change-me` documented in `compose.dev.yaml`. This
fixed token is **for local development only**. Do not expose the development
stack to your LAN or the internet. Compose creates separate development volumes
and images under the `audio-share-dev` project. You will need to sign in to
Spotify once for this profile. Use `DEV_CONTROL_PORT` to change the local port.

Check service health and stop the stack:

```sh
curl -fsS http://127.0.0.1:18091/healthz
docker compose -f compose.dev.yaml down
```

For the production/self-hosted install paths, see [docs/installation.md](docs/installation.md)
and [docs/configuration.md](docs/configuration.md). Release Composes use the
public GHCR images; source checkouts build locally with `docker compose up -d --build`.

## Development checks

Run the checks relevant to your change:

```sh
go test ./...
go vet ./...
node --test deploy/spicetify/remote-bridge.test.js
```

For the web client:

```sh
cd frontend/control/client
npm ci
npm test
npm run typecheck
npm run build
```

For Docker Compose and release files:

```sh
docker compose config --quiet
docker compose -f compose.dev.yaml config --quiet
node --test tests/compose/compose.test.mjs scripts/render-portable-compose.test.mjs
```

For Android (JDK 17, Android SDK Platform 37.2 and Build-Tools 36.0.0):

```sh
cd android
./gradlew --no-daemon testDebugUnitTest :app:assembleDebug
```

For the website (from the repository root; Node.js 26):

```sh
cd website
npm ci
npm run check
npm run build
npx playwright install chromium
npm test
```

## Keep contributions safe to publish

- Never commit tokens, credentials, signing keys, profile data, backups, private
  deployment records, or screenshots containing personal content.
- Do not add Spotify, Spicetify, Marketplace, or other proprietary application
  binaries to the repository or public images.
- Preserve upstream licenses and notices for bundled assets and dependencies.
- Do not include real account or media data in tests; use synthetic fixtures.
- Avoid changing deployment infrastructure or production-facing defaults without
  documenting the security impact.

## Pull requests

Explain the user-visible change, note any API or compatibility impact, and list
the commands used to validate it. If a check cannot be run locally, say why.

# Contributing

Thanks for helping improve Remote Audio. For substantial changes, open an issue
first to discuss the approach. Keep pull requests focused and include tests for
behavior changes.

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
- Do not add Spotify, Spicetify, or other proprietary application binaries.
- Preserve upstream licenses and notices for bundled assets and dependencies.
- Do not include real account or media data in tests; use synthetic fixtures.
- Avoid changing deployment infrastructure or production-facing defaults without
  documenting the security impact.

## Pull requests

Explain the user-visible change, note any API or compatibility impact, and list
the commands used to validate it. If a check cannot be run locally, say why.

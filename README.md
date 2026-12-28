# Remote Audio

Remote Audio is a self-hosted system for running Spotify Desktop on a Linux computer you control and listening to or controlling it from a browser or Android phone. It includes a Go control service with the shared Ogg/Opus streaming engine, a React control web client, and a native Android app. Playback defaults to Auto, which tries WebRTC when available and falls back to HTTP.

The Spotify Desktop setup uses third-party software and is independent of Spotify and Spicetify; no Spotify or Spicetify binaries are included. A new install uses one fully featured Spotify mode after an explicit first-run acknowledgement (MPRIS transport plus Spicetify discovery, search and library), with safe playback fallback if discovery is unavailable. Existing installations and secrets are preserved, and discovery is not silently enabled on upgrade.

> **Project status:** Active development. Automated tests cover the Go services, bridge, web client and Android JVM layer. Hardware-specific audio, network, and Android behavior still needs validation on your own setup. This project is not affiliated with Spotify.

[Documentation](docs/README.md) · [Quick start](docs/installation.md)

## Platform compatibility

Spotify and Spicetify use **Linux AMD64** binaries.

| Host | Status |
| --- | --- |
| Ubuntu or Debian (x86-64) | Works |
| Windows 11 (x86-64, Docker Desktop) | Works |
| macOS (Intel or Apple silicon) | Untested |
| Linux on ARM | No native image |

## Quick start: Docker

Open a terminal on the computer running Docker. Run these three commands in order.

```sh
git clone https://github.com/StDensity/audio-share.git remote-audio
cd remote-audio
docker compose up -d
```

Docker builds the images and starts the containers in the background. The first build can take several minutes.

Run this command from the same folder to find your one-time setup code.

```sh
docker compose logs control
```

On the same computer, open <http://127.0.0.1:18090>. Enter the code, review the notice and select **Enable discovery and continue**. Keep the code private.

To read the control token for Android:

```sh
docker compose exec control cat /var/lib/audiocontrol/control-token
```

If a GitHub release includes `compose.yaml`, you can download it into an
empty folder and run `docker compose up -d` there. Docker builds the images
locally from the tagged source. You don't need to set a version in `.env`.

### Connect your phone

1. Install the latest Android APK from [GitHub Releases](https://github.com/StDensity/audio-share/releases).
2. Use [Tailscale](https://tailscale.com/) or another private access service to give Remote Audio an HTTPS URL your phone can reach. [Configure Remote Audio to accept that URL](docs/configuration.md#private-https).
3. In the app, enter your **Server URL** and **Control token**, then tap **Sign in**.

## Quick start: local development

Requirements: Docker with Compose on a host that can run the locally built Linux AMD64 Spotify Desktop runtime. The development Compose file builds the combined Spicetify and control images from this checkout, uses development-only tokens, and publishes HTTP only on loopback.

```sh
docker compose -f compose.dev.yaml up --build -d
```

Open <http://127.0.0.1:18091> and sign in with the development control token `dev-insecure-control-token-change-me` documented in `compose.dev.yaml`. This fixed token is **for local development only**. Do not expose the development stack to your LAN or the internet. Compose creates separate development volumes and images under the audio-share-dev project. You will need to sign in to Spotify once for this profile. Use DEV_CONTROL_PORT to change the local port.

Check service health and stop the stack:

```sh
curl -fsS http://127.0.0.1:18091/healthz
docker compose -f compose.dev.yaml down
```

## Components

- **Control service** — playback, queue, search, library, lyrics, optional MPRIS integration and the shared Ogg/Opus streaming engine.
- **Web client** — React/TypeScript control UI, built from `frontend/control/client` and served by the control service.
- **Android app** — Kotlin/Jetpack Compose client with Media3 playback and optional WebRTC transport. See [Android build instructions](android/README.md).
- **Spotify Desktop setup** - locally built Spotify Desktop, Spicetify, and Remote Audio control services. See the [setup notes](docs/integrations-and-terms.md) and [Compose and configuration guide](docs/configuration.md).
- **WebRTC transport** - see [WebRTC settings](docs/configuration.md#webrtc-transport) if Docker cannot see your computer's private address.

## Compose files

| Use case | Compose file | Notes |
|---|---|---|
| Default Spotify Desktop + control stack | `compose.yaml` | Project name `audio-share`; builds locally from source with tag/version `prod`; control HTTP on `127.0.0.1:${CONTROL_PORT:-18090}`; first-run browser setup on loopback. |
| Local development stack | `compose.dev.yaml` | Project name `audio-share-dev`; same Spotify stack with development overrides (tag/version `dev`, dev tokens, loopback plain HTTP, secure cookie off). Never expose it. |
| Release portable file | `compose.yaml` from GitHub Releases | Generated ignored artifact with Git build contexts pinned to release tag `vX.Y.Z` and image tags/binary version `vX.Y.Z`; never a third tracked Compose file. |

Before switching an existing installation to the new Docker project name, follow the [upgrade steps](docs/configuration.md#keeping-existing-sessions) to keep your paired devices and sessions.

## Build and test

```sh
go test ./...
go vet ./...
node --test deploy/spicetify/remote-bridge.test.js
node --test tests/compose/compose.test.mjs scripts/render-portable-compose.test.mjs

cd frontend/control/client
npm ci
npm test
npm run typecheck
npm run build

cd ../../../android
./gradlew --no-daemon testDebugUnitTest :app:assembleDebug

cd ..
docker compose config --quiet
docker compose -f compose.dev.yaml config --quiet

cd website
npm ci
npm run check
npm run build
npx playwright install chromium
npm test
```

The Android build requires JDK 17 and Android SDK Platform 35. GitHub Actions runs these checks on pushes and pull requests.

## Security and privacy

- Never commit `.env` files, generated runtime overlays, tokens, signing keys, account profiles, backups, or private deployment records.
- The development Compose stack is for localhost: it uses development tokens, loopback HTTP and secure cookies disabled. For a hardened Docker install use `compose.yaml`; the first browser setup requires the one-time code printed in the local control logs, and the setup claim is one-time and same-origin/host checked.
- The Spotify setup is a self-hosting option that runs Spotify Desktop and Remote Audio together. New installs use one fully featured mode after an explicit acknowledgement; existing MPRIS-only installations are preserved. WebRTC uses a private UDP path. HTTP playback works without it.
- This project is independent of Spotify and Spicetify. It does not include their application binaries. Do not publish images or backups containing third-party materials or your signed-in Spotify profile.
- Do not publish container images, profile data, or other proprietary Spotify/Spicetify artifacts.

See the [integration and terms notes](docs/integrations-and-terms.md), [SECURITY.md](SECURITY.md) for reporting security issues, [CONTRIBUTING.md](CONTRIBUTING.md) for development guidance, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled asset notices.

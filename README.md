# Remote Audio

Remote Audio is a self-hosted system for running Spotify Desktop on a Linux computer you control and listening to or controlling it from a browser or Android phone. It includes a Go control service with the shared Ogg/Opus streaming engine, a React control web client, and a native Android app. The optional WebRTC transport carries the same stream over an explicit tailnet IPv4/UDP path while HTTP remains available as the default and fallback.

The Spotify Desktop setup uses third-party software and is independent of Spotify and Spicetify; no Spotify or Spicetify binaries are included. MPRIS-only is the default, optional discovery is an explicit opt-in, and WebRTC is disabled by default.

> **Project status:** Active development. Automated tests cover the Go services, bridge, web client, CLI and Android JVM layer. Hardware-specific audio, network, and Android behavior still needs validation on your own setup. This project is not affiliated with Spotify.

[Documentation](docs/README.md) · [Get Spicetify Marketplace on your phone](docs/installation.md)

## Quick start: local development

Requirements: Docker with Compose on a Linux x86_64 host that can run the locally built Spotify Desktop runtime. The development Compose file builds the Spicetify and control images from this checkout, uses development-only tokens, and publishes HTTP only on loopback.

```sh
docker build -f deploy/spike/Dockerfile -t spotify-spike:dev .
docker compose -f compose.dev.yaml up --build -d
```

Open <http://127.0.0.1:18091> and sign in with the development control token `dev-insecure-control-token-change-me` documented in `compose.dev.yaml`. This fixed token is **for local development only**. Do not expose the development stack to your LAN or the internet. Compose creates separate development volumes and images under the audio-share-dev project. You will need to sign in to Spotify once for this profile. Use DEV_CONTROL_PORT to change the local port.

Check service health and stop the stack:

```sh
curl -fsS http://127.0.0.1:18091/healthz
docker compose -f compose.dev.yaml down
```

For a production-hardened local install on Ubuntu/Debian, follow the [installation guide](docs/installation.md) and run `./scripts/remote-audio install`. The installer creates `.env`, generates distinct secrets, builds the images, validates Compose, starts the MPRIS-only stack on loopback, and configures Tailscale Serve, an existing HTTPS reverse proxy, or a local loopback test. Optional discovery requires explicit acknowledgement; optional WebRTC takes an explicit tailnet IPv4 and UDP port and generates an ignored host-networking runtime overlay only while enabled.

## Components

- **Control service** — playback, queue, search, library, lyrics, optional MPRIS integration and the shared Ogg/Opus streaming engine.
- **Web client** — React/TypeScript control UI, built from `frontend/control/client` and served by the control service.
- **Android app** — Kotlin/Jetpack Compose client with Media3 playback and optional WebRTC transport. See [Android build instructions](android/README.md).
- **Spotify Desktop setup** — locally built Spotify Desktop, Spicetify, and Remote Audio control services. See the [setup notes](docs/integrations-and-terms.md) and [advanced Compose guide](deploy/phase2/README.md).
- **Optional WebRTC transport** — explicit opt-in via the installer (`--webrtc enable --webrtc-ip <tailnet-ipv4> --webrtc-udp-port <port>`), host networking only while enabled, HTTP default/fallback preserved.

## Compose files

There are two tracked Compose files; obsolete standalone/phase overrides were removed. The installer uses `compose.yaml` for every access mode and never adds tracked Compose files.

| Use case | Compose file | Notes |
|---|---|---|
| Default Spotify Desktop + control stack | `compose.yaml` | Project name `audio-share-phase2`; MPRIS-only default; control HTTP on `127.0.0.1:${CONTROL_PORT:-18090}`; WebRTC disabled. |
| Local development stack | `compose.dev.yaml` | Same Spotify stack with development overrides (builds images, dev tokens, loopback plain HTTP, secure cookie off). Never expose it. |
| Local loopback HTTP testing via installer | `compose.yaml` | Installer writes `CONTROL_COOKIE_SECURE=false` and loopback origin/hosts; never expose beyond the host. |
| Optional WebRTC | `compose.yaml` + generated ignored `.remote-audio.runtime.yaml` | Generated/removed by the installer only when WebRTC is explicitly enabled; host networking only while enabled. |

## Build and test

```sh
go test ./...
go vet ./...
node --test deploy/spicetify/remote-bridge.test.js

cd frontend/control/client
npm ci
npm test
npm run typecheck
npm run build

cd ../../../android
./gradlew --no-daemon testDebugUnitTest :app:assembleDebug

cd ..
bash tests/cli/remote-audio-test.sh

cd website
npm ci
npm run check
npm run build
npx playwright install chromium
npm test
```

The Android build requires JDK 17 and Android SDK Platform 35. The CLI suite uses mocked Docker/Tailscale commands and requires no live host changes. GitHub Actions runs these checks (including CLI, Compose config matrix, and website suites) on pushes and pull requests.

## Security and privacy

- Never commit `.env` files, generated runtime overlays, tokens, signing keys, account profiles, backups, or private deployment records.
- The development Compose stack is for localhost: it uses development tokens, loopback HTTP and secure cookies disabled. Use the installer for hardened configuration.
- The Spotify setup is a self-hosting option that runs Spotify Desktop and Remote Audio together. MPRIS-only is the default; Spotify discovery is an extra opt-in that uses internal client interfaces. Optional WebRTC is disabled by default and binds only an explicit tailnet IPv4 and UDP port with no wildcard ports.
- This project is independent of Spotify and Spicetify. It does not include their application binaries. Do not publish images or backups containing third-party materials or your signed-in Spotify profile.
- Do not publish container images, profile data, or other proprietary Spotify/Spicetify artifacts.

See the [integration and terms notes](docs/integrations-and-terms.md), [SECURITY.md](SECURITY.md) for reporting security issues, [CONTRIBUTING.md](CONTRIBUTING.md) for development guidance, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled asset notices.

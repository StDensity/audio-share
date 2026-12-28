# Remote Audio

Remote Audio is a self-hosted way to run Spotify Desktop on a computer you control and listen to or control it from a browser or Android phone. A Go control service streams shared Ogg/Opus audio and serves the React web client; a native Android app uses Media3 and optional WebRTC. Playback defaults to **Auto**, which tries WebRTC when available and falls back to HTTP.

<img src="website/public/assets/player.png" width="320" alt="Remote Audio playing a track on Android">

## Features

- **Browser and Android control** — play, pause, seek, volume, queue, search, library, playlists, lyrics and recommendations.
- **Shared audio** — Ogg/Opus streaming with Auto, HTTP-only or explicit WebRTC transport.
- **Android app** — Media3 playback, QR pairing for playback-only access, or control-token sign-in.
- **Spotify Desktop integration** — confirm the one-time notice to enable Spicetify discovery, search, library and queue, and open Marketplace from your phone to manage desktop extensions. Basic playback keeps working if discovery is unavailable.
- **Private-first defaults** — loopback-only control port, one-time browser setup claim, and a private HTTPS URL for phone access.
- **Updates on your schedule** — Settings shows versions and update notices; Docker and Android installs stay manual.

Remote Audio is independent of Spotify and Spicetify. Public images contain only Remote Audio components; Spotify, Spicetify and Marketplace are downloaded from pinned, verified upstream releases into a local volume at startup.

## Platform compatibility

Spotify and Spicetify use **Linux AMD64** binaries.

| Host | Status |
| --- | --- |
| Ubuntu or Debian (x86-64) | Works |
| Windows 11 (x86-64, Docker Desktop) | Works |
| macOS (Intel or Apple silicon) | Untested |
| Linux on ARM | No native image |

## Quick start

Install Docker with the Compose plugin. On Windows, start Docker Desktop in Linux container mode. Git is not required for the release install.

1. Download `compose.yaml` from [GitHub Releases](https://github.com/StDensity/audio-share/releases) into an empty folder.
2. Open a terminal in that folder and start the stack:

   ```sh
   docker compose up -d
   ```

   The first start pulls the public images and downloads pinned, verified Spotify, Spicetify and Marketplace releases into the runtime's local persisted volume. This can take several minutes; progress is shown in the browser.

3. Find your one-time setup code:

   ```sh
   docker compose logs control
   ```

4. On the same computer, open <http://127.0.0.1:18090>, enter the code, review the notice and select **Enable discovery and continue**.
5. Select **Start Spotify** and sign in with your Spotify account. Then open **Settings → Spotify Desktop → Manage Extensions** and select **Marketplace** inside Spotify Desktop.

If no release with `compose.yaml` is available yet, or you prefer to build locally, use the source checkout:

```sh
git clone https://github.com/StDensity/audio-share.git remote-audio
cd remote-audio
docker compose up -d --build
```

Then complete steps 3–5 above. Keep the setup code private.

### Connect your phone

1. Install the latest signed Android APK from [GitHub Releases](https://github.com/StDensity/audio-share/releases).
2. Use [Tailscale](https://tailscale.com/) or another private access service to give Remote Audio an HTTPS URL your phone can reach, and [configure that URL](docs/configuration.md#private-https).
3. Read your control token on the computer:

   ```sh
   docker compose exec control cat /var/lib/audiocontrol/control-token
   ```

4. In the app, enter your **Server URL** and **Control token**, then tap **Sign in**. For playback-only access, pair with the QR code instead; see [Android setup](docs/android.md).

Playback defaults to **Auto**. If you use Tailscale and want to try WebRTC, see [WebRTC with Docker](docs/configuration.md#using-tailscale-with-docker).

## Updates

- **Release install:** `docker compose up -d --pull always` updates both images. To pin or roll back, set `AUDIO_SHARE_VERSION=vX.Y.Z` in `.env` next to `compose.yaml`, then run the same command again.
- **Source checkout:** `git pull --ff-only`, then `docker compose up -d --build`.

Updates preserve your private volumes, state and `.env`. Back up those volumes and `.env` while stopped before updating, and keep the backups private. Web and Android Settings show versions and update notices, offer a manual check, and run automatic checks at most every 24 hours (which you can turn off). Checks read the latest stable GitHub Release; installs are manual, and Android downloads the signed release APK. No Docker socket is mounted.

## Security

- Keep setup codes, control tokens, `.env`, Spotify profiles, backups and logs private. Do not publish container images or backups containing third-party materials or signed-in Spotify data.
- The control port binds to host loopback by default. The first browser setup claim is one-time, rate limited and same-origin/host checked. Reach Remote Audio from your phone only through a private HTTPS endpoint.
- Public images exclude Spotify, Spicetify and Marketplace; the runtime downloads them from pinned, verified upstream releases into a local volume. See the [Spotify and Spicetify notes](docs/integrations-and-terms.md) and follow the terms that apply to your use.

## Documentation and links

- [Quick start](docs/installation.md)
- [Configuration, updates and backups](docs/configuration.md)
- [Android setup](docs/android.md)
- [Spicetify Marketplace](docs/marketplace.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Integration and terms notes](docs/integrations-and-terms.md)
- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [License](LICENSE)

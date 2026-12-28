# Quick start

Run Spotify Desktop in Docker on a computer that stays on, then listen to or control it from your browser or Android phone.

The public images (`ghcr.io/stdensity/audio-share-control` and `ghcr.io/stdensity/audio-share-runtime`) contain only Remote Audio components. Spotify Desktop, Spicetify and Marketplace are not included in the images. On first start, the runtime downloads pinned, checksum-verified upstream releases into its local persisted volume and shows progress in the browser.

## Platform compatibility

Spotify and Spicetify use **Linux AMD64** binaries.

| Host | Status |
| --- | --- |
| Ubuntu or Debian (x86-64) | Works |
| Windows 11 (x86-64, Docker Desktop) | Works |
| macOS (Intel or Apple silicon) | Untested |
| Linux on ARM | No native image |

## 1. Start Remote Audio

Install Docker with the Compose plugin. On Windows, start Docker Desktop in Linux container mode. Git is not required for the release install.

Download `compose.yaml` from [GitHub Releases](https://github.com/StDensity/audio-share/releases) into an empty folder. Open a terminal in that folder and run:

```sh
docker compose up -d
```

The first start pulls both public images and downloads the pinned Spotify, Spicetify and Marketplace releases into the runtime's local persisted volume. This can take several minutes; progress is shown in the browser after you complete the setup claim below. If no release with `compose.yaml` is available yet, use [Start from source](#start-from-source).

## 2. Open Remote Audio

Run this command in the same folder to find your one-time setup code.

```sh
docker compose logs control
```

On the same computer, open <http://127.0.0.1:18090>. Enter the code, review the notice and select **Enable discovery and continue**. Wait for startup downloads to finish if the browser shows progress. Keep the code private.

## 3. Sign in to Spotify

1. Select **Start Spotify** and use the login code to sign in to Spotify.
2. Open **Settings → Spotify Desktop → Manage Extensions** and select **Marketplace** inside Spotify Desktop.
3. Close the viewer and start a track.

## 4. Connect your phone

1. Install the latest signed Android APK from [GitHub Releases](https://github.com/StDensity/audio-share/releases).
2. Use [Tailscale](https://tailscale.com/) or another private access service to give Remote Audio an HTTPS URL your phone can reach. [Set that URL in Remote Audio](configuration.md#private-https).
3. See your control token by running this in the same folder on your computer. Keep it private.

   ```sh
   docker compose exec control cat /var/lib/audiocontrol/control-token
   ```

4. In the app, enter your **Server URL** and **Control token**, then tap **Sign in**. For playback-only access, [pair with the QR code](android.md#just-want-to-listen) instead.

Playback defaults to **Auto**. If you use Tailscale and want to try WebRTC, see [WebRTC with Docker](configuration.md#using-tailscale-with-docker).

## Start from source

If no release is published yet, or you prefer to build from a checkout, install [Git](https://git-scm.com/downloads) and Docker with the Compose plugin. On Windows, start Docker Desktop in Linux container mode.

```sh
git clone https://github.com/StDensity/audio-share.git remote-audio
cd remote-audio
docker compose up -d --build
```

Docker builds the images locally from the checkout and starts the containers in the background. The first build can take several minutes. Then complete steps 2–4 above.

- **Update a release install:** `docker compose up -d --pull always` updates both images. Set `AUDIO_SHARE_VERSION=vX.Y.Z` in `.env` to pin or roll back, then run the same command.
- **Update a source checkout:** `git pull --ff-only`, then `docker compose up -d --build`.

Updates preserve your private volumes, state and `.env`. See [updates and backups](configuration.md#updates-and-backups).

[Android setup](android.md) · [Troubleshooting](troubleshooting.md) · [All guides](README.md)

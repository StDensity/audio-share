# Quick start

Run Spotify Desktop in Docker on a computer that stays on, then open
Spicetify Marketplace from your phone.

## Platform compatibility

Spotify and Spicetify use **Linux AMD64** binaries.

| Host | Status |
| --- | --- |
| Ubuntu or Debian (x86-64) | Works |
| Windows 11 (x86-64, Docker Desktop) | Works |
| macOS (Intel or Apple silicon) | Untested |
| Linux on ARM | No native image |

## 1. Start Remote Audio

Install [Git](https://git-scm.com/downloads) and Docker with the Compose plugin.
On Windows, start Docker Desktop in Linux container mode.

Open a terminal on the computer running Docker. Run these three commands in order.

```sh
git clone https://github.com/StDensity/audio-share.git remote-audio
cd remote-audio
docker compose up -d
```

Docker builds the images and starts the containers in the background. The first build can take several minutes.

## 2. Open Remote Audio

Run this command from the same folder to find your one-time setup code.

```sh
docker compose logs control
```

On the same computer, open <http://127.0.0.1:18090>. Enter the code, review the notice and select **Enable discovery and continue**. Keep the code private.

## 3. Sign in to Spotify

1. Select **Start Spotify** and use the login code to sign in to Spotify.
2. Open **Settings → Manage Extensions** and select **Marketplace** inside Spotify Desktop.
3. Close the viewer and start a track.

## 4. Connect your phone

1. Install the latest Android APK from [GitHub Releases](https://github.com/StDensity/audio-share/releases).
2. Use [Tailscale](https://tailscale.com/) or another private access service to give Remote Audio an HTTPS URL your phone can reach. [Set that URL in Remote Audio](configuration.md#private-https).
3. In the app, enter your **Server URL** and **Control token**, then tap **Sign in**.

To see your control token, run this in the same folder on your computer. Keep it private.

```sh
docker compose exec control cat /var/lib/audiocontrol/control-token
```

Playback defaults to **Auto**. If you use Tailscale and want to try WebRTC, see [WebRTC with Docker](configuration.md#using-tailscale-with-docker).

[Android setup](android.md) · [Troubleshooting](troubleshooting.md) · [All guides](README.md)

# Configure Remote Audio

Docker Compose generates the tokens on first start. To customize the service, put your settings in `.env` next to `compose.yaml` and run `docker compose up -d` again. See the [example environment file](../.env.example).

Compose starts the Spicetify bridge automatically. Confirm the notice once during setup to use Spotify search, library and queue features. If the bridge goes offline, basic playback controls still work.

## Components

- **Control service** (`ghcr.io/stdensity/audio-share-control`; source builds tag it `remote-audio-control`) — playback, queue, search, library, lyrics, optional MPRIS integration and the shared Ogg/Opus streaming engine. It serves the React web client built from `frontend/control/client`.
- **Spotify Desktop runtime** (`ghcr.io/stdensity/audio-share-runtime`; source builds tag it `spotify-spicetify`) — Spotify Desktop with Spicetify and Marketplace installed into a local persisted volume at startup, plus the lifecycle agent, capture sidecar and loopback-only bridge. Public images exclude Spotify, Spicetify and Marketplace; startup downloads pinned, checksum-verified upstream releases and shows progress in the browser.
- **Android app** — Kotlin/Jetpack Compose client with Media3 playback and optional WebRTC transport. See [Android build instructions](../android/README.md).
- **Web client** — React/TypeScript control UI served by the control service; see the [frontend notes](../frontend/control/client/README.md).

The app checks GitHub for updates without access to the Docker socket. Run Docker commands on the host to install them.

## Compose files

| Use case | Compose file | Notes |
| --- | --- | --- |
| Release install | `compose.yaml` from GitHub Releases | Pulls the public `ghcr.io/stdensity/audio-share-control` and `ghcr.io/stdensity/audio-share-runtime` images. Defaults to `latest`; set `AUDIO_SHARE_VERSION=vX.Y.Z` in `.env` to pin or roll back. Project name `audio-share`; control HTTP on `127.0.0.1:${CONTROL_PORT:-18090}`; first-run browser setup on loopback. |
| Source checkout | tracked `compose.yaml` | Builds local `prod` images from the checkout. Project name `audio-share`; same loopback control port and first-run setup. |
| Local development | `compose.dev.yaml` | Project name `audio-share-dev`; same Spotify stack with development overrides (`dev` images, dev tokens, loopback plain HTTP on 18091, secure cookie off). Never expose it. |

Release Compose files are generated release assets attached to GitHub Releases and are not tracked in the repository. Keep `.env` next to `compose.yaml` when you replace the file.

## Private HTTPS

After local setup, tell Remote Audio which private URL to accept. For example, if you open `https://my-server.example.ts.net` on your phone, add these lines to `.env` and run `docker compose up -d` again.

```dotenv
CONTROL_ORIGIN=https://my-server.example.ts.net
CONTROL_ALLOWED_HOSTS=my-server.example.ts.net
```

Replace the example hostname with yours. Include a non-default port in both values. Use the HTTPS URL on your computer too after switching.

## Settings

| Setting | What to use |
| --- | --- |
| `AUDIO_SHARE_VERSION` | Release Compose only: image tag for both public images (default `latest`; set a tag such as `vX.Y.Z` to pin or roll back). |
| `UPDATE_CHECK_ENABLED` | Release/source server: set `false` to disable the web server's GitHub release metadata checks (default `true`; no update is installed automatically). |
| `CONTROL_ORIGIN` | Your private HTTPS origin (or a loopback HTTP origin for local use). |
| `CONTROL_ALLOWED_HOSTS` | The matching hostname (including a non-default port when present). |
| `CONTROL_TOKEN` | Optional legacy override. Leave blank on a fresh Docker install so a private token is generated and persisted in the `audiocontrol-state` volume (`docker compose exec control cat /var/lib/audiocontrol/control-token`). |
| `LIFECYCLE_TOKEN` | Optional legacy override. Leave blank on a fresh Docker install so the shared lifecycle token is generated on first start. |
| `CONTROL_COOKIE_SECURE` | Empty derives from the origin: Secure for HTTPS and plain for an explicit loopback HTTP origin. |
| `CONTROL_STATE_FILE` | Absolute path for persistent session/pairing metadata. Compose sets `/var/lib/audiocontrol/sessions.json` in the private `audiocontrol-state` volume. If unset, sessions and pairing revocations are in memory only and reset on restart. |
| `SESSION_TTL` | Optional primary control-token browser/Android session lifetime (default `720h`, 30 days; range `1m`-`8760h`). Shorter explicit values are preserved. Existing sessions keep their fixed expiry and are not extended. Development Compose exposes this as `DEV_SESSION_TTL`. |
| `CONTROL_PAIR_TTL` | Optional pairing-code lifetime (default `2m`, range `30s`-`10m`). |
| `CONTROL_PAIRED_TTL` | Optional paired-device session lifetime, independent of `SESSION_TTL` (default `720h`, 30 days; range `1h`-`8760h`). |
| `CONTROL_PAIR_RATE` | Optional pairing-code creation rate limit per minute (default `10`, range `1`-`120`). |
| `CONTROL_PAIR_EXCHANGE_RATE` | Optional pairing exchange rate limit per minute (default `10`, range `1`-`120`). |

## Login persistence

- A web or Android sign-in with the control token creates a primary session. Its default fixed lifetime is 30 days (`SESSION_TTL`, range `1m`-`8760h`), and shorter explicit settings are preserved.
- A QR-paired Android device creates a separate paired session. It keeps its own 30-day default and independent `CONTROL_PAIRED_TTL` setting.
- Session expiry is fixed when the session is created. Activity does not renew it, and upgrading the server does not extend an existing session: sessions created before the longer default keep their original expiry. Sign in again after that expiry to receive the configured lifetime.
- Neither browser nor Android session storage contains the control token itself; the server persists only non-secret session metadata. Signing out or revoking a session ends it immediately. Changing `CONTROL_TOKEN` invalidates existing signed cookies, and running without a persisted `CONTROL_STATE_FILE` discards server-side sessions on restart.
- Browser cookies persist across restarts until expiry unless you sign out, clear site data, use a private/incognito window, or access a different origin. Android stores its session cookies in encrypted app storage; uninstalling or clearing app data, or restoring a backup without the Android Keystore key, also requires signing in again. Keep `CONTROL_COOKIE_SECURE` aligned with the HTTPS origin so the cookies are sent.

## Updates and backups

Use the update path for your install. Updates preserve your private volumes, session/setup state and `.env`.

**Release install**

```sh
docker compose up -d --pull always
```

By default this pulls the latest stable images for both services. Read the release notes first. If a release requires a new Compose file, download it into the same folder and keep your `.env`.

To pin a version or roll back, replace `vX.Y.Z` below with a published tag in `.env` and run the same command. Use the Compose file from that release. Changing the image tag does not undo changes to stored data.

```dotenv
AUDIO_SHARE_VERSION=vX.Y.Z
```

Remove the setting or set it back to `latest` to follow new releases again.

**Source checkout**

```sh
git pull --ff-only
docker compose up -d --build
```

Source builds use the version from the checkout (`prod` for `compose.yaml`, `dev` for `compose.dev.yaml`). Release images are tagged with their GitHub release version.

The web and Android Settings screens show versions and update notices. The web server checks when Settings is opened and caches GitHub results for up to 24 hours; set `UPDATE_CHECK_ENABLED=false` in `.env` to disable web checks. Android independently checks when its Settings screen opens, caches results for 24 hours, and has a **Check automatically** switch. Both also offer manual checks. Checks read public stable GitHub Release metadata. Installs remain manual: Docker updates use the command above, and Android opens the signed release APK for you to install. No Docker socket is mounted.

**Backups**

Back up `.env` and the private volumes before updating. Stop the stack with `docker compose down` (do not add `-v`) and archive the named volume data, for example the `spotify-spike-*` volumes and `audiocontrol-state` (or your `CONTROL_STATE_VOLUME`). Keep backups private: they contain your signed-in Spotify profile, tokens or session state. Never publish backups, profile data or images containing third-party materials.

## WebRTC transport

Leave playback on **Auto** in Settings. The browser and Android app try WebRTC when available and fall back to HTTP if the connection fails. You can also select HTTP or WebRTC manually.

### Using Tailscale with Docker

If Auto uses HTTP and you want to try WebRTC, run the command for your computer from the folder containing `compose.yaml`. It reads the computer’s Tailscale address automatically. You don’t need to look up an IP address or restart Docker.

**Linux or macOS (Bash or Zsh)**

```sh
WEBRTC_HOST_IP=$(tailscale ip -4) docker compose up -d
```

**Windows (PowerShell)**

```powershell
$env:WEBRTC_HOST_IP = tailscale ip -4
docker compose up -d
```

Compose applies the change to the control container. Keep Tailscale connected on both devices. The phone needs to reach UDP port `50123` on the computer.

On Android, check **Settings → Active transport** during playback. If you switch from **HTTP only** to **Auto**, pause and resume playback to try WebRTC. The current HTTP stream can keep playing until then.

These commands don’t save the address to disk. Use them again when recreating the stack or after the address changes. A normal Docker restart keeps the existing container’s settings.

If Docker cannot publish the address or port, remove `WEBRTC_HOST_IP` from `.env` and run `docker compose up -d` in a fresh terminal. HTTP playback works over your existing private HTTPS URL.

## Keeping existing sessions

If your existing Compose project already uses `audio-share`, skip this section.
Otherwise, keep your existing `.env` and Spotify volumes. Before updating the
checkout, find the control volume while the old service is running:

```sh
docker inspect "$(docker compose ps -q control)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/audiocontrol"}}{{.Name}}{{end}}{{end}}'
```

1. Record the printed volume name. If the command fails or prints nothing, check the old deployment before continuing.
2. Run `docker compose down` from the old checkout. Keep all volumes. If you use a runtime overlay, include it in the Compose command.
3. Set `CONTROL_STATE_VOLUME` in your existing `.env` to the exact name you recorded. This reuses the volume containing your sessions, paired devices and setup state. Existing sessions keep their original fixed expiry rather than being extended to the new default; sign in again after they expire.
4. Update with the command for your install: release Compose uses `docker compose up -d --pull always`, and a source checkout uses `docker compose up -d --build`. The Spotify profile volumes keep their existing names.

[Quick start](installation.md) · [All guides](README.md)

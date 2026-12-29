# Troubleshooting

## I hear a test tone

The default Spotify stack plays Spotify Desktop audio through the fixed capture
sidecar. A generated test tone means a manual development override selected
`AUDIO_SOURCE=synthetic`; use the default `compose.yaml` or
`compose.dev.yaml` instead. See the [installation guide](installation.md).

## Compose refuses to start

Check `docker compose config` and the container logs. A fresh install needs no
`.env` or host script: release Compose pulls the public images, while a source
checkout builds local images on the first `docker compose up -d --build`.
Secrets are generated on first start. An existing `.env` with tokens must keep
them distinct and valid. See the [Compose and upgrade notes](configuration.md).

## First start takes a long time

Public images exclude Spotify, Spicetify and Marketplace. On first start, the
runtime downloads their pinned, checksum-verified upstream releases into a
local persisted volume, and the browser shows startup progress. This can take
several minutes. Check that the computer can reach the internet, inspect
`docker compose logs control` and the other container logs, and wait for the
downloads to finish. Never publish those logs or the persisted volume.

## Versions and updates

Web and Android Settings show the current versions and update notices. Both
support manual checks; Android also has a **Check automatically** switch, and
the web server's checks can be disabled with `UPDATE_CHECK_ENABLED=false` in
`.env`. Automatic checks are cached for up to 24 hours. Release Compose updates
with `docker compose up -d --pull always`, using `AUDIO_SHARE_VERSION` in `.env`
to pin or roll back. A source checkout updates with `git pull --ff-only` and
`docker compose up -d --build`. See
[updates and backups](configuration.md#updates-and-backups).

## Sign-in fails

Check the [HTTPS origin and allowed hosts](configuration.md). Use the control
token for Remote Audio. Enter Spotify credentials only in Spotify's own sign-in
flow. The default loopback URL only works on the computer running Docker.

## I have to sign in again

Primary control-token and QR-paired sessions both default to 30 days of inactivity. Meaningful web or Android activity slides the expiry forward at most once per day (more often for shorter configured lifetimes), but no session can be extended past 365 days from sign-in. Passive state polling, live updates/SSE, stream heartbeats, playback progress and unattended background work do not renew a session. An existing session keeps its current expiry until meaningful activity renews it, and an expired session always requires signing in again. Other causes of early sign-out include:

- Signing out, revoking the session on the web, or changing `CONTROL_TOKEN` (existing signed cookies become invalid).
- Starting the control service without the persisted `audiocontrol-state` volume (`CONTROL_STATE_FILE`), which discards server-side sessions on restart.
- Clearing browser site data or using a private/incognito window; on Android, clearing app data, uninstalling, or restoring a backup without the Android Keystore key.
- Opening a different origin or scheme, or using HTTP while `CONTROL_COOKIE_SECURE` requires Secure cookies, so the browser or app does not send the session cookie.

See [login persistence](configuration.md#login-persistence) for details.

## Playback works but discovery is missing

New installs enable discovery after the one-time browser setup acknowledgement
and keep basic playback as a safe fallback if the Spicetify bridge or extension
becomes unavailable. On a fresh Docker install, check that the setup claim was
completed on loopback and inspect `docker compose logs control`.

## I can control playback but hear nothing

Check playback in the web app first. If only Android is silent, check the
phone's media volume and output device. If you selected WebRTC, switch to
**Auto** to allow HTTP playback. For WebRTC, verify that the phone can reach
the [computer’s private address](configuration.md#webrtc-transport) on UDP port `50123`.

[All guides](README.md)

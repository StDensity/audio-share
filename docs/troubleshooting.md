# Troubleshooting

## I hear a test tone

The default Spotify stack plays Spotify Desktop audio through the fixed capture
sidecar. A generated test tone means a manual development override selected
`AUDIO_SOURCE=synthetic`; use the default `compose.yaml` or
`compose.dev.yaml` instead. See the [installation guide](installation.md).

## Compose refuses to start

Check `docker compose config` and the container logs. A fresh install needs no
`.env` or host script: the first `docker compose up -d` builds the local images
and generates distinct secrets. An existing `.env` with tokens must keep them
distinct and valid, and an existing `DISCOVERY_APPROVED=false` with bridge
paths is rejected unless `ENABLE_BRIDGE=0` preserves the legacy MPRIS-only
fallback. See the [Compose and upgrade notes](configuration.md).

## Sign-in fails

Check the [HTTPS origin and allowed hosts](configuration.md). Use the control
token for Remote Audio. Enter Spotify credentials only in Spotify's own sign-in
flow. The default loopback URL only works on the computer running Docker.

## Playback works but discovery is missing

New installs enable discovery after the one-time browser setup acknowledgement
and keep basic playback as a safe fallback if the Spicetify bridge or extension
becomes unavailable. On a fresh Docker install, check that the setup
claim was completed on loopback and inspect `docker compose logs control`.

## I can control playback but hear nothing

Check playback in the web app first. If only Android is silent, check the
phone's media volume and output device. If you selected WebRTC, switch to
**Auto** to allow HTTP playback. For WebRTC, verify that the phone can reach
the [computer’s private address](configuration.md#webrtc-transport) on UDP port `50123`.

[All guides](README.md)

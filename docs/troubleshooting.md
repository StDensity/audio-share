# Troubleshooting

## I hear a test tone

The default Spotify stack plays Spotify Desktop audio through the fixed capture
sidecar. A generated test tone means a manual development override selected
`AUDIO_SOURCE=synthetic`; use the installer's default Spotify stack or
`compose.dev.yaml` instead. See the [installation guide](installation.md).

## Compose refuses to start

Check that both required tokens are set and distinct. Confirm the local image
tags match `PHASE2_VERSION` and that you created the [external volumes](../deploy/phase2/README.md#build-images).

## Sign-in fails

Check the [HTTPS origin and allowed hosts](configuration.md). Use the control
token for Remote Audio. Enter Spotify credentials only in Spotify's own sign-in
flow. If you selected `--access local`, remember that mode is plain HTTP on
loopback only; do not expose it remotely.

## Playback works but discovery is missing

MPRIS-only is the default and the Spicetify discovery bridge is not started.
Discovery requires an explicit opt-in (`--discovery enable
--acknowledge-discovery-risk`) and its bridge paths; review the
[available modes and prerequisites](../deploy/phase2/README.md#mpris-only-default-and-discovery-opt-in).

## I can control playback but hear nothing

Check playback in the web app first. If only Android is silent, check the
phone's media volume and output device. For the optional WebRTC transport,
confirm it is explicitly enabled, that the phone is on the same tailnet, and
that the configured UDP port and tailnet IPv4 are reachable; HTTP remains the
fallback.

[All guides](README.md)

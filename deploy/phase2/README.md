# Spotify Desktop and Remote Audio control

This directory contains the public environment template and notes for the
default `compose.yaml` and development `compose.dev.yaml` stack. For the
supported one-command Linux install and maintenance CLI (`install`, `status`,
`doctor`, `update`, `backup`, `restore`, `uninstall`), see
[the self-hosting guide](../../docs/self-hosting.md).

This setup runs Spotify Desktop and Remote Audio on a computer you control. It
uses third-party software and is independent of Spotify and Spicetify. The
optional discovery bridge uses Spotify's internal client interfaces, which may
change after updates. Check the [setup notes](../../docs/integrations-and-terms.md)
and the terms that apply to your account. No Spotify or Spicetify binaries are
included or redistributed by this repository. Do not publish built images,
signed-in profiles, or other third-party materials.

The `control` service sets `APP_ENV=production` for fail-closed authentication,
cookie, origin, host, and UID checks. That hardening does not make the optional
Spotify/Spicetify integration vendor-supported or suitable for a managed
service without additional operational and compatibility validation.

## Files

There are two tracked Compose files:

- `compose.yaml`: default Spotify Desktop runtime (the former spike merged in)
  plus the control service. Project name `audio-share-phase2`, the five fixed
  `spotify-spike-*` external profile volumes and the private
  `audiocontrol-state` volume are preserved. No desktop or VNC ports are
  published. MPRIS-only is the default, WebRTC is disabled, and control HTTP is
  published on host loopback only (`127.0.0.1:${CONTROL_PORT:-18090}`).
- `compose.dev.yaml`: the same Spotify stack with development overrides
  (builds the Spicetify/control images from this checkout, development tokens,
  loopback plain-HTTP origin/host defaults, `CONTROL_COOKIE_SECURE=false`).
  Use it only on localhost; never expose the development defaults.

The installer generates an ignored runtime overlay
`.remote-audio.runtime.yaml` only when WebRTC is explicitly enabled. It sets
`network_mode: host` and removes published ports for the control service only,
keeps control HTTP on `127.0.0.1:${CONTROL_PORT:-18090}`, and passes the
explicit tailnet bind/advertise IPv4 and UDP port to the service. No extra
tracked Compose file is used. The overlay is removed when WebRTC is disabled.

- `deploy/phase2/env.example`: public template for a root `.env` used by
  `compose.yaml` and the CLI.
- `deploy/spike/`, `deploy/spicetify/`: locally built Spotify Desktop runtime
  and Spicetify layer (no Spotify or Spicetify artifacts are distributed).

## Build images

Run from the repository root. The clean `spotify-spike:dev` base image must be
built before the Spicetify layer:

```sh
docker build -f deploy/spike/Dockerfile -t spotify-spike:dev .
docker build -f deploy/spicetify/Dockerfile -t spotify-spicetify:0.1.0 .
docker build --target control -t remote-audio-control:0.1.0 .
```

Keep the `spotify-spicetify` and `remote-audio-control` tags equal to
`PHASE2_VERSION` in `.env`. The Spicetify Dockerfile defaults to
`BASE_IMAGE=spotify-spike:dev`; override it with `--build-arg BASE_IMAGE=...`
only if you tagged the base differently.

Create the external named volumes expected by `compose.yaml`:

```sh
docker volume create spotify-spike-shared
docker volume create spotify-spike-machine
docker volume create spotify-spike-cache
docker volume create spotify-spike-config
docker volume create spotify-spike-data
```

`shared-init` initializes `spotify-spike-shared` for uid/gid 1000 with mode
`0770`. The Spotify profile starts empty; use the control UI's temporary
desktop flow for the one-time login as described in
[deploy/spike/README.md](../spike/README.md).

## Configure

Copy the public template and fill in every required value:

```sh
cp deploy/phase2/env.example .env
```

Generate two distinct tokens (for example with `openssl rand -hex 32`) and set
`LIFECYCLE_TOKEN` and `CONTROL_TOKEN` in `.env`; the template leaves both blank
so Compose refuses to start until you provide your own values. Set a real HTTPS
`CONTROL_ORIGIN` and matching `CONTROL_ALLOWED_HOSTS`, and never commit `.env`.
Check the merged configuration:

```sh
docker compose -f compose.yaml config --quiet
```

### MPRIS-only default and discovery opt-in

`compose.yaml` is MPRIS-only by default: `ENABLE_BRIDGE` defaults to `0`,
`DISCOVERY_APPROVED` defaults to `false`, and the bridge paths default to
blank. Enabling the optional Spicetify discovery bridge requires your own
terms/distribution review and explicit values in `.env`:

```sh
DISCOVERY_APPROVED=true
ENABLE_BRIDGE=1
BRIDGE_SOCKET=/run/audiocontrol/bridge.sock
BRIDGE_TOKEN_FILE=/run/audiocontrol/bridge.token
```

The installer (`--discovery enable --acknowledge-discovery-risk`) writes all
four values. Without the two bridge paths the control service stays in
MPRIS-only mode and discovery routes report unavailable.

### Local HTTP testing

For local loopback HTTP testing only, set `CONTROL_COOKIE_SECURE=false` and a
loopback `CONTROL_ORIGIN` such as `http://127.0.0.1:18090` with matching
`CONTROL_ALLOWED_HOSTS`. Never use this for a remote deployment. The installer
does this for `--access local`; `compose.dev.yaml` defaults to it for local
development.

### Optional WebRTC transport

WebRTC is disabled by default and never uses host networking in
`compose.yaml`. The supported way to enable it is the installer:

```sh
scripts/remote-audio install --non-interactive --acknowledge-spotify-setup \
  --discovery mpris-only --access tailscale \
  --webrtc enable --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123 --yes
```

Or after installation:

```sh
scripts/remote-audio update --webrtc enable \
  --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123
```

The IP must be an explicit unicast tailnet IPv4 in `100.64.0.0/10` and the UDP
port must be explicit (1-65535); no wildcard bind or published wildcard port is
allowed. The installer writes `REMOTE_AUDIO_WEBRTC_MODE=enabled`,
`WEBRTC_BIND_IP`/`WEBRTC_ADVERTISE_IP` and `WEBRTC_UDP_PORT` to `.env` (mode
600) and generates the ignored `.remote-audio.runtime.yaml` overlay. The HTTP
stream remains available on loopback as the default/fallback transport. Keep
the configured UDP port reachable only on your private network/tailnet and
review firewall/Tailscale ACL rules yourself; no firewall rules are changed by
this repository.

Disable it again with `scripts/remote-audio update --webrtc disabled` (or
`install --webrtc disabled`): the generated overlay is removed and Compose
returns to bridge networking with loopback-only published HTTP. Manual Compose
operators can pass `-f compose.yaml -f .remote-audio.runtime.yaml` only for an
installed/enabled stack where the installer generated that ignored file.

## Run

Default MPRIS-only stack (image tags must be pre-built; no publication beyond
host loopback):

```sh
docker compose -f compose.yaml up -d
```

The control HTTP port is published on host loopback only (`CONTROL_PORT`,
default `18090`). Put a trusted HTTPS reverse proxy or Tailscale Serve in front
of it and use the control token to sign in. The control service persists
revocable session/pairing metadata in the Compose-managed private
`audiocontrol-state` volume via `CONTROL_STATE_FILE`; it is never shared with
Spotify. The CLI backup/restore archives the Spotify profile volumes and `.env`,
not this state volume (see the [self-hosting backup notes](../../docs/self-hosting.md#backup)).
Stop the stack with the same file list followed by `down`.

Development stack (separate audio-share-dev project and volumes, HTTP on 127.0.0.1:18091):

```sh
docker build -f deploy/spike/Dockerfile -t spotify-spike:dev .
docker compose -f compose.dev.yaml up --build -d
```

The systemd templates in `deploy/systemd/` expect pre-built images, use the
default MPRIS-only `compose.yaml`, and include the generated ignored WebRTC
overlay only when `REMOTE_AUDIO_WEBRTC_MODE=enabled` in `.env`. Review the terms
before enabling discovery.

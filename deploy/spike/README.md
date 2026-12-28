# Spotify Desktop runtime

`deploy/spicetify/Dockerfile` defines the Spotify Desktop runtime with
Spicetify. The `deploy/spike/` directory holds its runtime scripts. The public
`ghcr.io/stdensity/audio-share-runtime` image contains only Remote Audio
components and excludes Spotify, Spicetify and Marketplace; on first start the
runtime downloads pinned, checksum-verified upstream releases into a local
persisted volume and shows progress in the browser.

The runtime contains Xvfb, the desktop Spotify client, a capture sidecar and
the on-demand x11vnc/websockify temporary desktop viewer used only through the
agent's authenticated desktop session. It uses terms-sensitive third-party
software, is not vendor-supported, and the project does not redistribute
Spotify binaries. Keep the persisted runtime volume and backups private; do not
publish them or built images containing third-party software, and do not expose
the container to a LAN or tailnet.

## What it exposes

The runtime publishes **no ports**. x11vnc and websockify are not started at boot;
the agent starts them on `POST /desktop/start` for a single, password-protected,
time-boxed session (hard TTL 15 minutes) and serves noVNC only through its
authenticated Unix-socket proxy. A named volume `spotify-spike-shared` is
mounted at `/run/audiocontrol` and contains:

| Path | Purpose |
|---|---|
| `bus` | filtered D-Bus proxy exposing only the MPRIS calls in `mpris-dbus-rules` |
| `pcm` | capture-only raw s16le 48 kHz stereo from `remote_audio.monitor` |
| `lifecycle.sock` | authenticated start/stop/touch agent for the Spotify process |
| `bridge.token` | per-run control → bridge socket token, `0640` owner `spike:spike` |
| `bridge-ext.token` | per-run extension → bridge loopback token, `0600`, runtime user only |

The agent's pidfile and lock are **not** on the shared volume. They live in the
container at `/run/user/1000/spotify-agent.pid` and
`/run/user/1000/spotify-agent.pid.lock` (`0600`), because a PID is only valid in
one PID namespace. `start.sh` removes both on container start; agent restarts
inside the same container adopt the live Spotify process through them.

The temporary desktop's RFB password file is also container-local
(`/run/user/1000/spotify-desktop.passwd`, `0600`). It is created for one session
and removed on stop, TTL expiry or agent shutdown. The per-session password is
returned only in the authenticated `POST /desktop/start` response.

The control container mounts this volume read-only. It never receives the
Pulse socket, the Spotify profile, X11, the RFB password file or CDP.

## Build

For local development, from the repository root:

```sh
docker compose -f compose.dev.yaml build spotify
```

The runtime pins the Debian base, Spotify `.deb` version/SHA256, Spicetify and
Marketplace releases, and builds the lifecycle agent from `cmd/spotify-agent`.
Published runtime releases use `ghcr.io/stdensity/audio-share-runtime`; the
pinned third-party downloads are installed into the local persisted volume at
startup rather than being included in the public image.

## First run

From the repository root, build and start the development stack. Compose initializes the shared socket directory and creates a separate Spotify profile for development.

```sh
docker compose -f compose.dev.yaml up --build -d
```

Open `http://127.0.0.1:18091`, sign in with `dev-insecure-control-token-change-me`, and press
**Start Spotify**. Use the official QR/pairing flow for the one-time Spotify
login. When a temporary desktop is needed, the control service calls
`POST /desktop/start` on the agent socket and opens the proxied noVNC path with
the returned one-time password; `POST /desktop/stop` closes it immediately. No
VNC port is published on the host or network. The profile and machine-ID volumes
preserve the login across container recreates. The control UI reports **Login
required** when MPRIS is up but the player cannot start playback, so a signed-out
client is not shown as ready. Do not share Spotify credentials with an agent.

## Lifecycle

- Spotify is not launched at container boot.
- `POST /start` or a UI Play gesture starts it; `POST /stop` stops it.
- The agent stops Spotify after `SPOTIFY_IDLE_TIMEOUT` (default `30m`) only when
  MPRIS is not playing. Background status/health polling never resets the timer.
- `POST /touch` resets the timer on explicit playback/control actions.
- One agent owns the container: an exclusive non-blocking lock on
  `/run/user/1000/spotify-agent.pid.lock` makes a second agent exit immediately.
- On SIGTERM/INT the agent shuts down its HTTP server and stops Spotify with the
  normal SIGTERM → `SPOTIFY_STOP_TIMEOUT` → SIGKILL sequence. Docker's
  `stop_grace_period` (45 s in `compose.yaml`) bounds the container stop.
- Stop signals the process group, waits up to 5 s, then SIGKILLs. Spotify ignores
  SIGTERM in the measured build.
- A clean stop removes the pidfile. A SIGKILLed agent leaves it for the next
  agent to verify and adopt; a container restart removes it with the old PID
  namespace.
- The control service never gets a Docker socket; it only calls the agent over
  `lifecycle.sock` with the lifecycle token.

## Session supervision

`start.sh` starts the private session bus and exports its address, then `exec`s
`session.sh`. `session.sh` is one-time setup only: xauth, per-run bridge tokens
and extension injection, environment, and `/tmp/spike-session.plan` (`0600`). It
then `exec`s `supervise.sh --plan /tmp/spike-session.plan --shutdown-timeout 30
--ready-timeout 45`.

The supervisor owns Xvfb, PipeWire, wireplumber, pipewire-pulse, the PCM sidecar,
the filtered D-Bus proxy (`run-dbus-proxy.sh`), the agent, and (when present) the
bridge. It restarts a child that exits with exponential backoff and stops the
agent first, then the remaining children in reverse order, so Spotify stops
before its display and audio. The agent owns the on-demand x11vnc/websockify
pair for its temporary desktop. The proxy wrapper
probes the private bus every 5 s; a dead private bus makes the required proxy
child fail repeatedly and exits the container for a clean restart, while a
proxy-only crash is restarted in place.

Long-running child output goes to container stdout/stderr, so Docker's
`json-file` rotation (`10m × 3`) applies. There are no unbounded `/tmp` logs.

`audio-ready.sh` loads the `remote_audio` null sink only if absent and makes it
the default; the supervisor retries it. `run-bridge.sh` reads the two bridge
tokens from their files and sets them only for the bridge process; `session.sh`
never exports them to the supervisor, agent or Spotify.

## Diagnostics

```sh
docker exec spotify-spike bash /opt/spike/status.sh
docker exec spotify-spike stat -c '%a %U:%G %n' /run/user/1000/spotify-agent.pid
docker logs --tail 200 spotify-spike
docker port spotify-spike
```

The status helper prints lifecycle status, MPRIS state, socket permissions,
audio sinks, listeners and cgroup counters. It does not read profile contents or
print credentials. Supervisor start/restart/stop events are in `docker logs`.

## Caveats

- This runtime is a terms-sensitive self-hosted component, not a
  vendor-supported or managed-service deployment. Public images exclude
  third-party application binaries; Spotify, Spicetify and Marketplace are
  installed locally at startup and must not be redistributed from the
  persisted volume, backups or locally built images.
- noVNC is never published and is not a supervisor child. The agent's temporary
  desktop session listens only on container loopback, requires a random
  per-session RFB password, has a hard TTL of at most 15 minutes and is available
  only through the authenticated agent Unix socket. It still gives full Spotify
  UI/profile access while active; use it only for the one-time login and keep it
  off any shared network.
- The shared bus is filtered by interface/member and object path, not only by
  bus name. `org.mpris.MediaPlayer2.Quit`, `.Raise` and `.OpenUri` are denied by
  the proxy; see `mpris-dbus-rules`.
- The fixed `parec` sidecar captures the whole `remote_audio` monitor sink (only
  Spotify and deliberate test clicks play there in this runtime). Shared or
  managed deployments should use a Spotify-dedicated sink and a dedicated
  sidecar user/namespace.
- The lifecycle and PCM child processes inherit the Spotify session, but the
  agent strips lifecycle/control tokens from Spotify's environment; the PCM
  scripts unset them explicitly. `run-bridge.sh` keeps the bridge tokens inside
  the bridge process only. The lifecycle token still authorizes the agent for
  any process with access to the shared socket group.
- The agent pidfile/lock are container-local and `0600`. Do not move them back to
  the shared volume: a stale PID from another namespace must never be adopted.
- Review Spotify's terms and distribution requirements for your own use before
  exposing the setup beyond a private host; shared/managed deployments still
  need additional lifecycle and compatibility validation.

# spotify-agent

On-demand lifecycle agent for the disposable Spotify container. It owns the
Spotify process and exposes a token-authenticated HTTP API on a Unix socket in
the shared `/run/audiocontrol` volume. The web-facing control service connects
to that socket; neither service needs Docker socket access.

The agent never launches Spotify at boot. It launches only on `POST /start`.
The agent does not read, log or delete Spotify profile/cache/configuration
files. The disposable spike's start script may remove stale Chromium
`Singleton*` files from the cache volume on container restart; that is harness
behavior, not the agent.

## Environment

| Variable | Default | Notes |
|---|---|---|
| `LIFECYCLE_SOCKET` | `/run/audiocontrol/lifecycle.sock` | Unix socket path |
| `LIFECYCLE_TOKEN` | required | at least 16 characters, no whitespace |
| `SPOTIFY_BIN` | `spotify` | launched without a shell |
| `SPOTIFY_PID_FILE` | `/run/user/1000/spotify-agent.pid` | container-local pidfile used for restart adoption; the agent also holds `<path>.lock` |
| `SPOTIFY_IDLE_TIMEOUT` | `30m` | inactivity limit while paused/idle |
| `SPOTIFY_START_TIMEOUT` | `45s` | MPRIS readiness deadline |
| `SPOTIFY_STOP_TIMEOUT` | `5s` | SIGTERM wait before SIGKILL |
| `MPRIS_NAME` | `org.mpris.MediaPlayer2.spotify` | readiness/playback probe |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `DESKTOP_TTL` | `10m` | temporary noVNC session lifetime; must be `> 0` and `<= 15m` |

The stale socket path is removed on startup, the socket is created with mode
`0660`, and no TCP listener is opened.

## Adoption after an agent restart

A restarted agent must not report `stopped` or launch a second client while
Spotify is still running. On startup the agent takes an exclusive non-blocking
lock on `SPOTIFY_PID_FILE + ".lock"`; a second agent exits with a clear error.
It then reads `SPOTIFY_PID_FILE`
(`/run/user/1000/spotify-agent.pid`, mode `0600`, format
`<pid> [kernel-start-time]`), verifies the PID through `/proc`, and adopts it
when every check passes:

1. `/proc/<pid>` exists and is not a zombie.
2. The real UID in `/proc/<pid>/status` matches the agent's UID.
3. `/proc/<pid>/exe` resolves to the configured Spotify binary (or a binary with
   the exact basename `spotify`, covering the `/usr/bin/spotify` wrapper that
   execs `/usr/share/spotify/spotify`).
4. The command line carries no Chromium helper switch (`--type=`) and is not a
   crashpad helper.
5. If the pidfile records a kernel start time, it matches `/proc/<pid>/stat`, so
   a recycled PID is rejected.

If the pidfile is missing or stale, the agent removes it and optionally scans
`/proc` for one process that passes the same checks, preferring a process-group
leader. It never adopts an unverified PID. An adopted process is reported as
`starting` and becomes `ready` through the normal MPRIS readiness probe; its PID
is returned in status. `Wait` polls `/proc` (an adopted process is not a child)
and treats a zombie as exited; stop signals the process group only when the
adopted process is its own group leader, otherwise only that verified PID. The
pidfile is rewritten on adoption and removed on a clean stop, a failed start, or
an unexpected exit. It is deliberately left in place when the agent itself
shuts down, so the next agent can adopt Spotify.

## Shutdown

On `SIGTERM`/`SIGINT`, and when the HTTP listener fails, the agent closes the
HTTP server, closes any temporary desktop session (killing x11vnc/websockify and
removing the private RFB password file), and then calls the normal `Stop()` path.
Spotify receives `SIGTERM`, then `SIGKILL` after `SPOTIFY_STOP_TIMEOUT` (twice
that timeout overall), so the supervisor never has to wait forever. A clean stop
removes the pidfile. A `SIGKILL`ed agent leaves the pidfile (the kernel drops the
flock with the process); the next agent adopts the still-running Spotify process.

Container start scripts remove the pidfile and its lock because a new container
has a new PID namespace. Agent restarts inside the same container leave both
files in place, which is what enables adoption.

## HTTP API

All endpoints except `/healthz` require `Authorization: Bearer <token>`.

| Endpoint | Behavior |
|---|---|
| `GET /healthz` | Public `200` with `{"state":"..."}`; read-only |
| `GET /status` | Current status; read-only, never touches `lastActivity` |
| `POST /start` | Idempotent launch; returns `starting` or the current state |
| `POST /stop` | Explicit stop; closes the temporary desktop, waits through SIGTERM/SIGKILL and returns `stopped` |
| `POST /touch` | Resets `lastActivity`; never launches Spotify |
| `POST /desktop/start` | Starts the singleton temporary noVNC session; returns `{"password","expiresAt"}` |
| `POST /desktop/stop` | Stops the temporary desktop; idempotent |
| `GET /desktop/vnc/*` | Authenticated reverse proxy to loopback websockify while a session is active |

Status JSON:

```json
{
  "state": "stopped|starting|ready|stopping|failed",
  "since": "RFC3339",
  "lastActivity": "RFC3339",
  "idleTimeoutMs": 1800000,
  "coldStartMs": 12345,
  "error": "",
  "pid": 123
}
```

Empty `lastActivity`, `coldStartMs`, `error` and `pid` are omitted.

## State machine

- **stopped** → `POST /start` launches one process, records the pid and enters
  **starting**. Readiness is polled against MPRIS; success enters **ready** and
  records `coldStartMs`, failure exits to **failed** with a bounded error.
- **agent startup** → a verified Spotify process recorded by the pidfile (or
  found by an exact `/proc` scan) is adopted into **starting**; no second process
  is launched. See "Adoption after an agent restart" above.
- **starting/ready** → further `POST /start` calls return the current status and
  never launch another process.
- **ready** → `POST /stop` enters **stopping**, sends SIGTERM to the process
  group, waits `SPOTIFY_STOP_TIMEOUT`, sends SIGKILL, waits for exit, then
  **stopped**.
- **starting/ready** → an unexpected process exit enters **failed**.
- **stopping** → an exit caused by the agent finalizes **stopped** (or
  **failed** for a timed-out start).
- **failed** with no owned process → `POST /start` may launch a fresh instance.
- A manual stop may stop active playback. Only the inactivity loop refuses to
  stop while MPRIS reports `Playing`.

Unexpected exits are never retried automatically, and a second instance is
never launched while the agent still owns a live process (launched or adopted).

## Temporary noVNC desktop

The desktop is a time-boxed recovery path for the one-time Spotify login, not a
long-lived service. `POST /desktop/start`:

- creates one random 8-character RFB password and writes it to
  `/run/user/1000/spotify-desktop.passwd` (`0600`) in the fixed-key VNC
  encrypted form, so the plaintext never appears in a process argument;
- starts `x11vnc` with fixed arguments on `127.0.0.1:5900`, then `websockify`
  with fixed arguments on `127.0.0.1:6080` serving `/usr/share/novnc`;
- returns `{"password":"...","expiresAt":"RFC3339"}`.

The session is a singleton. A second start returns HTTP 409 without disclosing
credentials or extending the first TTL. The agent stops and cleans
up the session on `POST /desktop/stop`, on `POST /stop`, on agent shutdown, when
either child exits, or when `DESKTOP_TTL` expires. TTL values above 15 minutes
are rejected. A failed start kills anything it launched and removes the password
file (fail closed).

`GET /desktop/vnc/*` is available only while the session is active. It strips
`/desktop/vnc` and proxies to websockify, including WebSocket upgrades. The
request's `Authorization`, `Cookie`, proxy credentials and forwarding/origin
headers are removed before forwarding, and response cookies are removed. The
agent never opens a TCP listener: the proxy is reached through the authenticated
Unix socket.

The required `remote-bridge.js` extension is installed by the runtime setup and
its token is injected at container start. There is no runtime extension or
Marketplace manager in the agent.
## Inactivity

The loop runs every 30 seconds and applies only in **ready**:

- MPRIS reports `Playing`: refresh `lastActivity`, never stop.
- MPRIS reports not playing and `now - lastActivity >= SPOTIFY_IDLE_TIMEOUT`:
  stop through the normal SIGTERM/SIGKILL sequence.
- MPRIS is unreadable: do not stop (fail safe).

`GET /status` and `GET /healthz` are passive and cannot keep Spotify alive.
Only `/start`, `/touch`, and active playback refresh activity.

## Integration assumptions

- The agent runs as the spike/Spotify user inside the disposable Spotify
  container and is the sole launcher of Spotify. At startup it adopts a verified
  Spotify process left behind by a previous agent instead of launching a
  duplicate.
- The shared volume containing the socket is mounted read-write in the Spotify
  container and read-only in the control container. Unix socket access is
  governed by the socket mode and the control process's UID/GID.
- The agent inherits the Spotify session environment. If absent, it fills
  `HOME`, `DISPLAY=:99`, `XDG_RUNTIME_DIR=/run/user/1000` and
  `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus`. The real session bus
  address should be supplied by the container environment.
- The control service must use the same `LIFECYCLE_TOKEN`.
- Spotify is started with `Setpgid`, so stop signals reach the whole process
  group. No profile, cache or configuration files are read, logged or deleted.
- One agent owns one socket path. The stale-path removal assumes no second
  agent is running against the same socket.

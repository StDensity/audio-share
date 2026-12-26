# Local reliability soak harness

Runs the **control service** (`remote-audio-control`, `--target control`) in an
isolated Docker container with the mock playback provider and synthetic audio,
drives realistic traffic against it, and samples resource growth until the run
ends. It complements the unit and integration test suites; it is not a
production reliability claim.

It does **not** replace tests against your own deployed environment. It cannot exercise Spotify,
Spicetify, D-Bus/MPRIS, PipeWire/Pulse, the discovery bridge, real network loss
or a physical phone.

## Safety

- `CONTROL_PROVIDER=mock`, `AUDIO_SOURCE=synthetic`, `APP_ENV=development`.
- A newly allocated `127.0.0.1:<random high port>`; ports `8090`, `8190`,
  `8080`, `6080`, `18080`, `18092` and `16081` are explicitly refused.
- A unique container name and a dedicated `remote-audio-control:soak` image tag.
  The harness never calls `docker compose`, never touches the spike or the live
  control container, and removes its own container on exit (`SOAK_KEEP=1`
  leaves it for inspection).
- The control token is generated per run; only a SHA-256 prefix is written to
  the evidence.
- The container mirrors the production limits (`--memory 256m --cpus 1.0
  --pids-limit 192 --read-only --tmpfs /tmp:size=32m --cap-drop ALL
  --security-opt no-new-privileges`) and uses the same log rotation.

## Prerequisites

- Docker Desktop/daemon reachable from the host.
- Node.js 18 or newer (the driver is plain ESM; no `npm install` and no Go).
- Optional: `git` for recording the source commit.

If Docker is unavailable the harness exits with code `3` and an explicit
blocker message; if the image cannot be built it exits with code `2` and streamed
build output.

## Run

PowerShell (Windows):

```powershell
# 3-minute smoke (2 listeners)
powershell -ExecutionPolicy Bypass -File tests/soak/run-soak.ps1

# 24-hour acceptance run (4 listeners, one sample per minute)
powershell -ExecutionPolicy Bypass -File tests/soak/run-soak.ps1 -Mode soak

# Custom
powershell -ExecutionPolicy Bypass -File tests/soak/run-soak.ps1 `
  -Mode smoke -Duration 5m -Listeners 4
```

Bash / WSL / Linux host:

```bash
tests/soak/run-soak.sh                 # smoke
tests/soak/run-soak.sh --soak          # 24 h
tests/soak/run-soak.sh --duration 5m --listeners 4
```

Direct:

```bash
SOAK_MODE=smoke node tests/soak/soak.js
SOAK_MODE=soak SOAK_DURATION=24h SOAK_LISTENERS=4 node tests/soak/soak.js
```

The first run builds `remote-audio-control:soak` from this checkout
(`docker build --target control`). Later runs reuse it; `SOAK_REBUILD=true`
forces a rebuild when application code changes.

Safety boundary: `SOAK_CONTAINER`, if set, must start with `rac-soak-`, and
cleanup only removes containers carrying the `audio-share-soak=1` label. The
control token is passed to the Docker CLI through its environment, not through
`docker run` argv. The harness never uses ports 8090/8190/8080/18080/18092/6080/
16081 and refuses them even if `SOAK_PORT` is set.

## What it drives

Per listener (default 4 in soak, 2 in smoke), each with its own signed-in
session:

- `GET /api/state` every 1 s while visible and every 5 s during simulated
  hidden periods (the product's polling contract).
- Audio: `GET /stream` held for 120 s (soak) / 20 s (smoke), then aborted and
  reconnected after 5 s / 3 s; bytes and connect failures are counted.
- Discovery round-robin: Home, Search (`fixture`, with an occasional
  `ratelimit` contract check), Library, Queue add→list→remove on distinct
  fixture tracks, `POST /api/play-uri` for track/album/playlist, `/api/bridge`.
- Transport mutations: play, pause, next, previous, seek, volume, repeat.
- `/api/status` diagnostics at a low cadence.
- Occasional idle windows with no clients, polls or streams.

## Scenarios

Unless `SOAK_SCENARIOS=false`, the run performs, at ~35 % of the duration (but
at least 45 s in):

1. **Same-token container restart** (`docker restart`): time to `/healthz` and
   whether the existing session cookie and CSRF mutation still work.
2. **Token rotation** (recreate the container with a new token): the old cookie
   must return `401`; every listener must log in with the new token.
3. **Hard kill/restart** (`docker kill` then `docker start`): time to health,
   session still valid, streams reconnect.

## Output

Each run writes to `tests/soak/results/<run-id>/` (git-ignored):

| File | Contents |
|---|---|
| `samples.csv` | one row per interval: health, container state, poll/discovery/mutation/stream deltas, CPU, cgroup memory, OOM, tmp/home bytes, pids, log bytes |
| `environment.json` | git commit/dirty flag, Node/Docker versions, image id, container name/id, redacted configuration |
| `summary.json` | full derived result: verdict, traffic totals, resource extrema, recovery and auth outcomes, checks, recent errors |
| `summary.md` | human-readable tables and the pass/fail verdict |

The process exits `0` on PASS, `1` on a failed required envelope, `2` on a
harness error and `3` when Docker is unavailable.

## Interpreting a smoke run

Smoke mode is a **harness** check, not a reliability claim. It is too short to
prove memory stability; its value is that login, polling, discovery, mutations,
streaming, restart/rotation/kill recovery and evidence collection all work.
Only the 24-hour run with four listeners is sized to assess longer-term memory
and reliability behavior; shorter smoke runs are harness checks only.

Known modelling limits (also written into each summary):

- `memory.stat anon` is used as the RSS proxy; `memory.current` includes page
  cache. Docker Desktop adds a VM layer beneath the container.
- Log bytes come from incremental `docker logs` reads and can miss bytes across
  container recreation or log rotation.
- Mock/synthetic mode has no real encoder input rate variation, no Spotify
  process, no bridge tokens and no MPRIS bus.

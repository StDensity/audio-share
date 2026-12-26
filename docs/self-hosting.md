# Advanced self-hosting (Ubuntu/Debian)

`scripts/remote-audio` installs and maintains Spotify Desktop and the Remote Audio control service on your own computer. It builds the images locally, creates private storage and sign-in secrets, and keeps the control service on host loopback behind the private access method you choose. This guide covers proxy, Cloudflare Tunnel, manual Compose setup, and maintenance.

> **Spotify setup:** This project is independent of Spotify and Spicetify. It uses third-party desktop software that may change or stop working after updates. The project does not include Spotify or Spicetify binaries. Keep your account and images private, and follow the terms and licenses that apply to you. A clean host install and phone connection have not yet been verified together. See the [Spotify setup notes](integrations-and-terms.md).

## Requirements

- Ubuntu or Debian, `x86_64` (the Spotify Desktop image is built for amd64).
- Docker Engine with the Compose plugin and a reachable daemon for the user running the CLI.
- Bash, `awk`, `sed`, `grep`, `stat`, `mktemp`, `tar`, and either `openssl` or `/dev/urandom` (`curl` is used for the `/healthz` check).
- The project source downloaded from GitHub. The CLI runs from the project folder; it does not install a system package or a systemd unit. See [the simple install guide](installation.md) for cloning instructions.
- One access option:
  - **Tailscale Serve (recommended):** Tailscale CLI **1.52 or newer** installed and authenticated on the host with MagicDNS enabled. The CLI never runs `tailscale up`, `tailscale reset`, or Funnel; if authentication is needed it prints the `sudo tailscale up` guidance and stops before changing anything.
  - **Existing HTTPS reverse proxy or Cloudflare Tunnel:** an HTTPS origin you configure yourself, such as `https://audio.example.com`.
  - **Local test only:** plain HTTP on `http://127.0.0.1:<control-port>`, never exposed beyond host loopback.

## One-command interactive install

After installing Docker, from the repository root:

```sh
./scripts/remote-audio install
# If the executable bit is not set:
bash scripts/remote-audio install
```

The interactive flow asks for:

1. **Spotify setup notice** (default no; nothing changes if declined).
2. **Discovery decision:**
   - `mpris-only` **(recommended default):** sets `DISCOVERY_APPROVED=false`, `ENABLE_BRIDGE=0` and leaves the bridge paths blank; the Spicetify discovery bridge is not injected or started.
   - `enable`: sets `DISCOVERY_APPROVED=true`, `ENABLE_BRIDGE=1`, `BRIDGE_SOCKET=/run/audiocontrol/bridge.sock` and `BRIDGE_TOKEN_FILE=/run/audiocontrol/bridge.token`, and requires a separate acknowledgement. Discovery uses Spotify's internal client interfaces through a third-party desktop extension.
3. **Access method:** `tailscale` (recommended), `proxy` (existing HTTPS reverse proxy / Cloudflare Tunnel), or `local` (loopback HTTP test).
4. **Optional WebRTC transport:** `disabled` (recommended default) or `enable` with an explicit tailnet IPv4 (`100.64.0.0/10`) and UDP port. Enabling uses host networking only for the control service through the generated ignored `.remote-audio.runtime.yaml` overlay; HTTP remains available on host loopback.
5. The exact HTTPS origin and allowed hosts for `proxy`, or confirmation of the Tailscale Serve mapping for `tailscale`.

Install checks the OS/architecture, checkout files, Docker/Compose/daemon, and access prerequisites before changing host state. It then:

1. Creates or updates `.env` atomically with mode `600`, generating **two distinct 256-bit random tokens** (`CONTROL_TOKEN`, `LIFECYCLE_TOKEN`) only when missing/blank. Existing non-placeholder values, comments and unknown keys are preserved; existing values are never silently overwritten.
2. Ensures the five fixed external named volumes exist with `docker volume create` (idempotent; existing volume data is untouched):
   `spotify-spike-shared`, `spotify-spike-machine`, `spotify-spike-cache`, `spotify-spike-config`, `spotify-spike-data`.
3. Builds local images in order:
   `docker build -f deploy/spike/Dockerfile -t spotify-spike:dev .` →
   `docker build -f deploy/spicetify/Dockerfile --build-arg BASE_IMAGE=spotify-spike:dev -t spotify-spicetify:<PHASE2_VERSION> .` →
   `docker build --target control --build-arg VERSION=<PHASE2_VERSION> -t remote-audio-control:<PHASE2_VERSION> .`
4. Validates the merged Compose configuration with `config --quiet`, writes the generated ignored `.remote-audio.runtime.yaml` overlay only when WebRTC is enabled, starts the stack with `up -d` (control published on `127.0.0.1:${CONTROL_PORT:-18090}` only, or loopback `/healthz` on that same port with host networking when WebRTC is enabled), applies the Tailscale Serve mapping when selected, and waits for `http://127.0.0.1:<port>/healthz`.

The control token is stored in `.env` and is **not printed** by the CLI. Read it locally when needed:

```sh
sed -n 's/^CONTROL_TOKEN=//p' .env
```

Then open the URL, sign in with `CONTROL_TOKEN`, use the temporary authenticated desktop viewer for the one-time Spotify login, and start playback. See [deploy/phase2/README.md](../deploy/phase2/README.md) and [deploy/spike/README.md](../deploy/spike/README.md).

## Scriptable / non-interactive install

Non-interactive mode requires explicit decisions:

```sh
# Tailscale Serve (recommended)
./scripts/remote-audio install --non-interactive --acknowledge-spotify-setup \
  --discovery mpris-only --access tailscale --yes

# Existing HTTPS reverse proxy or Cloudflare Tunnel
./scripts/remote-audio install --non-interactive --acknowledge-spotify-setup \
  --discovery mpris-only --access proxy \
  --origin https://audio.example.com --allowed-hosts audio.example.com --yes

# Local loopback smoke test (plain HTTP; .env sets CONTROL_COOKIE_SECURE=false)
./scripts/remote-audio install --non-interactive --acknowledge-spotify-setup \
  --discovery mpris-only --access local --control-port 18090 --yes

# Optional discovery (uses Spotify's internal interfaces)
./scripts/remote-audio install --non-interactive --acknowledge-spotify-setup \
  --discovery enable --acknowledge-discovery-risk --access tailscale --yes

# Optional WebRTC alongside HTTP (explicit tailnet IPv4 + UDP port)
./scripts/remote-audio install --non-interactive --acknowledge-spotify-setup \
  --discovery mpris-only --access tailscale \
  --webrtc enable --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123 --yes
```

Useful flags: `--control-port`, `--tailscale-https-port` (default 443), `--version` (default `0.1.0`), `--origin`, `--allowed-hosts`, `--webrtc`, `--webrtc-ip`, `--webrtc-udp-port`, `--wait-timeout`, `--repo-dir`. `--yes` skips confirmation prompts in interactive mode, but in non-interactive mode it does **not** replace `--acknowledge-spotify-setup` or `--acknowledge-discovery-risk`. WebRTC is disabled by default; enabling it requires both an explicit tailnet IPv4 in `100.64.0.0/10` and an explicit UDP port, and refuses wildcard/loopback/public addresses. The installer writes the settings to `.env` and generates the ignored `.remote-audio.runtime.yaml` host-networking overlay only while enabled.

`--allowed-hosts` defaults to the origin host (including a non-default port when present). `CONTROL_ORIGIN` must be an exact `https://host[:port]` with no path/query; `.invalid` placeholders are rejected. If `.env` already has a different origin, port, version or access value, `install` refuses to overwrite it instead of silently changing configuration.

## Access options and limitations

### Tailscale Serve (recommended)

For tailnet-only HTTPS, the CLI checks the installed CLI/version, authentication/backend state, MagicDNS name, existing Serve mappings for the chosen HTTPS port, and Funnel state before mutations. It never runs `tailscale reset` or `tailscale funnel`, and never calls `tailscale up`; if the host is not authenticated it stops and guides you:

```sh
sudo tailscale up
# complete the browser login, then re-run the install command
```

Mapping applied after the stack starts:

```sh
tailscale serve --bg --https=<https-port> http://127.0.0.1:<control-port>
```

Official CLI reference verified **2026-01-26** at <https://tailscale.com/docs/reference/tailscale-cli/serve> (last validated Jan 26, 2026). Actual capabilities relevant here:

- `--bg` runs persistently in the background and Serve resumes after reboot or `tailscale down`/`tailscale up`; without `--bg` it must be restarted manually.
- `--https=<port>` exposes an HTTPS server (default HTTPS), with automatically provisioned TLS; a local target may be a full loopback URL such as `http://127.0.0.1:18090` (`tailscale serve` only supports loopback `http://127.0.0.1` proxy targets).
- `tailscale serve status [--json]` reads current mappings. The status and status JSON outputs differ for Services; the CLI reads the text status and does not rely on JSON structure.
- `tailscale serve reset` clears all Serve configuration, and `funnel` is a separate public-exposure command. This CLI uses neither.
- The Serve/Funnel CLI flags changed in Tailscale **1.52**; older CLIs are rejected with an upgrade message. `--yes` exists in current docs for non-interactive updates, but this CLI does not depend on it.

Conflict handling: the CLI parses `tailscale serve status` text strictly. Funnel state, unrecognized/unknown output, non-web mappings, and mappings with a non-exact root target (for example `http://127.0.0.1:<control-port>/path`) are never treated as "no mapping" or "same". If the chosen HTTPS port already maps a different target/path or the status output is not understood, install/update refuse before changing Docker or Serve. An existing identical root mapping to `http://127.0.0.1:<control-port>` is accepted and left untouched. To use a different port, pass `--tailscale-https-port` (existing env values are preserved). `uninstall` does not modify Serve; it prints the manual `off` command for the exact mapping.

Limitations: devices must be on the tailnet with Tailscale and trust the `*.ts.net` certificate; this does not expose the service publicly (do not enable Funnel). Tailscale authentication and MagicDNS remain operator-managed.

### Existing HTTPS reverse proxy or Cloudflare Tunnel

This mode writes `CONTROL_ORIGIN`, `CONTROL_ALLOWED_HOSTS` and the rest of `.env` only; it does not configure, validate or change any proxy, DNS record, tunnel or certificate. Configure your existing proxy/tunnel to:

- Terminate trusted HTTPS at the exact origin you configured (the app uses Secure cookies in this mode; plain HTTP is not a supported public path).
- Forward to `http://127.0.0.1:<control-port>`. Keep the control port on host loopback.
- Preserve the original `Host` header so it exactly matches `CONTROL_ALLOWED_HOSTS` (including a non-default port if used), or configure the proxy's Host header to a listed value. Mismatched Host/Origin values fail same-origin checks.
- Support WebSocket upgrades and long-lived streaming/SSE without buffering or short idle timeouts.
- Serve the app at the origin root; path-prefix routing is not supported by the app's origin checks.

Cloudflare Tunnel specifics: Cloudflare terminates TLS at its edge, so traffic is not end-to-end encrypted to your host and is subject to your Cloudflare account/terms/privacy. A tunnel can be publicly reachable unless you add Cloudflare Access or another access policy; do not rely on the control token alone to make a public endpoint safe. Cloudflare Tunnel forwards HTTP/WebSocket traffic, not the optional WebRTC UDP transport (WebRTC is disabled by default; even when enabled it uses a separate explicit tailnet IP/UDP path, not the tunnel). Verify Host-header behavior, streaming buffering/timeouts and WebSocket behavior on your own setup; the CLI and doctor do not test external proxy configuration.

### Local loopback test only

`--access local` sets `CONTROL_ORIGIN=http://127.0.0.1:<control-port>`, `CONTROL_ALLOWED_HOSTS=127.0.0.1:<control-port>`, and writes `CONTROL_COOKIE_SECURE=false` to `.env` so a local browser can sign in over plain HTTP. Other production hardening (strong distinct tokens, origin/host allowlist, loopback-only binding, read-only container, no published VNC) remains.

**Never expose local mode beyond the host.** Use it only for smoke testing. For remote/phone access use Tailscale Serve or a properly secured HTTPS proxy.

## Maintenance commands

All commands accept `--repo-dir DIR` and work from any current directory. `status` and `doctor` are read-only.

### `status`

Shows configuration presence/mode, whether validation reports issues, Spotify setup, discovery and access modes, WebRTC mode/settings and runtime-overlay presence, origin/allowed hosts, control port, version, container states/health, volume and image presence, control `/healthz`, and Tailscale Serve mapping state when applicable. It does not print tokens. Exits `0` only when the stack is healthy and reachable.

### `doctor`

Read-only diagnostics with PASS/WARN/FAIL lines and exit status `1` on failures. Checks OS/architecture, required repository files, tools/Docker/Compose/daemon, `.env` mode `600`, token strength/distinctness, origin/allowed-host consistency, port/version, discovery consistency and bridge paths, `CONTROL_COOKIE_SECURE` consistency, WebRTC tailnet IP/UDP settings and generated runtime-overlay presence, `docker compose ... config --quiet`, local images, named volumes, container health, loopback-only port `18090` (or configured port), absence of a `6080`/noVNC listener, `/healthz`, access-specific Tailscale/mapping/Funnel checks, backup directory mode, and (when WebRTC is enabled) that UDP listens on the explicit tailnet IP/port rather than a wildcard. It never builds, starts, stops, deletes, resets Serve or calls Funnel.

### `update`

`scripts/remote-audio update [--version TAG] [--discovery mpris-only|enable] [--acknowledge-discovery-risk] [--webrtc disabled|enable] [--webrtc-ip IPV4] [--webrtc-udp-port PORT] [--no-backup]`

- Requires an existing valid `.env` and all five volumes.
- Checks access prerequisites (`tailscale` preflight/conflict/Funnel check; `proxy` just reminds you to recheck your tunnel).
- Creates a **pre-update safety backup by default** unless `--no-backup` is given.
- Rebuilds images in the same base → Spicetify → control order with the current or new `PHASE2_VERSION` tag, updates explicit config keys atomically (existing tokens/origin/settings preserved), validates Compose, and recreates services with `up -d`. Named volumes are never removed.
- `--discovery enable` requires `--acknowledge-discovery-risk`; existing discovery choice is preserved when the flag is omitted. Legacy `.env` files that requested discovery without bridge paths are migrated to the explicit `BRIDGE_SOCKET`/`BRIDGE_TOKEN_FILE` values.
- `--webrtc enable` requires explicit tailnet IPv4 and UDP port settings (or preserves valid existing values); `--webrtc disabled` removes the generated ignored runtime overlay. Existing WebRTC choice is preserved when the flag is omitted.
- It does **not** run `git pull`, push images, or touch Tailscale Serve outside the same safe mapping/conflict rules.

### `backup`

`scripts/remote-audio backup [--backup-dir DIR]` (default `<repo>/backups`, mode `700` when created).

Creates `remote-audio-manual-<UTC timestamp>.tar.gz` (mode `600`) plus adjacent `.sha256`, containing:

- `spotify-spike-config` (Spotify config/profile)
- `spotify-spike-machine` (machine-id needed to keep Spotify login)
- `spotify-spike-data`
- `.env` (tokens and origin configuration)

`spotify-spike-cache` and `spotify-spike-shared` (ephemeral sockets/tokens) are intentionally excluded. The Compose-managed `audiocontrol-state` volume (`CONTROL_STATE_FILE`; paired-device/session metadata only, with no cookie or CSRF bearer values) is also not part of this archive. Pair devices again after a full restore to a fresh host, or back up that volume separately if you need to preserve paired-device registrations and revocations. The helper runs a pinned read-only, network-disabled Debian container as root only to read the mounted volumes and stream the tar archive to the host. Relative `--backup-dir` paths are resolved to absolute paths before being passed to Docker bind mounts. If the backup directory already exists, its permissions are left unchanged (a warning suggests mode `700`); only directories created by the CLI are set to `700`.

If the project stack is running, backup briefly pauses its containers for a consistent read and unpauses them afterward; failure to pause aborts before tar, and failure to unpause is reported with the exact manual unpause command. Hardlinks are stored as independent files. Backup rejects symbolic links, including links to existing files, so that a profile cannot pull in files from outside its volume. Before an archive is reported as successful, the CLI runs the same layout/type/path/configuration validation used by `restore`; archives containing unsupported entries (for example a FIFO, device, dangling/looping symlink, or invalid `.env`) are deleted and backup fails with remediation instead of leaving an archive restore would reject. Volatile/read errors during tar also fail safely without publishing an archive. **Backups contain credentials and Spotify profile data. Keep them private, out of Git, and never share them in issues or chat.** Existing volumes must exist; backup never creates or deletes volumes.

### `restore`

`scripts/remote-audio restore ARCHIVE [--yes] [--no-safety-backup] [--start] [--backup-dir DIR]`

Safe defaults and ordering:

1. Resolves the archive path to an absolute path, verifies the adjacent `.sha256` when present (a warning is shown if no checksum file exists), validates the gzip tar archive, rejects symlinks/hardlinks/devices, rejects path traversal/absolute paths/backslashes and any top-level entry other than the three supported profile volumes plus `.env`, and rejects duplicate `.env` entries.
2. Extracts and validates the archived `.env` in a private temporary directory before touching host state. Invalid tokens/origin/hosts/mode fail closed.
3. Requires confirmation (`y`/`yes` interactively, or `--yes` non-interactively; default no).
4. Creates a **safety backup** of current data/config by default unless `--no-safety-backup` is passed. If an existing `.env` or target volume would be replaced but a complete safety backup cannot be created because the install is partial, restore refuses before any mutation; pass `--no-safety-backup` explicitly to accept that risk. On a genuinely empty system (no `.env` and no existing target volumes), restore proceeds without a safety backup.
5. Stops the stack with `docker compose ... down` (never `down -v`), clears the selected target volumes with a helper container, restores their contents, atomically installs the archived `.env` with mode `600`, and syncs the generated ignored runtime overlay to that `.env`.
6. Leaves the stack stopped by default and prints the exact Compose start command (including the generated overlay when WebRTC is enabled); pass `--start` to create any missing external volumes required by the stack (including `spotify-spike-shared` and `spotify-spike-cache` on an empty system), run `up -d` and wait for health. Tailscale Serve mapping is not changed.

If restore fails after clearing a volume, the safety backup path is printed. Restore rejects modified/corrupt archives before any mutation wherever checksum/layout/type/env validation catches them. The same validation is applied to archives created by `backup` before backup reports success.

### `uninstall`

`scripts/remote-audio uninstall [--yes] [--remove-images] [--remove-volumes] [--remove-config]`

Safe default after confirmation: stops/removes containers and the project network with `docker compose ... down` (never `down -v`) and **keeps named volumes/profile data, `.env`, local images, backups and Tailscale Serve configuration**. Non-interactive use requires `--yes`; declining the prompt changes nothing.

Explicit destructive extras:

- `--remove-volumes` removes only the five fixed named volumes via `docker volume rm` after Compose down. This deletes Spotify login/profile data.
- `--remove-config` removes `<repo>/.env` (secrets) and the generated ignored runtime overlay if present.
- `--remove-images` removes the three locally built tags (`spotify-spike:dev`, `spotify-spicetify:<version>`, `remote-audio-control:<version>`).

Backups are never removed automatically. Tailscale Serve is never reset or changed; for Tailscale installs the CLI prints the exact manual disable command, e.g. `tailscale serve --https=443 http://127.0.0.1:18090 off`.

## Security notes

- Generated token entropy is 256 bits (`openssl rand -hex 32`, with `/dev/urandom` + `od` fallback). Tokens are distinct and are never printed by the CLI or tests.
- `.env` and backups are created with `umask`-private temporary files, atomic renames, mode `600`; newly created backup directories use mode `700` (preexisting directories are never chmodded). The CLI refuses symlinked `.env` files.
- Existing `.env` values (tokens, origin, hosts, port, version, unknown settings) are preserved; a changed explicit value fails instead of silently overwriting. Use `update` for version/discovery changes and edit `.env` deliberately for origin/port changes.
- Compose forces control to `APP_ENV=production`, loopback-only host binding and read-only root filesystem. No `6080`/VNC port is published.
- MPRIS-only is the default; discovery requires explicit opt-in values and terms acknowledgement. WebRTC is disabled by default; host networking is used only through the generated ignored runtime overlay while WebRTC is explicitly enabled, and it binds only an explicit tailnet IPv4 and UDP port (no wildcard bind/publish, no STUN/TURN). The HTTP transport remains available on host loopback as default/fallback.
- Do not commit `.env`, the ignored runtime overlay, backups, profile volumes, built images, or private deployment notes. Do not enable Funnel or expose the control service publicly without your own access and terms review.

## Tests

Run the isolated CLI suite (uses mocks for Docker, Tailscale, curl and ss; creates/deletes only temporary sandbox files; no real host, network, Docker daemon or Tailscale changes):

```sh
bash tests/cli/remote-audio-test.sh
```

The suite covers help/preflight refusals, token generation/privacy, build order, volume preservation, existing `.env` preservation and overwrite refusal, Tailscale version/auth/Funnel/conflict/idempotent mapping paths with no reset/funnel/up calls, failed/unknown/non-web/path-suffix Serve status refusal, large-tailnet `status --json` parsing under `pipefail`, proxy/local/discovery modes, old-installer `.env` migration compatibility, WebRTC opt-in validation/overlay lifecycle (enable/disable/update, explicit tailnet IP/UDP, no host networking when disabled), interactive prompts, update backup/preservation, backup/restore contents/confirmation/safety backup/order, preexisting backup directory mode preservation, relative backup/archive paths, pause/unpause around live backups, symlink rejection and hardlink dereferencing and real-tar round trips, FIFO/dangling-symlink backup rejection, malicious archive rejection (path traversal, symlink, bad checksum), empty-system restore `--start` external volume creation, partial-restore refusal without a safety backup, safe/explicit uninstall behavior, read-only status/doctor (including WebRTC UDP wildcard rejection), and static compose file checks.

## Known limits

- Only Ubuntu/Debian x86_64 is supported first; other distributions/architectures fail closed.
- Tests use mocks; they do not prove real Docker builds, Tailscale network behavior, proxy/Cloudflare Tunnel behavior, or host audio/Spotify playback on a target host.
- Systemd unit templates in `deploy/systemd/` are not installed or modified by the CLI.
- Signing in to Spotify in the temporary desktop viewer and signing in to your Tailscale or Cloudflare account remain manual steps. Android QR pairing is optional and creates a playback-only session; use the primary control token to manage extensions from Android.
- Images are built locally and never pushed automatically; do not publish profile data or built images.

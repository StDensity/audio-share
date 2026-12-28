# Configure the control service

Docker Compose generates the tokens on first start. To customize the service, put your settings in `.env` next to `compose.yaml` and run `docker compose up -d` again. See the [example environment file](../.env.example).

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
| `CONTROL_ORIGIN` | Your private HTTPS origin (or a loopback HTTP origin for local use). |
| `CONTROL_ALLOWED_HOSTS` | The matching hostname (including a non-default port when present). |
| `CONTROL_TOKEN` | Optional legacy override. Leave blank on a fresh Docker install so a private token is generated and persisted in the `audiocontrol-state` volume (`docker compose exec control cat /var/lib/audiocontrol/control-token`). |
| `LIFECYCLE_TOKEN` | Optional legacy override. Leave blank on a fresh Docker install so the shared lifecycle token is generated on first start. |
| `CONTROL_COOKIE_SECURE` | Empty derives from the origin: Secure for HTTPS and plain for an explicit loopback HTTP origin. |
| `DISCOVERY_APPROVED` / `ENABLE_BRIDGE` | Fresh Docker installs leave `DISCOVERY_APPROVED` unset and enable the bridge plumbing after the one-time browser setup acknowledgement. Legacy `false` / `0` keeps the safe MPRIS fallback and is never silently upgraded. |
| `BRIDGE_SOCKET` / `BRIDGE_TOKEN_FILE` | Defaults to the shared bridge socket/token for fresh installs. Legacy MPRIS-only `.env` blank values are preserved. |
| `CONTROL_STATE_FILE` | Absolute path for persistent session/pairing metadata. Compose sets `/var/lib/audiocontrol/sessions.json` in the private `audiocontrol-state` volume. If unset, sessions and pairing revocations are in memory only and reset on restart. |
| `CONTROL_PAIR_TTL` | Optional pairing-code lifetime (default `2m`, range `30s`-`10m`). |
| `CONTROL_PAIRED_TTL` | Optional paired-device session lifetime (default `720h`, 30 days; range `1h`-`8760h`). |
| `CONTROL_PAIR_RATE` | Optional pairing-code creation rate limit per minute (default `10`, range `1`-`120`). |
| `CONTROL_PAIR_EXCHANGE_RATE` | Optional pairing exchange rate limit per minute (default `10`, range `1`-`120`). |

## Versions

Compose uses `prod` for production checkouts and `dev` for development. Release files use the GitHub tag, such as `v0.1.0`.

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
3. Set `CONTROL_STATE_VOLUME` in your existing `.env` to the exact name you recorded. This reuses the volume containing your sessions, paired devices and setup state.
4. Update the checkout and run `docker compose up -d --build`. The Spotify profile volumes keep their existing names.

[Quick start](installation.md) · [All guides](README.md)

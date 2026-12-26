# Configure the control service

The installer creates the `.env` file and generates the required secrets for you. Use the [manual setup template](../deploy/phase2/env.example) only if you are following the [advanced Compose instructions](../deploy/phase2/README.md).

| Setting | What to use |
| --- | --- |
| `CONTROL_ORIGIN` | Your private HTTPS origin (or a loopback HTTP origin only for `--access local`). |
| `CONTROL_ALLOWED_HOSTS` | The matching hostname (including a non-default port when present). |
| `CONTROL_TOKEN` | The secret you enter in the browser or Android app. |
| `LIFECYCLE_TOKEN` | A different secret for internal service communication. |
| `PHASE2_VERSION` | The tag used for both the Spicetify and control images. |
| `CONTROL_COOKIE_SECURE` | Secure cookies are the default (`true`); the installer sets `false` only for explicit local loopback HTTP testing. |
| `DISCOVERY_APPROVED` / `ENABLE_BRIDGE` | MPRIS-only defaults: `false` / `0`. Discovery is an explicit opt-in after its risks are acknowledged. |
| `BRIDGE_SOCKET` / `BRIDGE_TOKEN_FILE` | Blank for MPRIS-only. The installer sets `/run/audiocontrol/bridge.sock` and `/run/audiocontrol/bridge.token` when discovery is enabled. |
| `REMOTE_AUDIO_WEBRTC_MODE` | `disabled` by default. `enabled` requires the installer flags below and enables the generated host-networking runtime overlay only while enabled. |
| `WEBRTC_BIND_IP` / `WEBRTC_ADVERTISE_IP` | Explicit tailnet IPv4 addresses in `100.64.0.0/10` when WebRTC is enabled; no wildcard bind. |
| `WEBRTC_UDP_PORT` | One explicit UDP port (1-65535) when WebRTC is enabled. |
| `CONTROL_STATE_FILE` | Absolute path for persistent session/pairing metadata. Compose sets `/var/lib/audiocontrol/sessions.json` in the private `audiocontrol-state` volume. If unset, sessions and pairing revocations are in memory only and reset on restart. |
| `CONTROL_PAIR_TTL` | Optional pairing-code lifetime (default `2m`, range `30s`-`10m`). |
| `CONTROL_PAIRED_TTL` | Optional paired-device session lifetime (default `720h`, 30 days; range `1h`-`8760h`). |
| `CONTROL_PAIR_RATE` | Optional pairing-code creation rate limit per minute (default `10`, range `1`-`120`). |
| `CONTROL_PAIR_EXCHANGE_RATE` | Optional pairing exchange rate limit per minute (default `10`, range `1`-`120`). |

For manual setup, generate each token separately with `openssl rand -hex 32`. Keep the file private and out of Git.

The Compose stacks mount the private `audiocontrol-state` volume for `CONTROL_STATE_FILE`; it holds session metadata (role, label, timestamps), not cookie or CSRF bearer values. The CLI backup/restore archives the Spotify profile volumes and `.env`, not `audiocontrol-state`; back up that volume separately if you need to preserve paired-device registrations or revocations across a host move, or pair the devices again after restoring. A manual non-Compose run without `CONTROL_STATE_FILE` logs a warning and loses revocations and paired sessions when it restarts.

## Optional WebRTC transport

WebRTC is disabled by default and only becomes available when explicitly enabled. The supported setup path is the installer:

```sh
./scripts/remote-audio install --webrtc enable \
  --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123
# or change an existing installation:
./scripts/remote-audio update --webrtc enable \
  --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123
```

The installer validates the explicit tailnet IPv4 and UDP port, writes the
settings to `.env`, and generates the ignored `.remote-audio.runtime.yaml`
runtime overlay. That overlay switches only the control service to host
networking while WebRTC is enabled, keeps control HTTP on
`127.0.0.1:<control-port>`, and is removed by `update --webrtc disabled`. The
existing HTTP stream remains the default/fallback transport. Keep the UDP port
private to your tailnet/network boundary; the CLI does not change firewall or
Tailscale ACL rules.

Point your trusted HTTPS reverse proxy or Tailscale Serve at the loopback
control port (default `18090`). Keep development services off the public
internet. Validate the [Compose configuration](../deploy/phase2/README.md#configure)
for your chosen mode before starting it.

[Continue installation](installation.md) · [All guides](README.md)

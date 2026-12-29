# Security policy

Use the latest supported release or source revision when reporting a vulnerability.

Please report security issues through GitHub's **Report a vulnerability** option
in the repository's Security tab. Do not file suspected vulnerabilities as
public issues or include exploit details in public discussions.

If private vulnerability reporting is unavailable, contact the project
maintainers privately through a channel listed on the repository profile. Do
not send credentials, Spotify profile data, or private deployment information.

This project is self-hosted software. Operators are responsible for protecting
tokens, TLS termination, network exposure, and any third-party music-service
accounts or clients they choose to connect.

Fresh Docker installs generate distinct secrets on first start and print a
one-time setup code in the local control container logs; the browser claim is
one-time, rate limited, and covered by the same Origin/Host allowlist checks as
sign-in. Keep the control port on host loopback and never expose the setup
page or container logs to untrusted networks.

Public GHCR images (`ghcr.io/stdensity/audio-share-control` and
`ghcr.io/stdensity/audio-share-runtime`) exclude Spotify, Spicetify and Marketplace; the runtime downloads those
from pinned, checksum-verified upstream releases into a local persisted volume
at startup. Keep that volume, `.env`, backups and logs private, and never
publish them. The Docker socket is never mounted, including for update checks.

The release `compose.yaml` pulls the public images rather than building from
source. Web and Android Settings show versions and update notices using public
stable GitHub Release metadata. Android automatic checks can be disabled in its
Settings; web server checks can be disabled with `UPDATE_CHECK_ENABLED=false`.
Both cache automatic checks for up to 24 hours, and installs remain manual.
Android opens the signed release APK for installation. Update checks do not use
a Docker socket.

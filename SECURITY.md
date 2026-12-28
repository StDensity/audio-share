# Security policy

Use the latest supported source revision when reporting a vulnerability.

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
page or container logs to untrusted networks. The Docker socket is never
mounted. Release portable Compose files build from the repository source and
never publish images.

# Spotify and Spicetify: what to know

Remote Audio runs Spotify Desktop on your own Linux computer and controls it
from a phone:

- The default **MPRIS-only** mode controls Spotify using its desktop media
  controls. It does not start the optional discovery bridge.
- **Discovery** adds Spotify search and library features through a Spicetify
  extension that uses Spotify's internal client interfaces. Those interfaces
  can change without notice.
- **Optional WebRTC** is disabled by default. When explicitly enabled it binds
  an explicit tailnet IPv4 and UDP port and keeps HTTP available as the default
  and fallback transport.

This project is independent of Spotify and Spicetify. You sign in with your own
account and are responsible for following the terms and licenses that apply to
you. The project does not include Spotify or Spicetify application binaries,
account profiles, credentials, or media. Do not publish images or backups that
contain your signed-in profile or third-party materials. This is practical
guidance, not legal advice.

The Spotify setup has passed automated software checks, but a clean Linux-host
install and phone connection have not yet been verified together. Updates to
Spotify or Spicetify may require changes to the integration.

Only connect accounts and media you are authorized to use. Keep the control
interface and signed-in Spotify session on a private network.

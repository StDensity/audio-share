# Get Spicetify Marketplace on your phone

This guide sets up Spotify Desktop on a Linux computer and lets you open its
Spicetify Marketplace from your phone. The computer stays on and runs Remote
Audio.

## Before you start

- An Ubuntu or Debian computer with an Intel or AMD 64-bit processor.
  Run `uname -m` to check. The installer requires `x86_64` and does not
  support ARM hosts.
- Git, curl and Docker Engine with the Compose plugin. Run `docker info`
  and `docker compose version` as the user who will run the installer.
- A Spotify account.
- For private access away from home, [Tailscale](https://tailscale.com/download)
  installed and signed in on both the computer and phone. Enable MagicDNS
  and use Tailscale 1.52 or newer on the computer.

You can use the web player in your phone’s browser. The optional Android app
currently requires a [build from source](android.md).

The Spotify setup uses third-party software and is not an official Spotify or
Spicetify product. Updates may affect compatibility. See the
[plain-language notes](integrations-and-terms.md).

## 1. Download Remote Audio

On the Ubuntu or Debian computer, open a terminal and clone the
[Remote Audio repository](https://github.com/StDensity/audio-share).

```sh
git clone https://github.com/StDensity/audio-share.git remote-audio
cd remote-audio
```

You need Git installed to run `git clone`. If you do not have Git, install it
with your Linux software manager first. Docker Engine and its Compose plugin
must also be installed; follow [Docker's Ubuntu installation guide](https://docs.docker.com/engine/install/ubuntu/).

## 2. Install

From inside the `remote-audio` folder, run:

```sh
./scripts/remote-audio install
```

The installer asks how you want the phone to reach the computer:

- **Tailscale** — recommended for using your phone privately from home or away.
  Install and sign in to Tailscale on both devices first.
- **Local** — only for testing in a browser on the Linux computer. It does not
  let your phone connect.
- **Proxy** — choose this only if you already have an HTTPS reverse proxy or
  Cloudflare Tunnel. See [advanced setup](self-hosting.md).

Keep the recommended **MPRIS-only** option for the simplest setup. The optional
discovery mode adds extra Spotify features but relies on Spotify's internal
interfaces and can stop working after updates. WebRTC is disabled by default;
advanced setup can enable it with an explicit tailnet IPv4 and UDP port while
keeping HTTP available as the fallback.

The installer builds Spotify Desktop and the Remote Audio control service on
your computer, creates private storage for the Spotify profile, and generates
the sign-in secrets. It does not sign in to Spotify for you. The default
MPRIS-only mode uses Spotify's standard desktop playback controls; optional
discovery adds extra features through a Spicetify extension.

## 3. Sign in and play

1. Open the private URL shown by the installer and sign in to Remote Audio
   using the control token. The installer explains how to read the token on the
   Linux computer.
2. Select **Start Spotify** and wait for the sign-in panel. Use the Spotify
   login code to sign in to your Spotify account.
3. Open **Settings → Manage Extensions** to view the hosted Spotify desktop.
   Open **Marketplace** inside Spotify, then close the viewer when finished.
4. Start a track and check that you hear it in Remote Audio. On your phone,
   open the same private HTTPS URL in a browser or
   [connect the Android app](android.md). Use the primary control token to
   manage extensions. Android QR pairing grants playback access only.

To check remote access, turn off Wi-Fi on your phone and keep Tailscale
connected over mobile data.

## Need another setup?

For Cloudflare Tunnel, an existing reverse proxy, or manual Docker/Compose
instructions, see the [advanced self-hosting guide](self-hosting.md). For help,
see [troubleshooting](troubleshooting.md) or the
[Marketplace guide](marketplace.md).

[All guides](README.md)

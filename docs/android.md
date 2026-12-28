# Android setup

Already running Remote Audio? Have your server's HTTPS address and control
token ready. If you haven't set up the server yet, [start here](installation.md).

## 1. Get the app

On your phone, open [GitHub Releases](https://github.com/StDensity/audio-share/releases).
Under **Assets**, download the latest signed Android **.apk** file. Tap the
download and follow Android's installation prompts. Only install signed release
APKs from the official Releases page.

If no APK is listed yet, open your server's HTTPS address in your phone's
browser. You can listen and manage extensions there too.

## 2. Sign in

1. Use [Tailscale](https://tailscale.com/) or another private access service to make Remote Audio available over HTTPS on your phone.
2. In the app, enter your HTTPS URL in **Server URL**.
3. Enter your **Control token** and tap **Sign in**.

[Find your control token](installation.md#4-connect-your-phone)

## 3. Versions and updates

Open **Settings** to see the app version and the server version. Select the
manual check to look for updates; automatic checks run at most once every 24
hours and can be turned off. Update notices come from the latest stable GitHub
Release.

When an update is available, the app downloads the signed release APK; Android
prompts you to install it manually over the existing app. Update checks do not
use a Docker socket and do not change your server. See [updates and backups](configuration.md#updates-and-backups)
for server updates.

## 4. Open Marketplace

Tap **Start Spotify** if the player is stopped. Once you're signed in to
Spotify, open **Settings → Spotify Desktop → Manage Extensions**.
Select **Marketplace** in the desktop viewer and [choose an extension](marketplace.md).

## Just want to listen?

In the web app on your computer, select **Show pairing code**. On the Android
sign-in screen, tap **Pair with QR code → Scan QR code**. Check the server
address before confirming. This gives the phone playback access only.
To manage extensions later, sign out and sign in with the control token.

[Connection help](troubleshooting.md) · [All guides](README.md)

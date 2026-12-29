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

Your sign-in is kept in encrypted app storage and slides forward with meaningful app use. Primary and QR-paired sessions both default to 30 days of inactivity, with independent server settings. Usage renews at most once per day (or more often for a shorter configured lifetime), and no session can live more than 365 days from sign-in. Passive playback, background sync, stream heartbeats and live updates do not count as activity. Sign out or revoke the session on the web to end it immediately. The control token itself is not stored by the app.

[Find your control token](installation.md#4-connect-your-phone)

## 3. Versions and updates

Open **Settings** to see the app version and the server version. Select the
manual check to look for updates. **Check automatically** enables or disables
the app's once-per-day check. Update notices come from public stable GitHub
Release metadata.

To update, download the signed APK and open it on your phone. Android will
ask you to confirm installation. If you previously installed a debug APK with
the same app ID, Android may reject the release signature. Make sure you can
sign in again before uninstalling a debug build, since uninstalling clears
local app data. See [updates and backups](configuration.md#updates-and-backups)
to update the server separately.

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

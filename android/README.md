# Remote Audio for Android

Native Kotlin/Jetpack Compose client for the Remote Audio control service. The
app connects to a self-hosted service over HTTPS, authenticates with a control
token, and plays the live Ogg/Opus stream through Media3. Playback and device
integration details are described in the root [README](../README.md).

## Build and test

Requirements:

- JDK 17
- Android SDK Platform 37.2 and Build-Tools 36.0.0
- Network access to Google Maven and Maven Central for Gradle dependencies

From this directory:

```sh
./gradlew --no-daemon testDebugUnitTest
./gradlew --no-daemon :app:assembleDebug
```

The debug APK is written to `app/build/outputs/apk/debug/app-debug.apk` and is
signed with the Android toolchain's local debug key. Do not publish debug APKs as
production releases. Release signing credentials must be supplied locally via
the `AUDIO_SHARE_RELEASE_*` environment variables; never commit signing keys or
passwords.

## Connect to a server

1. Install the latest signed release APK from
   [GitHub Releases](https://github.com/StDensity/audio-share/releases) on your
   device.
2. Enter the HTTPS origin of your own Remote Audio control service and its control
   token.
3. Sign in, then use the playback controls. The app does not bundle a server,
   music-service account, or Spotify client.

Open **Settings** to see the app and server versions. The app checks public
latest-release metadata automatically when it starts or returns to the
foreground (at most once every 24 hours) and compares both the Android app and
the connected server against the same trusted stable GitHub release. An
unobtrusive dot on the Settings button marks an available app or server update,
and Settings shows independent status for each as well as copyable server
update instructions for the detected install type. **Check automatically**
controls the daily background check; manual checks remain available and are
throttled for one minute. Update checks work even when your server is offline,
open only trusted GitHub release links for the signed APK, and never install
anything silently. See the [Android setup guide](../docs/android.md) for QR
pairing and Marketplace.

Use a trusted TLS endpoint and keep the service on a private network. Avoid
sharing screenshots or logs that reveal server addresses, tokens, account data,
or media-library contents.

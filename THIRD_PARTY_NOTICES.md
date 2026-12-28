# Third-party notices

Remote Audio's original source code is licensed under Apache-2.0; see
[LICENSE](LICENSE). Third-party dependencies and assets retain their own
licenses and copyright notices.

This file is a best-effort inventory of the third-party components present in
this repository and in the shipped server binaries/web assets. It is not a legal
compliance certification. Some areas remain incomplete and are called out
explicitly below.

## Bundled fonts

The web client bundles Inter Variable and Space Grotesk Variable font files
under the SIL Open Font License, Version 1.1 (OFL-1.1). The copyright notices
for both fonts and the full license text are in
[`licenses/OFL-1.1.txt`](licenses/OFL-1.1.txt).

- Inter: Copyright 2016 The Inter Project Authors
  (<https://github.com/rsms/inter>).
- Space Grotesk: Copyright 2020 The Space Grotesk Project Authors
  (<https://github.com/floriankarsten/space-grotesk>).

## Bundled web client assets

`frontend/control/static/assets/` contains generated JavaScript and CSS build output
for the control client in `frontend/control/client`. The versions and resolved
sources are pinned by `frontend/control/client/package-lock.json`, which also records
SPDX `license` fields for all installed package entries. The production
dependency graph that is bundled into the committed static assets contains
these packages; their exact versions, license identifiers, and collected
license texts are:

| Package | Version | License | License text |
|---|---|---|---|
| `@fontsource-variable/inter` | 5.3.2 | OFL-1.1 | [`licenses/OFL-1.1.txt`](licenses/OFL-1.1.txt) |
| `@fontsource-variable/space-grotesk` | 5.3.1 | OFL-1.1 | [`licenses/OFL-1.1.txt`](licenses/OFL-1.1.txt) |
| `@ui-sdk/core` | 0.1.0-beta.25 | Apache-2.0 | [`licenses/Apache-2.0-ui-sdk.txt`](licenses/Apache-2.0-ui-sdk.txt) |
| `@ui-sdk/react` | 0.1.0-beta.25 | Apache-2.0 | [`licenses/Apache-2.0-ui-sdk.txt`](licenses/Apache-2.0-ui-sdk.txt) |
| `lucide-react` | 1.93.0 | ISC (Feather-derived icons: MIT) | [`licenses/ISC-Lucide.txt`](licenses/ISC-Lucide.txt) |
| `qrcode-generator` | 2.0.4 | MIT | [`licenses/MIT-qrcode-generator.txt`](licenses/MIT-qrcode-generator.txt) |
| `react` | 19.3.1 | MIT | [`licenses/MIT-React.txt`](licenses/MIT-React.txt) |
| `react-dom` | 19.3.1 | MIT | [`licenses/MIT-React.txt`](licenses/MIT-React.txt) |
| `scheduler` | 0.28.0 | MIT | [`licenses/MIT-React.txt`](licenses/MIT-React.txt) |

Those license identifiers were cross-checked against the npm registry metadata
for the exact pinned versions, and the license texts were collected from those
packages' published archives. `@ui-sdk/core` copyright is Vercel, Inc.;
`react`, `react-dom`, and `scheduler` copyright is Meta Platforms, Inc. and
affiliates; `lucide-react` includes the Lucide and Feather notices in its
license file; `qrcode-generator` copyright is Kazuhiko Arase and includes the
DENSO WAVE trademark notice.

The committed CSS also includes generated output from Tailwind CSS 4.3.5 (MIT),
whose license text is in [`licenses/MIT-Tailwind.txt`](licenses/MIT-Tailwind.txt),
and `@ui-sdk/core/layer.css` (covered above). Other entries in
`frontend/control/client/package-lock.json` are development/build/test tooling (for
example TypeScript, Vite, Vitest, jsdom, Testing Library, and Tailwind of
course); they are not vendored as separate runtime code in the committed
static bundle, and their own license metadata is recorded in the lockfile.
Consult the upstream packages for their exact terms and copyright notices.

## Other JavaScript tooling

- `tests/browser/package.json` declares the devDependency `@playwright/test`
  with range `^1.49.0`. `tests/browser/package-lock.json` resolves and pins
  `@playwright/test` 1.66.0 and its test-only dependencies (`playwright` 1.66.0
  and `playwright-core` 1.66.0, all Apache-2.0 per the lockfile). These are
  development/test tools and are not part of the shipped server images or web
  assets.
- `tests/soak/package.json` declares no third-party dependencies; the soak
  harness uses Node.js built-in modules and the Docker CLI.

## Go modules

The server binaries are built from the Go module versions pinned in `go.mod`
and verified by `go.sum`. The modules below are the complete module list for
this source tree at this commit. License texts were collected from the exact
module versions downloaded through the Go module proxy.

| Module | Version | License | License text |
|---|---|---|---|
| `github.com/godbus/dbus/v5` | v5.1.0 | BSD-2-Clause | [`licenses/BSD-2-Clause-godbus.txt`](licenses/BSD-2-Clause-godbus.txt) |
| `github.com/google/uuid` | v1.6.0 | BSD-3-Clause | [`licenses/BSD-3-Clause-google-uuid.txt`](licenses/BSD-3-Clause-google-uuid.txt) |
| `github.com/pion/ice/v4` | v4.4.10 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/webrtc/v4` | v4.2.30 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/datachannel` | v1.6.4 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/dtls/v3` | v3.1.16 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/interceptor` | v0.1.53 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/rtcp` | v1.2.21 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/sctp` | v1.12.3 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/sdp/v3` | v3.0.20 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/srtp/v3` | v3.1.3 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/stun/v4` | v4.0.1 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/transport/v5` | v5.1.7 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/turn/v5` | v5.1.4 | MIT | [`licenses/MIT-Pion.txt`](licenses/MIT-Pion.txt) |
| `github.com/pion/logging` | v0.2.4 | MIT | [`licenses/MIT-Pion-logging.txt`](licenses/MIT-Pion-logging.txt) |
| `github.com/pion/mdns/v2` | v2.2.2 | MIT | [`licenses/MIT-Pion-mdns.txt`](licenses/MIT-Pion-mdns.txt) |
| `github.com/pion/randutil` | v0.1.0 | MIT | [`licenses/MIT-Pion-randutil.txt`](licenses/MIT-Pion-randutil.txt) |
| `github.com/pion/rtp` | v1.10.6 | MIT | [`licenses/MIT-Pion-rtp.txt`](licenses/MIT-Pion-rtp.txt) |
| `github.com/wlynxg/anet` | v0.0.5 | BSD-3-Clause | [`licenses/BSD-3-Clause-wlynxg-anet.txt`](licenses/BSD-3-Clause-wlynxg-anet.txt) |
| `golang.org/x/crypto` | v0.48.0 | BSD-3-Clause | [`licenses/BSD-3-Clause-golang-x.txt`](licenses/BSD-3-Clause-golang-x.txt) |
| `golang.org/x/net` | v0.50.0 | BSD-3-Clause | [`licenses/BSD-3-Clause-golang-x.txt`](licenses/BSD-3-Clause-golang-x.txt) |
| `golang.org/x/sys` | v0.41.0 | BSD-3-Clause | [`licenses/BSD-3-Clause-golang-x.txt`](licenses/BSD-3-Clause-golang-x.txt) |
| `golang.org/x/time` | v0.14.0 | BSD-3-Clause | [`licenses/BSD-3-Clause-golang-x.txt`](licenses/BSD-3-Clause-golang-x.txt) |

Notes on the collected texts:

- `github.com/pion/rtp` v1.10.6's upstream `LICENSE` file contains an unfilled
  copyright placeholder (`Copyright (c) <year> <copyright holders>`). It is
  reproduced verbatim in `licenses/MIT-Pion-rtp.txt`; no copyright holder has
  been invented here.
- `github.com/pion/mdns/v2` v2.2.2's upstream `LICENSE` line is
  `Copyright (c) 2018` (with no holder name); it is reproduced without
  inventing a holder.

## Container images and operating-system packages

The Dockerfiles build from upstream base images and install Debian packages at
build time (for example FFmpeg, CA certificates, and in the test/tooling images
dbus and xdg-dbus-proxy). Those images and packages keep their own licenses and
are not vendored or relicensed by this repository. This notice does **not**
provide a complete inventory of those images, their transitive packages, or
their license texts; review the exact image digests and Debian package
manifests used for a build if you redistribute a built image.

Public GHCR images (`ghcr.io/stdensity/audio-share-control` and
`ghcr.io/stdensity/audio-share-runtime`) contain only Remote Audio components
and exclude Spotify, Spicetify and Marketplace. At startup, the runtime
downloads pinned, checksum-verified releases of those third-party components
directly from upstream into a local persisted volume. They remain subject to
their own terms and licenses, are not redistributed in the images, and must not
be published from that volume, backups or locally built images. No container
images, Spotify/Spicetify binaries, or user profiles are committed to this
repository.

## Android dependencies — incomplete, unresolved

The Android application declares dependencies and Gradle plugins with versions
in `android/build.gradle.kts`, `android/settings.gradle.kts`, and
`android/app/build.gradle.kts`; the Gradle wrapper version is in
`android/gradle/wrapper/gradle-wrapper.properties`. Compose dependencies use a
BOM, so the declared coordinates do not enumerate all resolved artifact
versions.

This repository does **not** include an Android dependency lockfile, a
generated third-party license report, or collected license texts for the
resolved Gradle dependency graph (including AndroidX/Compose, Media3, OkHttp,
Kotlin libraries, Coil, the WebRTC AAR, JUnit, and Gradle plugins). This section
does not enumerate or invent licenses for those dependencies. **The Android
third-party inventory is incomplete and unresolved**; resolve and review the
actual Gradle dependency graph and upstream license notices (for example with
Gradle's dependency and license-report tooling) before distributing an APK or
AAB.

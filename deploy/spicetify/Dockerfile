# syntax=docker/dockerfile:1
#
# Locally built Spotify Desktop runtime with the Spicetify integration layer
# and the Remote Audio lifecycle agent/bridge. Build from the repository root:
#
#   docker compose -f compose.yaml up --build -d
#
# or for a standalone image:
#
#   docker build -f deploy/spicetify/Dockerfile -t spotify-spicetify:prod .
#
# It contains Xvfb, on-demand x11vnc/noVNC, a full desktop Spotify client, the
# capture sidecar, the lifecycle agent, a loopback-only allowlisted bridge and
# the pinned official Marketplace custom app. It uses terms-sensitive
# third-party software and is not vendor-supported; do not publish built
# images.

ARG VERSION=prod
ARG GO_IMAGE=golang:1.25-trixie@sha256:2c4c60ef415fbfa5e90300722293bef36c5e63fae17570ce18f580af933dbd73
ARG BASE_IMAGE=debian:trixie@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2

# ---- lifecycle agent -------------------------------------------------------
FROM ${GO_IMAGE} AS agent

ENV CGO_ENABLED=0 \
    GOTOOLCHAIN=local \
    GOFLAGS=-buildvcs=false

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN go build -trimpath \
      -ldflags "-s -w" \
      -o /out/spotify-agent ./cmd/spotify-agent

# ---- runtime base ----------------------------------------------------------
FROM ${BASE_IMAGE} AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/home/spike \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/run/user/1000

RUN apt-get update && apt-get install -y --no-install-recommends \
        xvfb xauth x11vnc novnc websockify scrot x11-utils \
        dbus dbus-x11 xdg-dbus-proxy zbar-tools \
        pipewire pipewire-pulse wireplumber \
        pulseaudio-utils playerctl socat \
        curl ca-certificates procps iproute2 util-linux \
        libavcodec61 libavformat61 \
        fonts-dejavu-core fontconfig xdg-utils \
    && rm -rf /var/lib/apt/lists/*

# Official Spotify .deb, pinned by version and SHA256. This is a locally built,
# terms-sensitive self-hosted component, not a redistribution mechanism.
RUN cd /tmp \
    && curl -fsSLO https://repository.spotify.com/pool/non-free/s/spotify-client/spotify-client_1.3.4.258.gc60b10b0946a_amd64.deb \
    && echo "20f327441d11b202c82e65b69ec990ef631eb66605da15f41076c049acb718e4  spotify-client_1.3.4.258.gc60b10b0946a_amd64.deb" | sha256sum -c - \
    && apt-get update \
    && apt-get install -y --no-install-recommends ./spotify-client_1.3.4.258.gc60b10b0946a_amd64.deb \
    && rm -f spotify-client_1.3.4.258.gc60b10b0946a_amd64.deb \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1000 -s /bin/bash spike \
    && mkdir -p /home/spike/.config/spotify /home/spike/.cache/spotify \
        /home/spike/.local/share/spotify /opt/spike \
        /run/user/1000 /run/audiocontrol /tmp/.X11-unix \
    && chown -R spike:spike /home/spike /opt/spike /run/user/1000 /run/audiocontrol \
    && chmod 0700 /run/user/1000 \
    && chmod 0770 /run/audiocontrol \
    && chmod 1777 /tmp/.X11-unix

# The browser imports these modules on the authenticated control origin.
# Review Debian noVNC changes before accepting a new asset tree.
RUN cd /usr/share/novnc \
    && test -z "$(find core vendor -type l)" \
    && test "$(find core vendor -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)" \
       = "81f9a37a7647ab30fecac7db7144b744df1c8b1b514360a532746eebf3819c4d"

COPY --from=agent /out/spotify-agent /usr/local/bin/spotify-agent
COPY deploy/spike/start.sh /opt/spike/start.sh
COPY deploy/spike/session.sh /opt/spike/session.sh
COPY deploy/spike/supervise.sh /opt/spike/supervise.sh
COPY deploy/spike/run-dbus-proxy.sh /opt/spike/run-dbus-proxy.sh
COPY deploy/spike/audio-ready.sh /opt/spike/audio-ready.sh
COPY deploy/spike/run-bridge.sh /opt/spike/run-bridge.sh
COPY deploy/spike/status.sh /opt/spike/status.sh
COPY deploy/spike/pcm-capture.sh /opt/spike/pcm-capture.sh
COPY deploy/spike/pcm-sidecar.sh /opt/spike/pcm-sidecar.sh
COPY deploy/spike/login-qr.sh /opt/spike/login-qr.sh
COPY deploy/spike/healthcheck.sh /opt/spike/healthcheck.sh
COPY deploy/spike/mpris-dbus-rules /opt/spike/mpris-dbus-rules
RUN chmod 0755 /opt/spike/start.sh /opt/spike/session.sh /opt/spike/supervise.sh \
      /opt/spike/run-dbus-proxy.sh \
      /opt/spike/audio-ready.sh /opt/spike/run-bridge.sh \
      /opt/spike/status.sh \
      /opt/spike/pcm-capture.sh /opt/spike/pcm-sidecar.sh /opt/spike/login-qr.sh \
      /opt/spike/healthcheck.sh \
    && chmod 0644 /opt/spike/mpris-dbus-rules \
    && chown spike:spike /opt/spike/*.sh /opt/spike/mpris-dbus-rules

# ---- bridge ----------------------------------------------------------------
FROM ${GO_IMAGE} AS bridge

ENV CGO_ENABLED=0 \
    GOTOOLCHAIN=local \
    GOFLAGS=-buildvcs=false

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN go build -trimpath -ldflags "-s -w" -o /out/spotify-bridge ./cmd/spotify-bridge

# ---- spicetify image -------------------------------------------------------
FROM runtime

USER root

ARG SPICETIFY_VERSION=2.46.7
ARG SPICETIFY_SHA256=be73b8c82c445f0d5425ef6044d5d46330fb7a3413d81031225c71bba55bb3e2
ARG SPICETIFY_URL=https://github.com/spicetify/cli/releases/download/v2.46.7/spicetify-2.46.7-linux-amd64.tar.gz

# Official Marketplace v1.0.12 release zip. The SHA-256 is the published release
# asset downloaded by the upstream install.sh (which builds the same URL from
# the tag); the build fails if the asset changes.
ARG MARKETPLACE_VERSION=1.0.12
ARG MARKETPLACE_SHA256=43c8ccff189636cf2a8e8b5ca77e87487d22599ff8dc53b692170f92cbbb4e16
ARG MARKETPLACE_URL=https://github.com/spicetify/marketplace/releases/download/v${MARKETPLACE_VERSION}/marketplace.zip

# Pin both the CLI archive and the official Spotify build (the base image pins
# Spotify 1.3.4.258, inside this CLI's Linux support range).
RUN cd /tmp \
    && curl -fsSLO "${SPICETIFY_URL}" \
    && echo "${SPICETIFY_SHA256}  spicetify-2.46.7-linux-amd64.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/spicetify \
    && tar -xzf spicetify-2.46.7-linux-amd64.tar.gz -C /opt/spicetify \
    && ln -sf /opt/spicetify/spicetify /usr/local/bin/spicetify \
    && rm -f spicetify-2.46.7-linux-amd64.tar.gz

# The official Marketplace zip is pinned by release tag and SHA-256. It is
# installed into the Spicetify CustomApps directory here, at build time; the
# agent never downloads, toggles or applies extensions at runtime.
RUN apt-get update \
    && apt-get install -y --no-install-recommends unzip \
    && rm -rf /var/lib/apt/lists/* \
    && cd /tmp \
    && curl -fsSL "${MARKETPLACE_URL}" -o marketplace.zip \
    && echo "${MARKETPLACE_SHA256}  marketplace.zip" | sha256sum -c - \
    && mkdir -p /home/spike/.config/spicetify/CustomApps \
    && rm -rf /home/spike/.config/spicetify/CustomApps/marketplace \
        /tmp/marketplace-unzip \
    && unzip -q marketplace.zip -d /tmp/marketplace-unzip \
    && mv /tmp/marketplace-unzip/marketplace-dist \
        /home/spike/.config/spicetify/CustomApps/marketplace \
    && test -f /home/spike/.config/spicetify/CustomApps/marketplace/manifest.json \
    && rm -rf marketplace.zip /tmp/marketplace-unzip

COPY --from=bridge /out/spotify-bridge /usr/local/bin/spotify-bridge
COPY deploy/spicetify/remote-bridge.js /home/spike/.config/spicetify/Extensions/remote-bridge.js
COPY deploy/spicetify/remote-bridge.js /opt/spike/remote-bridge.template.js
COPY deploy/spike/session.sh /opt/spike/session.sh
COPY deploy/spike/run-dbus-proxy.sh /opt/spike/run-dbus-proxy.sh

# Give Spicetify write access during apply. Lock the generated entry point below.
RUN mkdir -p /home/spike/.config/spotify /home/spike/.local/state/spicetify \
    && touch /home/spike/.config/spotify/prefs \
    && chown -R spike:spike /usr/share/spotify /home/spike/.config /home/spike/.local \
    && chmod 0644 /opt/spike/remote-bridge.template.js \
    && chmod 0755 /usr/local/bin/spotify-bridge /opt/spike/session.sh \
        /opt/spike/run-dbus-proxy.sh

USER spike
ENV HOME=/home/spike

# Spicetify injects the bridge and the Marketplace custom app at build time.
# The greps make the build fail if either was not referenced by the client.
RUN spicetify config extensions remote-bridge.js \
    && spicetify config custom_apps marketplace \
    && spicetify backup apply --no-restart \
    && grep -Fq "src='extensions/remote-bridge.js'" /usr/share/spotify/Apps/xpui/index.html \
    && grep -Fq "src='extensions/marketplace/extension.js'" /usr/share/spotify/Apps/xpui/index.html \
    && test -s /usr/share/spotify/Apps/xpui/extensions/marketplace/extension.js

# Protect the mandatory script reference and its source template. Only the
# pre-existing bridge file needs to be writable for per-run token injection.
USER root
RUN cd /usr/share/spotify \
    && chown root:root /opt/spike /opt/spike/remote-bridge.template.js \
        . Apps Apps/xpui Apps/xpui/index.html Apps/xpui/extensions \
    && chmod 0755 /opt/spike . Apps Apps/xpui Apps/xpui/extensions \
    && chmod 0644 Apps/xpui/index.html \
    && chmod 0600 Apps/xpui/extensions/remote-bridge.js
USER spike

ENTRYPOINT ["/opt/spike/start.sh"]

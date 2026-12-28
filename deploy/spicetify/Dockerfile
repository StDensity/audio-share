# syntax=docker/dockerfile:1
#
# Clean Spotify Desktop runtime with the Spicetify integration layer and the
# Remote Audio lifecycle agent/bridge. Build from the repository root:
#
#   docker compose -f compose.yaml up --build -d
#
# or for a standalone image:
#
#   docker build -f deploy/spicetify/Dockerfile -t spotify-spicetify:prod .
#
# This image contains only the OS desktop/audio/X11 runtime, the Go agent and
# bridge, and the runtime scripts/template. It contains no Spotify, Spicetify or
# Marketplace downloads or binaries in any layer. At container start the
# runtime installer downloads the pinned, SHA-256 verified upstream packages
# into the dedicated spotify-runtime volume and configures them locally as the
# unprivileged runtime user.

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

# ---- runtime base ----------------------------------------------------------
FROM ${BASE_IMAGE} AS runtime

ARG VERSION=prod

LABEL org.opencontainers.image.title="audio-share-runtime" \
      org.opencontainers.image.description="Spotify Desktop runtime dependencies and Remote Audio integration" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/home/spike \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/run/user/1000

# OS runtime libraries and tools only. Spotify is installed at container start
# from its pinned upstream package; all of its shared-library dependencies are
# provided here explicitly.
RUN apt-get update && apt-get install -y --no-install-recommends \
        xvfb xauth x11vnc novnc websockify scrot x11-utils \
        dbus dbus-x11 xdg-dbus-proxy zbar-tools \
        pipewire pipewire-pulse wireplumber \
        pulseaudio-utils playerctl socat \
        curl ca-certificates procps iproute2 util-linux unzip \
        libavcodec61 libavformat61 \
        libasound2 libatk-bridge2.0-0 libatomic1 libgbm1 \
        libglib2.0-0 libgtk-3-0 libnss3 libxshmfence1 libxss1 \
        libxtst6 libayatana-appindicator3-1 \
        fonts-dejavu-core fontconfig xdg-utils \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1000 -s /bin/bash spike \
    && mkdir -p /home/spike/.config/spotify /home/spike/.cache/spotify \
        /home/spike/.local/share/spotify /opt/spike \
        /run/user/1000 /run/audiocontrol /tmp/.X11-unix \
        /var/lib/spotify-runtime \
    && chown -R spike:spike /home/spike /run/user/1000 /run/audiocontrol \
        /var/lib/spotify-runtime \
    && chmod 0700 /run/user/1000 /var/lib/spotify-runtime \
    && chmod 0770 /run/audiocontrol \
    && chmod 1777 /tmp/.X11-unix

# The browser imports these modules on the authenticated control origin.
# Review Debian noVNC changes before accepting a new asset tree.
RUN cd /usr/share/novnc \
    && test -z "$(find core vendor -type l)" \
    && test "$(find core vendor -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)" \
       = "81f9a37a7647ab30fecac7db7144b744df1c8b1b514360a532746eebf3819c4d"

COPY --from=agent /out/spotify-agent /usr/local/bin/spotify-agent
COPY --from=bridge /out/spotify-bridge /usr/local/bin/spotify-bridge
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
COPY deploy/spike/install-runtime.sh /opt/spike/install-runtime.sh
COPY deploy/spike/set-install-status.sh /opt/spike/set-install-status.sh
COPY deploy/spike/runtime-packages.env /opt/spike/runtime-packages.env
COPY deploy/spike/mpris-dbus-rules /opt/spike/mpris-dbus-rules
COPY deploy/spicetify/remote-bridge.js /opt/spike/remote-bridge.template.js

# Keep runtime scripts, package pins and the bridge template root-owned and
# read-only to the runtime user. Only the dedicated runtime volume is writable
# by spike.
RUN chown root:root /opt/spike /usr/local/bin/spotify-agent /usr/local/bin/spotify-bridge \
    && chmod 0755 /opt/spike /usr/local/bin/spotify-agent /usr/local/bin/spotify-bridge \
      /opt/spike/start.sh /opt/spike/session.sh /opt/spike/supervise.sh \
      /opt/spike/run-dbus-proxy.sh /opt/spike/audio-ready.sh \
      /opt/spike/run-bridge.sh /opt/spike/status.sh \
      /opt/spike/pcm-capture.sh /opt/spike/pcm-sidecar.sh /opt/spike/login-qr.sh \
      /opt/spike/healthcheck.sh /opt/spike/install-runtime.sh \
      /opt/spike/set-install-status.sh \
    && chmod 0644 /opt/spike/mpris-dbus-rules /opt/spike/runtime-packages.env \
      /opt/spike/remote-bridge.template.js

USER spike
ENV HOME=/home/spike

HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["/opt/spike/healthcheck.sh"]

ENTRYPOINT ["/opt/spike/start.sh"]

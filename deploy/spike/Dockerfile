# syntax=docker/dockerfile:1

# Locally built Spotify Desktop runtime for the optional self-hosted Remote
# Audio setup. It contains Xvfb, on-demand x11vnc/noVNC, a full desktop Spotify
# client, and a capture sidecar. It uses terms-sensitive third-party software
# and is not vendor-supported; do not publish built images. x11vnc/websockify
# are only started on demand by the agent's temporary desktop endpoint; no VNC
# port is published. Build it from the repository root:
#
#   docker build -f deploy/spike/Dockerfile -t spotify-spike:dev .
#
# The control container receives only three files from the shared volume:
#   bus            filtered org.mpris.MediaPlayer2.spotify
#   pcm            raw s16le 48k stereo from the fixed parec sidecar
#   lifecycle.sock on-demand Spotify start/stop agent
# It never receives the Pulse socket, profile, X11, VNC or CDP.

ARG VERSION=0.1.0-dev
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

# ---- spike runtime ---------------------------------------------------------
FROM ${BASE_IMAGE}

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

USER spike
WORKDIR /home/spike
ENTRYPOINT ["/opt/spike/start.sh"]

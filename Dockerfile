# syntax=docker/dockerfile:1

# Debian is used instead of Alpine on purpose: the production host is Debian 13
# ("trixie"), so the container shares the same glibc/libssl userspace family, and
# Debian ships the PulseAudio client support that the capture source uses.
# Alpine/musl would add a needless portability gap.
#
# Base images are pinned by digest for reproducible builds. Debian packages
# (FFmpeg, CA certificates) still follow the codename's security updates; pin
# apt to a snapshot repository if byte-for-byte reproducibility is required.
# Test and runtime stages use the same Debian release, so the FFmpeg version
# that runs the tests matches the one that streams in production. The control
# frontend is rebuilt from the committed lockfile in its own pinned stage.

ARG VERSION=prod

# ---- control frontend ------------------------------------------------------
# Reproducible React + TypeScript + Vite build. Node is pinned by digest and
# npm ci uses the committed lockfile; the generated index.html and static assets
# are copied into the Go build stage so the embedded frontend matches the repo.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS frontend

WORKDIR /src

COPY frontend/control/client/package.json frontend/control/client/package-lock.json ./frontend/control/client/
RUN cd frontend/control/client && npm ci --no-audit --no-fund

COPY frontend/control ./frontend/control
RUN cd frontend/control/client && npm run build

# ---- build -----------------------------------------------------------------
FROM golang:1.27-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS build

ENV CGO_ENABLED=0 \
    GOTOOLCHAIN=local \
    GOFLAGS=-buildvcs=false

WORKDIR /src

# Pinned Go modules (including Pion WebRTC v4) are downloaded separately so the
# module cache layer survives source changes.
COPY go.mod go.sum ./
RUN go mod download

COPY . .
COPY --from=frontend /src/frontend/control/index.html ./frontend/control/index.html
COPY --from=frontend /src/frontend/control/static ./frontend/control/static

ARG VERSION=prod
RUN go build -trimpath \
      -ldflags "-s -w -X main.version=${VERSION}" \
      -o /out/audiocontrol ./cmd/audiocontrol

# ---- test ------------------------------------------------------------------
# Used for `docker build --target test -t remote-audio-control:test .`; the full
# pipeline (including FFmpeg capture/encode) is exercised with
# `go test -race ./...`. Race detection needs cgo, so this stage differs from
# the release build, which stays CGO_ENABLED=0.
FROM golang:1.27-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS test

ENV CGO_ENABLED=1 \
    GOTOOLCHAIN=local \
    GOFLAGS=-buildvcs=false

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates dbus xdg-dbus-proxy \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY . .
RUN go mod download

CMD ["go", "test", "-race", "./...", "-count=1"]

# ---- control ---------------------------------------------------------------
# Runtime for the Now Playing control service. It uses a dedicated UID/GID
# (2000:2000) that is distinct from the Spotify runtime's 1000:1000. It joins
# its shared group (GID 1000) at runtime via compose `group_add`, which is what
# grants access to the 0660/0640 shared sockets and bridge token. It does not
# receive the Spotify profile, X11, VNC or CDP.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS control

ARG VERSION=prod

LABEL org.opencontainers.image.title="remote-audio-control" \
      org.opencontainers.image.description="Now Playing control service for the self-hosted audio streamer" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 2000 audiocontrol \
  && useradd --uid 2000 --gid 2000 \
      --home-dir /home/audiocontrol --create-home \
      --shell /usr/sbin/nologin audiocontrol \
  && install -d -o 2000 -g 2000 -m 0700 /var/lib/audiocontrol

COPY --from=build /out/audiocontrol /usr/local/bin/audiocontrol

USER 2000:2000

ENV CONTROL_ADDR=0.0.0.0:8090 \
    APP_ENV=production \
    HOME=/home/audiocontrol \
    CONTROL_STATE_FILE=/var/lib/audiocontrol/sessions.json

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/audiocontrol", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/audiocontrol"]

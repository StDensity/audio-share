# syntax=docker/dockerfile:1
#
# Locally built Spicetify integration layer for the optional self-hosted Remote
# Audio setup, layered on the clean spotify-spike base image. Build the base
# image first:
#
#   docker build -f deploy/spike/Dockerfile -t spotify-spike:dev .
#   docker build -f deploy/spicetify/Dockerfile -t spotify-spicetify:dev .
#
# This image patches the official Spotify client at build time, adds a
# loopback-only, allowlisted bridge and bakes the pinned official Marketplace
# custom app. It uses terms-sensitive third-party software and is not
# vendor-supported; do not publish built images. See README.md.

ARG BASE_IMAGE=spotify-spike:dev
ARG GO_IMAGE=golang:1.25-trixie@sha256:2c4c60ef415fbfa5e90300722293bef36c5e63fae17570ce18f580af933dbd73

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

FROM ${BASE_IMAGE}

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

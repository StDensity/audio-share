#!/bin/sh
# Capture the official Spotify login QR from the Xvfb display.
#
# Usage: login-qr.sh <output.png>
#
# The script prints the decoded official pairing URL (or nothing) on stdout.
# The agent writes the PNG to tmpfs and removes it immediately; this script must
# not persist the QR anywhere else.
set -eu

out=${1:?output path}
: "${DISPLAY:=:99}"
: "${XAUTHORITY:=/home/spike/.Xauthority}"
export DISPLAY XAUTHORITY

# The pinned Spotify login screen centers this QR in the 1280x800 Xvfb display.
# Coordinates are client-version specific; re-check them when Spotify changes.
scrot -a 750,258,182,180 -o "$out"

if command -v zbarimg >/dev/null 2>&1; then
    zbarimg --quiet --raw "$out" 2>/dev/null || true
fi

#!/bin/bash
# Liveness probe for the spike. It checks the long-lived session processes and
# the shared sockets the control needs. Spotify itself is on-demand, so a
# stopped player is healthy; a missing agent/proxy/audio session is not.
set -u

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000
SHARED=/run/audiocontrol

fail() {
    echo "unhealthy: $*" >&2
    exit 1
}

pgrep -x xdg-dbus-proxy >/dev/null 2>&1 || fail "xdg-dbus-proxy is not running"
pgrep -x Xvfb >/dev/null 2>&1 || fail "Xvfb is not running"
pgrep -x pipewire >/dev/null 2>&1 || fail "pipewire is not running"
pgrep -x pipewire-pulse >/dev/null 2>&1 || fail "pipewire-pulse is not running"
pgrep -x wireplumber >/dev/null 2>&1 || fail "wireplumber is not running"
timeout 3 pactl info >/dev/null 2>&1 || fail "PulseAudio compatibility server is not responding"
sinks=$(timeout 3 pactl list short sinks 2>/dev/null || true)
printf '%s\n' "$sinks" | awk '{print $2}' | grep -qx remote_audio ||
    fail "remote_audio null sink is missing"

[ -S "$SHARED/bus" ] || fail "missing filtered bus socket $SHARED/bus"
[ -S "$SHARED/pcm" ] || fail "missing PCM socket $SHARED/pcm"
[ -S "$SHARED/lifecycle.sock" ] || fail "missing lifecycle socket $SHARED/lifecycle.sock"

# The discovery bridge is optional: a missing Spotify build or a failed
# extension injection only disables discovery, not playback.
exit 0

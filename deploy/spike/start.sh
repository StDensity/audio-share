#!/bin/bash
# Container entrypoint for the Spotify runtime. Starts the private session bus
# and then hands the session to the supervisor (which owns the filtered MPRIS
# proxy as a required child). Spotify itself is NOT started here; the lifecycle
# agent starts it on request.
set -u

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000
SHARED=/run/audiocontrol
PID_FILE="${SPOTIFY_PID_FILE:-/run/user/1000/spotify-agent.pid}"

# Publish the first-install state immediately; the installer started by the
# supervisor advances it through spotify/spicetify/marketplace/configuring to
# ready or failed.
if [ -x /opt/spike/set-install-status.sh ]; then
    /opt/spike/set-install-status.sh preparing 2>/dev/null ||
        echo "[start] WARN: could not publish install status 'preparing'" >&2
fi

mkdir -p "$HOME/.config/spotify" "$HOME/.cache/spotify" "$HOME/.local/share/spotify" 2>/dev/null
mkdir -p "$XDG_RUNTIME_DIR" 2>/dev/null
chmod 0700 "$XDG_RUNTIME_DIR" 2>/dev/null

# A new container has a new PID namespace, so a pidfile and its adoption lock
# from a previous instance must never be used. Agent restarts *inside* this
# container leave both files alone, which is what makes adoption work.
rm -f "$PID_FILE" "$PID_FILE.lock" 2>/dev/null

# The named volume may have been created outside the image. Warn clearly rather
# than failing mysteriously if the spike user cannot create sockets in it.
mkdir -p "$SHARED" 2>/dev/null || true
if [ ! -w "$SHARED" ]; then
    echo "[start] WARN: $SHARED is not writable by uid $(id -u); create the volume with owner 1000:1000" >&2
fi
rm -f "$SHARED/bus" "$SHARED/pcm" "$SHARED/lifecycle.sock" "$SHARED/pulse" \
      "$SHARED/bridge.sock" "$SHARED/bridge.token" "$SHARED/bridge-ext.token" \
      "$SHARED"/bridge.token.tmp.* "$SHARED"/bridge-ext.token.tmp.* \
      "$SHARED"/.bridge.token.* 2>/dev/null

# The persistent cache volume keeps Chromium Singleton* links. After a
# container restart/recreate the old hostname+pid are dead, and Spotify refuses
# to start ("profile in use"). Fresh PID namespace => no live instance.
rm -f "$HOME/.cache/spotify/SingletonLock" \
      "$HOME/.cache/spotify/SingletonSocket" \
      "$HOME/.cache/spotify/SingletonCookie"

echo "[start] uid=$(id -u) home=$HOME xdg=$XDG_RUNTIME_DIR $(date -Is)"

BUS_INFO=$(dbus-daemon --session --fork --print-address=1 --print-pid=1)
DBUS_SESSION_BUS_ADDRESS=$(echo "$BUS_INFO" | sed -n 1p)
BUS_PID=$(echo "$BUS_INFO" | sed -n 2p)
export DBUS_SESSION_BUS_ADDRESS
echo "$DBUS_SESSION_BUS_ADDRESS" >/tmp/spike-dbus-address
echo "[start] session bus: $DBUS_SESSION_BUS_ADDRESS (pid $BUS_PID)"

# Interface/method filtered bus. The control container can reach only the
# MPRIS player name, and only the exact Properties and Player calls it uses, at
# the MPRIS object path. The proxy is started as a required supervisor child by
# /opt/spike/run-dbus-proxy.sh so a crash is restarted with backoff. The wrapper
# actively probes the private bus; a dead bus makes the required child exhaust
# its restarts and exits the container for a clean restart. The rule list
# is shared with the integration test in
# internal/provider/mpris/proxy_integration_test.go.

# exec so tini forwards container signals to the supervisor, which stops the
# agent (and therefore Spotify) before the display/audio children.
exec bash /opt/spike/session.sh

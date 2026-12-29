#!/bin/bash
# Read-only diagnostics for the Spotify runtime. Prints process presence,
# lifecycle status, MPRIS presence, socket paths and listener state. It never
# prints profile contents or credentials.
set -u

export HOME=/home/spike
export DISPLAY=:99
export XDG_RUNTIME_DIR=/run/user/1000
export XAUTHORITY="$HOME/.Xauthority"
SHARED=/run/audiocontrol
RUNTIME_DIR="${RUNTIME_DIR:-/var/lib/spotify-runtime}"

echo "== runtime install =="
if [ -r "$SHARED/install-status" ]; then
    tr -d '\r\n' < "$SHARED/install-status"
    echo
else
    echo "install-status not published yet"
fi
readlink "$RUNTIME_DIR/current" 2>/dev/null || echo "no active runtime release"
ls -1 "$RUNTIME_DIR/releases" 2>/dev/null || true

echo "== processes =="
pgrep -a -f '/usr/share/spotify/spotify$|spotify --type=' 2>/dev/null | cut -c1-120
pgrep -a -f 'Xvfb|x11vnc|websockify|pipewire|wireplumber|spotify-agent|socat|parec' 2>/dev/null | cut -c1-140

echo "== shared sockets =="
ls -l "$SHARED" 2>&1

echo "== lifecycle =="
if [ -n "${LIFECYCLE_TOKEN:-}" ] && [ -S "$SHARED/lifecycle.sock" ]; then
    curl -fsS --unix-socket "$SHARED/lifecycle.sock" \
        -H "Authorization: Bearer $LIFECYCLE_TOKEN" \
        http://localhost/status 2>&1
else
    echo "lifecycle token/socket not available to this shell"
fi

echo "== MPRIS (filtered) =="
DBUS_SESSION_BUS_ADDRESS=$(cat /tmp/spike-dbus-address 2>/dev/null || true)
if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    playerctl -p spotify status 2>&1 || true
fi

echo "== audio =="
pactl info 2>&1 | sed -n '1,8p'
pactl list short sinks 2>&1
echo "default-sink: $(pactl get-default-sink 2>&1)"
echo "sink-inputs: $(pactl list short sink-inputs 2>&1 | grep -c .)"

echo "== listeners =="
ss -ltn 2>&1
echo "cdp-9222: $(ss -ltn 2>/dev/null | grep -c ':9222')"

echo "== memory =="
echo "cgroup memory.current: $(cat /sys/fs/cgroup/memory.current 2>/dev/null)"
echo "cgroup memory.peak:    $(cat /sys/fs/cgroup/memory.peak 2>/dev/null)"
head -1 /sys/fs/cgroup/cpu.stat 2>/dev/null

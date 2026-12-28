#!/bin/bash
# One-time session bootstrap for the Spotify runtime, then exec the
# supervisor. Everything long-running (Xvfb, PipeWire, PCM, D-Bus proxy, agent,
# bridge) is owned by supervise.sh so it restarts with backoff and stops in a
# controlled order. The temporary noVNC desktop is created on demand by the agent
# and is not a supervisor child. Nothing here runs with `&` or waits on Xvfb.
set -u

export HOME=/home/spike
export DISPLAY=:99
export XDG_RUNTIME_DIR=/run/user/1000
export XAUTHORITY="$HOME/.Xauthority"
SHARED=/run/audiocontrol
export SHARED

# Container-local adoption state. A PID recorded here is only meaningful in this
# container's PID namespace; start.sh removes it when the namespace is replaced.
export SPOTIFY_PID_FILE="${SPOTIFY_PID_FILE:-/run/user/1000/spotify-agent.pid}"
export LIFECYCLE_SOCKET="${LIFECYCLE_SOCKET:-$SHARED/lifecycle.sock}"
export RUNTIME_DIR="${RUNTIME_DIR:-/var/lib/spotify-runtime}"
export SPOTIFY_BIN="${SPOTIFY_BIN:-$RUNTIME_DIR/current/spotify-root/usr/share/spotify/spotify}"
export SPOTIFY_IDLE_TIMEOUT="${SPOTIFY_IDLE_TIMEOUT:-30m}"
export LOGIN_QR_SCRIPT="${LOGIN_QR_SCRIPT:-/opt/spike/login-qr.sh}"
export BRIDGE_SOCKET="${BRIDGE_SOCKET:-$SHARED/bridge.sock}"
export BRIDGE_HTTP_ADDR="${BRIDGE_HTTP_ADDR:-127.0.0.1:8765}"

PLAN=/tmp/spike-session.plan

if [ -z "${LIFECYCLE_TOKEN:-}" ] && [ -r "${LIFECYCLE_TOKEN_FILE:-$SHARED/lifecycle.token}" ]; then
    IFS= read -r LIFECYCLE_TOKEN < "${LIFECYCLE_TOKEN_FILE:-$SHARED/lifecycle.token}" || true
    LIFECYCLE_TOKEN="${LIFECYCLE_TOKEN%$'\r'}"
fi
if [ -z "${LIFECYCLE_TOKEN:-}" ]; then
    echo "[session] FATAL: LIFECYCLE_TOKEN is required for the lifecycle agent (or provide LIFECYCLE_TOKEN_FILE)" >&2
    exit 1
fi
export LIFECYCLE_TOKEN

mkdir -p "$XDG_RUNTIME_DIR"
chmod 0700 "$XDG_RUNTIME_DIR"

# --- X11 cookie (the display itself is a supervised child) ------------------
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
rm -f "$XAUTHORITY"
touch "$XAUTHORITY"
chmod 600 "$XAUTHORITY"
xauth add :99 . "$(mcookie)" || exit 1

# --- per-run bridge tokens and extension injection --------------------------
# Tokens are generated here and written to files. They are never exported to the
# supervisor, the agent or Spotify; run-bridge.sh reads them for the bridge
# process only.
gen_token() {
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
}

write_token_file() {
    local dest=$1 mode=$2 value=$3 tmp
    tmp="$dest.tmp.$$"
    if ! (umask 077; printf '%s' "$value" > "$tmp"); then
        rm -f "$tmp"
        return 1
    fi
    chown spike:spike "$tmp" 2>/dev/null || true
    if ! chmod "$mode" "$tmp"; then
        rm -f "$tmp"
        return 1
    fi
    # Flush the bytes before the rename and the directory entry after it so the
    # control never reads a partial token after a crash.
    sync
    if ! mv "$tmp" "$dest"; then
        rm -f "$tmp"
        return 1
    fi
    sync
    return 0
}

# Fail closed if a token file is not exactly the documented owner/mode. This
# catches a volume seeded by another image, a chown/chmod regression or an
# unexpected runtime uid before the control or bridge ever reads the value.
assert_token_file() {
    local file=$1 want_mode=$2 owner mode
    if [ ! -f "$file" ]; then
        echo "[session] FATAL: token file $file is missing" >&2
        return 1
    fi
    owner=$(stat -c '%u:%g' "$file" 2>/dev/null) || {
        echo "[session] FATAL: cannot stat owner of $file" >&2
        return 1
    }
    mode=$(stat -c '%a' "$file" 2>/dev/null) || {
        echo "[session] FATAL: cannot stat mode of $file" >&2
        return 1
    }
    if [ "$owner" != "1000:1000" ] || [ "$mode" != "$want_mode" ]; then
        echo "[session] FATAL: $file is $owner mode $mode, want 1000:1000 mode $want_mode" >&2
        return 1
    fi
    return 0
}

inject_extension_token() {
    local src=$1 dest=$2 token=$3 line dir tmp
    dir=$(dirname "$dest")
    [ -d "$dir" ] || return 1
    tmp="$dir/.remote-bridge.js.tmp.$$"
    rm -f "$tmp"
    if ! (
        umask 077
        while IFS= read -r line || [ -n "$line" ]; do
            printf '%s\n' "${line//__BRIDGE_TOKEN__/$token}"
        done < "$src" > "$tmp"
    ); then
        rm -f "$tmp"
        return 1
    fi
    if ! chmod 0600 "$tmp"; then
        rm -f "$tmp"
        return 1
    fi
    if ! mv -f "$tmp" "$dest"; then
        rm -f "$tmp"
        return 1
    fi
}

BRIDGE_TOKEN="$(gen_token)"
BRIDGE_SOCKET_TOKEN="$(gen_token)"
if [ -z "$BRIDGE_TOKEN" ] || [ -z "$BRIDGE_SOCKET_TOKEN" ]; then
    echo "[session] FATAL: could not generate bridge tokens" >&2
    exit 1
fi

SPI_EXT="$RUNTIME_DIR/current/spotify-root/usr/share/spotify/Apps/xpui/extensions/remote-bridge.js"
if [ -f /opt/spike/remote-bridge.template.js ]; then
    if [ -L "$RUNTIME_DIR/current" ] && [ -d "$(dirname "$SPI_EXT")" ]; then
        if ! inject_extension_token /opt/spike/remote-bridge.template.js "$SPI_EXT" "$BRIDGE_TOKEN"; then
            echo "[session] WARN: could not install the bridge extension; discovery will be unavailable" >&2
        fi
    else
        # First install runs concurrently with the session. The installer injects
        # this run's token from bridge-ext.token before it activates the release.
        echo "[session] runtime is not installed yet; installer will inject the bridge token"
    fi
else
    echo "[session] WARN: remote-bridge template missing; bridge auth will fail" >&2
fi

if ! write_token_file "$SHARED/bridge-ext.token" 0600 "$BRIDGE_TOKEN"; then
    echo "[session] FATAL: could not write $SHARED/bridge-ext.token" >&2
    exit 1
fi
if ! write_token_file "$SHARED/bridge.token" 0640 "$BRIDGE_SOCKET_TOKEN"; then
    echo "[session] FATAL: could not write $SHARED/bridge.token" >&2
    exit 1
fi
if ! assert_token_file "$SHARED/bridge-ext.token" 600 ||
   ! assert_token_file "$SHARED/bridge.token" 640; then
    echo "[session] FATAL: bridge token ownership/mode check failed" >&2
    exit 1
fi

# Never let operator-supplied or generated bridge tokens reach the supervisor,
# the lifecycle agent or Spotify.
unset BRIDGE_TOKEN BRIDGE_SOCKET_TOKEN

# --- supervised session plan ------------------------------------------------
# The plan is the canonical child list. Long-running output inherits stdout and
# stderr so Docker's json-file rotation applies; no /tmp/spike-*.log files.
(umask 077; : > "$PLAN") || exit 1
chmod 0600 "$PLAN" || exit 1

plan_line() {
    printf '%s|%s|%s|%s\n' "$1" "$2" "$3" "$4" >> "$PLAN"
}

plan_line xvfb required \
    "exec Xvfb $DISPLAY -screen 0 1280x800x24 -nolisten tcp -auth $XAUTHORITY" \
    "xdpyinfo -display $DISPLAY >/dev/null 2>&1"
plan_line pipewire required "exec pipewire" "[ -S $XDG_RUNTIME_DIR/pipewire-0 ]"
plan_line wireplumber required "exec wireplumber" ""
plan_line pipewire-pulse required "exec pipewire-pulse" "/opt/spike/audio-ready.sh"

# x11vnc/websockify are deliberately not started here. The agent creates a
# short-lived, password-protected session on request and exposes it only through
# its authenticated Unix socket proxy.

plan_line pcm required "exec /opt/spike/pcm-sidecar.sh" "[ -S $SHARED/pcm ]"
# Required: if the proxy dies it is restarted with backoff. The wrapper probes
# the private bus; a permanently dead bus fails this child enough times to exit
# the container.
plan_line dbus-proxy required "exec /opt/spike/run-dbus-proxy.sh" "[ -S $SHARED/bus ]"
plan_line spotify-agent required "exec /usr/local/bin/spotify-agent" "[ -S $SHARED/lifecycle.sock ]"
plan_line spotify-bridge optional "exec /opt/spike/run-bridge.sh" "[ -S $SHARED/bridge.sock ]"
# One-shot local installer: starts with the session (never blocks it), reuses
# the dedicated runtime volume on restart, and updates install-status.
plan_line runtime-install oneshot "exec /opt/spike/install-runtime.sh" ""

echo "[session] bootstrap complete: plan=$PLAN pidfile=$SPOTIFY_PID_FILE"
exec /opt/spike/supervise.sh --plan "$PLAN" --shutdown-timeout 30 --ready-timeout 45

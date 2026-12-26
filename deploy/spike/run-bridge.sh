#!/bin/bash
# Start spotify-bridge with its two per-run tokens read from files. The tokens are
# deliberately not exported by session.sh or passed in any supervisor argument:
# this script is the only place that materialises them, and only for the bridge
# process. The extension token is private to the spike (0600); the control-read
# socket token is group-readable by the control container (0640).
set -u

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000

ext_token_file="${BRIDGE_EXT_TOKEN_FILE:-/run/audiocontrol/bridge-ext.token}"
socket_token_file="${BRIDGE_TOKEN_FILE:-/run/audiocontrol/bridge.token}"

assert_token_file() {
    local file=$1 want_mode=$2 owner mode
    if [ ! -r "$file" ]; then
        echo "[bridge] FATAL: token file $file is missing or unreadable" >&2
        return 1
    fi
    owner=$(stat -c '%u:%g' "$file" 2>/dev/null) || {
        echo "[bridge] FATAL: cannot stat owner of $file" >&2
        return 1
    }
    mode=$(stat -c '%a' "$file" 2>/dev/null) || {
        echo "[bridge] FATAL: cannot stat mode of $file" >&2
        return 1
    }
    if [ "$owner" != "1000:1000" ] || [ "$mode" != "$want_mode" ]; then
        echo "[bridge] FATAL: $file is $owner mode $mode, want 1000:1000 mode $want_mode" >&2
        return 1
    fi
    return 0
}

assert_token_file "$ext_token_file" 600 || exit 1
assert_token_file "$socket_token_file" 640 || exit 1

BRIDGE_TOKEN=""
BRIDGE_SOCKET_TOKEN=""
# The token files are written without a trailing newline, so read may return
# non-zero at EOF even when it stored the value. Only an empty value is fatal.
IFS= read -r BRIDGE_TOKEN < "$ext_token_file" || true
if [ -z "$BRIDGE_TOKEN" ]; then
    echo "[bridge] FATAL: $ext_token_file is empty" >&2
    exit 1
fi
IFS= read -r BRIDGE_SOCKET_TOKEN < "$socket_token_file" || true
if [ -z "$BRIDGE_SOCKET_TOKEN" ]; then
    echo "[bridge] FATAL: $socket_token_file is empty" >&2
    exit 1
fi

# The bridge only needs its own two tokens. Do not carry lifecycle/control/stream
# credentials into it.
unset LIFECYCLE_TOKEN LIFECYCLE_SOCKET CONTROL_TOKEN AUTH_TOKEN

export BRIDGE_TOKEN BRIDGE_SOCKET_TOKEN
export BRIDGE_SOCKET="${BRIDGE_SOCKET:-/run/audiocontrol/bridge.sock}"
export BRIDGE_HTTP_ADDR="${BRIDGE_HTTP_ADDR:-127.0.0.1:8765}"

exec /usr/local/bin/spotify-bridge

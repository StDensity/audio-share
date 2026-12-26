#!/bin/bash
# Supervised interface/method-filtered MPRIS D-Bus proxy.
#
# The private session bus is started by start.sh. This script is a required
# supervisor child: it removes a stale proxy socket, starts xdg-dbus-proxy with
# the allowlist in /opt/spike/mpris-dbus-rules, waits for the socket, makes it
# group-readable for the UID-2000 control (supplementary GID 1000) and then
# waits on the proxy.
#
# If the proxy exits (for example because the private bus died), the script
# removes the stale socket and exits; the supervisor restarts it with backoff.
# A permanently dead bus therefore exhausts the restarts and the required-child
# failure exits the container, which is a clean restart of the whole session.
set -u

SHARED="${SHARED:-/run/audiocontrol}"
RULES_FILE="${DBUS_PROXY_RULES:-/opt/spike/mpris-dbus-rules}"
PROXY_PID=""

cleanup() {
    local rc=$?
    trap '' INT TERM
    if [ -n "$PROXY_PID" ]; then
        kill -s TERM "$PROXY_PID" 2>/dev/null || true
        wait "$PROXY_PID" 2>/dev/null || true
    fi
    rm -f "$SHARED/bus" 2>/dev/null || true
    exit "$rc"
}
trap cleanup INT TERM EXIT

if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    echo "[dbus-proxy] FATAL: DBUS_SESSION_BUS_ADDRESS is not set" >&2
    exit 1
fi

rm -f "$SHARED/bus" 2>/dev/null || true

DBUS_RULES=()
while IFS= read -r rule; do
    case "$rule" in
        ''|'#'*) continue ;;
    esac
    DBUS_RULES+=("--call=$rule")
done < "$RULES_FILE" 2>/dev/null || true
if [ "${#DBUS_RULES[@]}" -eq 0 ]; then
    echo "[dbus-proxy] FATAL: $RULES_FILE is missing or empty" >&2
    exit 1
fi

xdg-dbus-proxy "$DBUS_SESSION_BUS_ADDRESS" "$SHARED/bus" \
    --filter "${DBUS_RULES[@]}" &
PROXY_PID=$!

# The proxy socket must exist before the control container can use it, and it
# must not be world-readable on a shared volume. Keep polling only while the
# proxy is still alive.
for _ in $(seq 1 50); do
    [ -S "$SHARED/bus" ] && break
    kill -0 "$PROXY_PID" 2>/dev/null || break
    sleep 0.1
done
if [ ! -S "$SHARED/bus" ]; then
    echo "[dbus-proxy] FATAL: xdg-dbus-proxy did not create $SHARED/bus" >&2
    exit 1
fi
chmod 0660 "$SHARED/bus" 2>/dev/null || true
echo "[dbus-proxy] ready: $SHARED/bus (proxy pid $PROXY_PID)"

# xdg-dbus-proxy 0.1.6 can stay alive after its upstream private bus dies, so
# the supervisor would never see a failure. Probe the bus itself every 5s; on
# failure, stop the proxy and exit. The supervisor restarts this required child
# with backoff; a permanently dead bus exhausts the budget and exits the
# container for a clean restart (which recreates dbus-daemon and Spotify).
if ! command -v dbus-send >/dev/null 2>&1; then
    echo "[dbus-proxy] FATAL: dbus-send is required for the private-bus probe" >&2
    exit 1
fi
while kill -0 "$PROXY_PID" 2>/dev/null; do
    if ! timeout 3 dbus-send --session --print-reply \
            --dest=org.freedesktop.DBus / org.freedesktop.DBus.GetId \
            >/dev/null 2>&1; then
        echo "[dbus-proxy] private session bus probe failed; restarting the proxy path" >&2
        kill -s TERM "$PROXY_PID" 2>/dev/null || true
        wait "$PROXY_PID" 2>/dev/null || true
        PROXY_PID=""
        rm -f "$SHARED/bus" 2>/dev/null || true
        exit 1
    fi
    sleep 5
done

wait "$PROXY_PID"
rc=$?
PROXY_PID=""
if [ "$rc" -ne 0 ]; then
    echo "[dbus-proxy] xdg-dbus-proxy exited rc=$rc; supervisor will restart it" >&2
fi
exit "$rc"

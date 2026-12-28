#!/usr/bin/env bash
# Minimal supervisor for the Spotify runtime session.
#
# It starts the long-running session children, restarts a child that exits with
# bounded exponential backoff, gives up (and exits non-zero for a required
# child) after too many consecutive failures, and forwards INT/TERM to every
# child process group. It deliberately does not replace session.sh: session.sh
# still owns one-time setup (xauth, tokens, extension injection) and generates
# the canonical plan passed with --plan.
#
# Usage:
#   supervise.sh [--plan FILE] [options]
#
# Plan format (one child per line, '#' comments allowed):
#   name|required|command|ready-command
#
#   required      "required", "optional" or "oneshot"
#                 oneshot children run once at start, are never restarted, and
#                 a non-zero exit does not shut down the container
#   command       shell snippet run with `bash -c`; start it with `exec` so the
#                 recorded PID is the service, not a wrapper shell
#   ready-command optional shell snippet polled once at initial start
#
# A plan line must not contain '|'. Without --plan (or SUPERVISE_PLAN) a built-in
# fallback plan is used; session.sh's generated plan is canonical.
#
# On INT/TERM/FATAL the supervisor stops spotify-agent first so Spotify is shut
# down before the bridge, PCM, PipeWire or Xvfb. The shutdown budget defaults to
# 30s and must be long enough for the agent's bounded Spotify stop.
#
# Environment expected from the caller: DISPLAY, XAUTHORITY, XDG_RUNTIME_DIR,
# SHARED, DBUS_SESSION_BUS_ADDRESS, LIFECYCLE_TOKEN and (for the optional
# bridge) BRIDGE_SOCKET. Bridge tokens are never read from this environment;
# run-bridge.sh reads them from the token files.
set -u

POLL=1
BACKOFF_BASE=1
BACKOFF_MAX=30
MAX_RESTARTS=5
STABLE_SECONDS=60
SHUTDOWN_TIMEOUT=30
READY_TIMEOUT=15
PLAN="${SUPERVISE_PLAN:-}"

usage() {
    sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --plan) PLAN=${2:?--plan requires a file}; shift 2 ;;
        --poll) POLL=${2:?--poll requires seconds}; shift 2 ;;
        --backoff-base) BACKOFF_BASE=${2:?}; shift 2 ;;
        --backoff-max) BACKOFF_MAX=${2:?}; shift 2 ;;
        --max-restarts) MAX_RESTARTS=${2:?}; shift 2 ;;
        --stable) STABLE_SECONDS=${2:?}; shift 2 ;;
        --shutdown-timeout) SHUTDOWN_TIMEOUT=${2:?}; shift 2 ;;
        --ready-timeout) READY_TIMEOUT=${2:?}; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "supervise.sh: unknown argument: $1" >&2; usage >&2; exit 2 ;;
    esac
done

log() {
    printf '%s [supervise] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

trim() {
    local s=${1:-}
    s=${s#"${s%%[![:space:]]*}"}
    s=${s%"${s##*[![:space:]]}"}
    printf '%s' "$s"
}

builtin_plan() {
    cat <<'PLAN'
# name|required|command|ready-command
xvfb|required|exec Xvfb ${DISPLAY:-:99} -screen 0 1280x800x24 -nolisten tcp -auth "${XAUTHORITY:-/home/spike/.Xauthority}"|xdpyinfo -display ${DISPLAY:-:99} >/dev/null 2>&1
pipewire|required|exec pipewire|[ -S "${XDG_RUNTIME_DIR:-/run/user/1000}/pipewire-0" ]
wireplumber|required|exec wireplumber|
pipewire-pulse|required|exec pipewire-pulse|/opt/spike/audio-ready.sh
PLAN
    cat <<'PLAN'
pcm|required|exec /opt/spike/pcm-sidecar.sh|[ -S "${SHARED:-/run/audiocontrol}/pcm" ]
dbus-proxy|required|exec /opt/spike/run-dbus-proxy.sh|[ -S "${SHARED:-/run/audiocontrol}/bus" ]
spotify-agent|required|exec /usr/local/bin/spotify-agent|[ -S "${SHARED:-/run/audiocontrol}/lifecycle.sock" ]
spotify-bridge|optional|exec /opt/spike/run-bridge.sh|[ -S "${SHARED:-/run/audiocontrol}/bridge.sock" ]
PLAN
}

NAMES=()
REQUIRED=()
COMMANDS=()
READY=()
PIDS=()
FAILS=()
NEXT_AT=()
STARTED_AT=()
DISABLED=()
OWN_GROUP=()
CLEANED=0

load_plan() {
    local line name required command ready extra lineno=0 seps
    while IFS= read -r line || [ -n "${line:-}" ]; do
        lineno=$((lineno + 1))
        [ -z "$line" ] && continue
        case "$line" in \#*) continue ;; esac
        # The plan is pipe-delimited. A command or ready snippet must not contain
        # a pipe; reject it before splitting so it cannot be silently truncated.
        seps=$(printf '%s' "$line" | tr -cd '|' | wc -c | tr -d '[:space:]')
        if [ "${seps:-0}" -gt 3 ]; then
            log "FATAL: plan line $lineno has more than four fields; commands must not contain '|'"
            exit 2
        fi
        IFS='|' read -r name required command ready extra <<< "$line"
        name=$(trim "$name")
        required=$(trim "$required")
        command=$(trim "$command")
        ready=$(trim "$ready")
        if [ -n "${extra:-}" ]; then
            log "FATAL: plan line $lineno has more than four fields; commands must not contain '|'"
            exit 2
        fi
        if [ -z "$command" ]; then
            log "FATAL: plan line $lineno has no command"
            exit 2
        fi
        case "$required" in
            required|optional|oneshot) ;;
            *)
                log "FATAL: plan line $lineno: required must be 'required', 'optional' or 'oneshot'"
                exit 2
                ;;
        esac
        local existing
        for existing in "${NAMES[@]:-}"; do
            if [ "$existing" = "$name" ]; then
                log "FATAL: duplicate child name '$name' at plan line $lineno"
                exit 2
            fi
        done
        local idx=${#NAMES[@]}
        NAMES[$idx]=$name
        REQUIRED[$idx]=$required
        COMMANDS[$idx]=$command
        READY[$idx]=$ready
        PIDS[$idx]=0
        FAILS[$idx]=0
        NEXT_AT[$idx]=0
        STARTED_AT[$idx]=0
        DISABLED[$idx]=0
        OWN_GROUP[$idx]=0
    done
}

# child_alive treats a zombie as exited. The supervisor may reap one of its own
# children with wait, but a process reparented away from a dead supervisor is
# not ours to reap, so a state check is more reliable than kill -0.
child_alive() {
    local pid=$1
    [ -n "$pid" ] && [ "$pid" -gt 1 ] || return 1
    if [ -d /proc/1 ]; then
        local stat state
        stat=$(cat "/proc/$pid/stat" 2>/dev/null) || return 1
        state=${stat##*) }
        state=${state%% *}
        case "$state" in
            Z|X|x) return 1 ;;
        esac
        return 0
    fi
    kill -0 "$pid" 2>/dev/null
}

signal_child() {
    local idx=$1 sig=$2 pid=${PIDS[$1]}
    [ "$pid" -gt 1 ] || return 0
    if [ "${OWN_GROUP[$idx]}" -eq 1 ]; then
        kill -s "$sig" -- "-$pid" 2>/dev/null && return 0
    fi
    kill -s "$sig" "$pid" 2>/dev/null || true
}

start_child() {
    local idx=$1 name=${NAMES[$1]} pid
    if command -v setsid >/dev/null 2>&1; then
        setsid bash -c "${COMMANDS[$idx]}" &
        pid=$!
        OWN_GROUP[$idx]=1
    else
        bash -c "${COMMANDS[$idx]}" &
        pid=$!
        OWN_GROUP[$idx]=0
    fi
    PIDS[$idx]=$pid
    STARTED_AT[$idx]=$SECONDS
    NEXT_AT[$idx]=0
    log "started $name (${REQUIRED[$idx]}) pid=$pid"
}

wait_ready() {
    local idx=$1 name=${NAMES[$1]} deadline=$((SECONDS + READY_TIMEOUT))
    [ -n "${READY[$idx]}" ] || return 0
    while [ "$SECONDS" -lt "$deadline" ]; do
        child_alive "${PIDS[$idx]}" || return 1
        if bash -c "${READY[$idx]}" >/dev/null 2>&1; then
            log "$name ready"
            return 0
        fi
        sleep 0.2
    done
    log "WARN: $name did not become ready within ${READY_TIMEOUT}s; continuing to monitor"
    return 1
}

schedule_restart() {
    local idx=$1 rc=$2 name=${NAMES[$1]}
    local runtime=$((SECONDS - STARTED_AT[$idx]))
    if [ "$runtime" -ge "$STABLE_SECONDS" ]; then
        FAILS[$idx]=0
    fi
    FAILS[$idx]=$((FAILS[$idx] + 1))
    if [ "${FAILS[$idx]}" -gt "$MAX_RESTARTS" ]; then
        if [ "${REQUIRED[$idx]}" = "required" ]; then
            log "FATAL: required child $name failed ${FAILS[$idx]} times (last rc=$rc); shutting down"
            exit 1
        fi
        DISABLED[$idx]=1
        log "giving up on optional child $name after ${FAILS[$idx]} consecutive failures (last rc=$rc)"
        return
    fi
    local delay=$((BACKOFF_BASE << (FAILS[$idx] - 1)))
    if [ "$delay" -gt "$BACKOFF_MAX" ]; then
        delay=$BACKOFF_MAX
    fi
    NEXT_AT[$idx]=$((SECONDS + delay))
    log "child $name exited rc=$rc after ${runtime}s; restart ${FAILS[$idx]}/$MAX_RESTARTS in ${delay}s"
}

cleanup() {    local rc=$?
    trap '' INT TERM
    if [ "$CLEANED" -eq 0 ]; then
        CLEANED=1
        local deadline=$((SECONDS + SHUTDOWN_TIMEOUT))
        log "stopping children (agent first, then reverse start order)"
        # Stop the lifecycle agent first: it is what stops Spotify. Only after it
        # exits (or the shutdown budget is spent) stop the bridge, PCM sidecar,
        # PipeWire and Xvfb, so Spotify is never left without its display/audio
        # while it is still shutting down.
        local agent_idx=-1 idx
        for idx in "${!NAMES[@]}"; do
            if [ "${NAMES[$idx]}" = "spotify-agent" ] && child_alive "${PIDS[$idx]}"; then
                agent_idx=$idx
            fi
        done
        if [ "$agent_idx" -ge 0 ]; then
            log "stopping spotify-agent first (graceful Spotify stop)"
            signal_child "$agent_idx" TERM
            while [ "$SECONDS" -lt "$deadline" ] && child_alive "${PIDS[$agent_idx]}"; do
                sleep 0.2
            done
        fi

        # Remaining children in reverse start order: bridge, PCM, PipeWire,
        # wireplumber, Xvfb.
        for ((idx=${#NAMES[@]}-1; idx>=0; idx--)); do
            [ "$idx" -eq "$agent_idx" ] && continue
            signal_child "$idx" TERM
        done
        while [ "$SECONDS" -lt "$deadline" ]; do
            local alive=0
            for idx in "${!NAMES[@]}"; do
                if child_alive "${PIDS[$idx]}"; then
                    alive=1
                fi
            done
            [ "$alive" -eq 0 ] && break
            sleep 0.2
        done
        for ((idx=${#NAMES[@]}-1; idx>=0; idx--)); do
            if child_alive "${PIDS[$idx]}"; then
                log "killing ${NAMES[$idx]} pid=${PIDS[$idx]} after ${SHUTDOWN_TIMEOUT}s"
                signal_child "$idx" KILL
            fi
        done
        for idx in "${!NAMES[@]}"; do
            if [ "${PIDS[$idx]}" -gt 1 ]; then
                wait "${PIDS[$idx]}" 2>/dev/null || true
            fi
        done
        log "stopped"
    fi
    exit "$rc"
}
trap cleanup EXIT
trap 'log "received INT/TERM"; exit 0' INT TERM

if [ -n "$PLAN" ]; then
    [ -r "$PLAN" ] || { log "FATAL: plan file $PLAN is not readable"; exit 2; }
    load_plan < "$PLAN"
else
    load_plan < <(builtin_plan)
fi

if [ "${#NAMES[@]}" -eq 0 ]; then
    log "FATAL: plan contains no children"
    exit 2
fi

log "starting ${#NAMES[@]} children (poll=${POLL}s backoff=${BACKOFF_BASE}..${BACKOFF_MAX}s max_restarts=$MAX_RESTARTS)"
idx=0
while [ "$idx" -lt "${#NAMES[@]}" ]; do
    start_child "$idx"
    wait_ready "$idx" || true
    idx=$((idx + 1))
done

while :; do
    idx=0
    while [ "$idx" -lt "${#NAMES[@]}" ]; do
        if [ "${DISABLED[$idx]}" -eq 0 ]; then
            pid=${PIDS[$idx]}
            if [ "$pid" -gt 1 ] && child_alive "$pid"; then
                :
            else
                if [ "$pid" -gt 1 ]; then
                    wait "$pid" 2>/dev/null
                    rc=$?
                    PIDS[$idx]=0
                    if [ "${REQUIRED[$idx]}" = "oneshot" ]; then
                        DISABLED[$idx]=1
                        if [ "$rc" -eq 0 ]; then
                            log "one-shot child ${NAMES[$idx]} completed"
                        else
                            log "one-shot child ${NAMES[$idx]} failed rc=$rc (container stays up)"
                        fi
                    else
                        schedule_restart "$idx" "$rc"
                    fi
                fi
                if [ "${DISABLED[$idx]}" -eq 0 ] && [ "$SECONDS" -ge "${NEXT_AT[$idx]}" ]; then
                    start_child "$idx"
                    # Re-run the readiness gate after a restart (for example
                    # audio-ready.sh after pipewire-pulse restarts and loses the
                    # null sink). Initial startup uses the same gate above.
                    wait_ready "$idx" || true
                fi
            fi
        fi
        idx=$((idx + 1))
    done
    sleep "$POLL"
done

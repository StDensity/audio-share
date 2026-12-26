#!/bin/bash
# Audio readiness for the supervised spike session. The supervisor polls this as
# the pipewire-pulse ready-command: exit 0 only when the remote_audio null sink
# exists and is the default. Loading the sink is idempotent across retries.
set -u

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000

timeout="${AUDIO_READY_TIMEOUT:-10}"
deadline=$((SECONDS + timeout))

until timeout 3 pactl info >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
        echo "[audio-ready] pactl did not become ready within ${timeout}s" >&2
        exit 1
    fi
    sleep 0.2
done

sinks=$(timeout 3 pactl list short sinks 2>/dev/null || true)
if ! printf '%s\n' "$sinks" | awk '{print $2}' | grep -qx remote_audio; then
    if ! timeout 5 pactl load-module module-null-sink sink_name=remote_audio \
            sink_properties=device.description=remote_audio >/dev/null 2>&1; then
        echo "[audio-ready] could not load the remote_audio null sink" >&2
        exit 1
    fi
    echo "[audio-ready] loaded remote_audio null sink"
fi

if ! timeout 3 pactl set-default-sink remote_audio >/dev/null 2>&1; then
    echo "[audio-ready] could not make remote_audio the default sink" >&2
    exit 1
fi

echo "[audio-ready] remote_audio is the default sink"
exit 0

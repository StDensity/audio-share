#!/bin/bash
# Capture-only sidecar entrypoint. Socat runs this once per control listener.
# It is deliberately fixed to the remote_audio monitor and raw s16le/48k/stereo;
# the control container never receives a Pulse socket.
set -u

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000
unset LIFECYCLE_TOKEN LIFECYCLE_SOCKET CONTROL_TOKEN AUTH_TOKEN
unset BRIDGE_TOKEN BRIDGE_SOCKET_TOKEN BRIDGE_SOCKET BRIDGE_TOKEN_FILE

exec parec \
    --device=remote_audio.monitor \
    --format=s16le \
    --rate=48000 \
    --channels=2 \
    --latency-msec=50 \
    --raw

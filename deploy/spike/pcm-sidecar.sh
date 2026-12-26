#!/bin/bash
# Capture-only PCM listener. One fixed capture process per control listener.
# Kept in a script so no shell/Windows quoting can alter the EXEC address.
#
# The connection cap is a LOCAL DENIAL-OF-SERVICE BACKSTOP, not authentication.
# It is sized from MAX_CLIENTS (the control's listener limit) plus a small
# reconnect headroom, so a client reconnect cannot starve the next listener.
# Any process in the shared group can still open these connections; the real
# boundary is the 0660 socket plus the group/uid split.
set -u

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000
unset LIFECYCLE_TOKEN LIFECYCLE_SOCKET CONTROL_TOKEN AUTH_TOKEN
unset BRIDGE_TOKEN BRIDGE_SOCKET_TOKEN BRIDGE_SOCKET BRIDGE_TOKEN_FILE

max_clients="${MAX_CLIENTS:-4}"
case "$max_clients" in
    ''|*[!0-9]*) max_clients=4 ;;
esac
if [ "$max_clients" -lt 1 ]; then
    max_clients=1
fi
max_children=$((max_clients + 2))
echo "[pcm] max-clients=$max_clients max-children=$max_children (local DoS backstop, not authentication)"

rm -f /run/audiocontrol/pcm
exec socat -U UNIX-LISTEN:/run/audiocontrol/pcm,fork,reuseaddr,max-children="$max_children",mode=0660 \
    EXEC:/opt/spike/pcm-capture.sh,nofork

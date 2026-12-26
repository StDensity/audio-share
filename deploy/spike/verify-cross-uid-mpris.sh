#!/bin/bash
# Manual cross-UID verification: does the filtered MPRIS proxy report the PLAYER's uid
# to a control-side client that runs as a different uid?
#
# This is the live companion to
# internal/provider/mpris/proxy_integration_test.go
# (TestFilteredProxyCrossUIDClientProof). It needs a RUNNING Spotify spike
# because it uses the real /run/audiocontrol/bus socket and the real Spotify
# player. It is never run by CI and never starts, stops or changes the stack.
#
# It mounts the shared volume read-only, uses the pinned test image and runs the
# Go client as the control uid (default 2000) with supplementary gid 1000. The
# test asserts:
#   - Player.Snapshot succeeds with MPRIS_EXPECTED_UID=<player uid>, and
#   - Player.Snapshot fails closed when the expected uid is the client's own uid.
#
# Usage (on the deployment host, from the repository root, stack already up):
#   docker build --target test -t remote-audio-control:test .
#   deploy/spike/verify-cross-uid-mpris.sh
#
# Environment overrides:
#   MPRIS_PLAYER_UID     uid inside the spike (default 1000)
#   CONTROL_CLIENT_UID   uid of the control container (default 2000)
#   SHARED_VOLUME        shared volume name (default spotify-spike-shared)
#   TEST_IMAGE           test image tag (default remote-audio-control:test)
#
# Expected result with the current design: both assertions pass, and the log
# shows "uid 2000 accepted player uid 1000" plus "uid 2000 correctly rejected".
# If xdg-dbus-proxy cannot authenticate the cross-uid client, the test fails
# before the uid assertions; that is a real blocker, not a test flake.
set -euo pipefail

player_uid="${MPRIS_PLAYER_UID:-1000}"
client_uid="${CONTROL_CLIENT_UID:-2000}"
shared_volume="${SHARED_VOLUME:-spotify-spike-shared}"
test_image="${TEST_IMAGE:-remote-audio-control:test}"

if ! command -v docker >/dev/null 2>&1; then
    echo "FAIL: docker is required" >&2
    exit 2
fi
if ! docker image inspect "$test_image" >/dev/null 2>&1; then
    echo "FAIL: test image $test_image is missing; build it with:" >&2
    echo "  docker build --target test -t $test_image ." >&2
    exit 2
fi
if ! docker volume inspect "$shared_volume" >/dev/null 2>&1; then
    echo "FAIL: shared volume $shared_volume is missing" >&2
    exit 2
fi
if [ "$client_uid" = "$player_uid" ]; then
    echo "FAIL: client uid and player uid are both $client_uid; cannot distinguish them" >&2
    exit 2
fi

echo "verifying MPRIS ownership: client uid=$client_uid player uid=$player_uid"
echo "shared volume: $shared_volume (read-only)"
echo "NOTE: the spike must be running and Spotify must own org.mpris.MediaPlayer2.spotify."

docker run --rm \
    --network none \
    --read-only \
    --tmpfs /tmp:size=256m,exec \
    -u "${client_uid}:${client_uid}" \
    --group-add 1000 \
    -v "${shared_volume}:/run/audiocontrol:ro" \
    -e HOME=/tmp \
    -e GOCACHE=/tmp/gocache \
    -e GOFLAGS=-buildvcs=false \
    -e GOTOOLCHAIN=local \
    -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/audiocontrol/bus \
    -e MPRIS_LIVE_PROXY_TEST=1 \
    -e MPRIS_LIVE_PLAYER_UID="$player_uid" \
    -w /src \
    "$test_image" \
    go test ./internal/provider/mpris -run '^TestLiveProxyPlayerUID$' -v -count=1

echo "PASS: GetConnectionCredentials reported the player uid, not the client uid."

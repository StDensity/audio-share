#!/bin/bash
# Atomically publish one first-install progress state to the shared volume.
# The only accepted values are the documented plain-text enum; the file is
# group-readable (0640) so the UID-2000/GID-1000 control service can read it
# through its read-only shared-volume mount.
set -eu

status=${1:-}
case "$status" in
    preparing|spotify|spicetify|marketplace|configuring|ready|failed) ;;
    *)
        echo "set-install-status.sh: invalid status '$status'" >&2
        exit 2
        ;;
esac

SHARED="${SHARED:-/run/audiocontrol}"
tmp="$SHARED/.install-status.tmp.$$"
trap 'rm -f "$tmp"' EXIT

(umask 027; printf '%s\n' "$status" > "$tmp")
chmod 0640 "$tmp"
mv -f "$tmp" "$SHARED/install-status"
trap - EXIT
sync

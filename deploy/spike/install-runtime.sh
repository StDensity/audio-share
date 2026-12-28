#!/bin/bash
# Local-first runtime installer for the Spotify/Spicetify/Marketplace stack.
#
# The image contains no Spotify, Spicetify or Marketplace downloads or
# binaries. At container start this script downloads the pinned, SHA-256
# verified upstream packages into a dedicated named volume, extracts and
# configures a self-contained release directory, then atomically switches the
# `current` symlink. Existing releases are reused on restart/rollback and the
# previously active release is left untouched until a new one is complete.
set -Eeuo pipefail

export HOME=/home/spike
export XDG_RUNTIME_DIR=/run/user/1000

SHARED="${SHARED:-/run/audiocontrol}"
RUNTIME_DIR="${RUNTIME_DIR:-/var/lib/spotify-runtime}"
PACKAGES_FILE=/opt/spike/runtime-packages.env
STATUS_HELPER=/opt/spike/set-install-status.sh
TEMPLATE=/opt/spike/remote-bridge.template.js
PREF_PATH="$HOME/.config/spotify/prefs"
RUNTIME_FORMAT=1

WORK=""
CURRENT_TMP=""
STALE_TARGET=""
COMPLETED=0

log() {
    printf '%s [install] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

set_status() {
    "$STATUS_HELPER" "$1" || log "WARN: could not publish install status $1"
}

die() {
    log "FATAL: $*"
    exit 1
}

cleanup() {
    local rc=$?
    trap - EXIT
    set +e
    if [ -n "$CURRENT_TMP" ]; then
        rm -f "$CURRENT_TMP"
    fi
    if [ -n "$WORK" ] && [ -d "$WORK" ]; then
        rm -rf "$WORK"
    fi
    if [ "$rc" -ne 0 ] && [ "$COMPLETED" -eq 0 ] && [ "$rc" -ne 130 ] && [ "$rc" -ne 143 ]; then
        set_status failed
    fi
    exit "$rc"
}
trap cleanup EXIT
trap 'log "interrupted"; exit 143' INT TERM

require_var() {
    local name=$1
    if [ -z "${!name:-}" ]; then
        die "package metadata is missing $name"
    fi
}

validate_sha256() {
    local value=$1 label=$2
    if [ "${#value}" -ne 64 ]; then
        die "$label SHA-256 must be 64 lowercase hex characters"
    fi
    case "$value" in
        *[!0-9a-f]*) die "$label SHA-256 must be lowercase hex" ;;
    esac
}

validate_https_url() {
    local value=$1 label=$2
    case "$value" in
        https://*) ;;
        *) die "$label URL must use https://" ;;
    esac
}

download() {
    local url=$1 dest=$2 label=$3
    log "downloading $label"
    curl -fsSL --proto '=https' --tlsv1.2 \
        --retry 3 --retry-delay 2 \
        --connect-timeout 20 --max-time 900 \
        --speed-time 30 --speed-limit 1024 \
        -o "$dest" "$url" || die "$label download failed"
}

verify_sha256() {
    local file=$1 expected=$2 label=$3 actual
    [ -f "$file" ] || die "$label download is missing"
    actual=$(sha256sum "$file" | awk '{print $1}')
    if [ "$actual" != "$expected" ]; then
        die "$label SHA-256 mismatch (got $actual)"
    fi
    log "$label checksum verified"
}

release_valid() {
    local dir=$1 sp
    [ -d "$dir" ] || return 1
    [ -f "$dir/.complete" ] || return 1
    grep -Fxq "format=$RUNTIME_FORMAT" "$dir/.complete" || return 1
    grep -Fxq "release_id=$RELEASE_ID" "$dir/.complete" || return 1
    grep -Fxq "spotify_sha256=$SPOTIFY_SHA256" "$dir/.complete" || return 1
    grep -Fxq "spicetify_sha256=$SPICETIFY_SHA256" "$dir/.complete" || return 1
    grep -Fxq "marketplace_sha256=$MARKETPLACE_SHA256" "$dir/.complete" || return 1
    sp="$dir/spotify-root/usr/share/spotify"
    [ -x "$sp/spotify" ] || return 1
    [ -f "$sp/Apps/xpui/index.html" ] || return 1
    grep -Fq "src='extensions/remote-bridge.js'" "$sp/Apps/xpui/index.html" || return 1
    grep -Fq "src='extensions/marketplace/extension.js'" "$sp/Apps/xpui/index.html" || return 1
    [ -s "$sp/Apps/xpui/extensions/remote-bridge.js" ] || return 1
    [ -s "$sp/Apps/xpui/extensions/marketplace/extension.js" ] || return 1
    [ -x "$dir/spicetify/spicetify" ] || return 1
    [ -f "$dir/config/spicetify/CustomApps/marketplace/manifest.json" ] || return 1
    return 0
}

ensure_prefs() {
    mkdir -p "$HOME/.config/spotify"
    if [ ! -e "$PREF_PATH" ]; then
        : > "$PREF_PATH"
        chmod 0644 "$PREF_PATH"
    fi
}

read_bridge_token() {
    local file="$SHARED/bridge-ext.token" _
    for _ in $(seq 1 100); do
        if [ -s "$file" ]; then
            break
        fi
        sleep 0.1
    done
    if [ ! -r "$file" ] || [ ! -s "$file" ]; then
        die "bridge extension token $file is missing"
    fi
    BRIDGE_TOKEN=""
    IFS= read -r BRIDGE_TOKEN < "$file" || true
    BRIDGE_TOKEN="${BRIDGE_TOKEN%$'\r'}"
    if [ -z "$BRIDGE_TOKEN" ]; then
        die "bridge extension token $file is empty"
    fi
}

inject_extension() {
    local dest=$1 dir tmp line
    [ -r "$TEMPLATE" ] || die "bridge extension template $TEMPLATE is missing"
    [ -f "$dest" ] || die "applied bridge extension $dest is missing"
    dir=$(dirname "$dest")
    tmp="$dir/.remote-bridge.js.tmp.$$"
    rm -f "$tmp"
    if ! (
        umask 077
        while IFS= read -r line || [ -n "$line" ]; do
            printf '%s\n' "${line//__BRIDGE_TOKEN__/$BRIDGE_TOKEN}"
        done < "$TEMPLATE" > "$tmp"
    ); then
        rm -f "$tmp"
        die "could not render bridge extension"
    fi
    chmod 0600 "$tmp" || { rm -f "$tmp"; die "could not set bridge extension mode"; }
    mv -f "$tmp" "$dest" || { rm -f "$tmp"; die "could not install bridge extension"; }
}

activate_release() {
    local link_target="releases/$RELEASE_ID"
    CURRENT_TMP="$RUNTIME_DIR/.current.$$"
    rm -f "$CURRENT_TMP"
    ln -s "$link_target" "$CURRENT_TMP" || die "could not create runtime release link"
    if [ -e "$CURRENT" ] && [ ! -L "$CURRENT" ]; then
        rm -f "$CURRENT_TMP"
        CURRENT_TMP=""
        die "$CURRENT exists and is not a symlink"
    fi
    mv -Tf "$CURRENT_TMP" "$CURRENT" || die "could not activate runtime release"
    CURRENT_TMP=""
    sync
}

set_status preparing
mkdir -p "$RUNTIME_DIR" "$RUNTIME_DIR/releases" "$RUNTIME_DIR/staging" ||
    die "runtime volume $RUNTIME_DIR is not writable"

exec 9>"$RUNTIME_DIR/.install.lock" || die "could not open runtime install lock"
flock -n 9 || die "another runtime install is already holding the lock"

log "starting runtime install (format $RUNTIME_FORMAT)"
[ -r "$PACKAGES_FILE" ] || die "package metadata $PACKAGES_FILE is missing"
# shellcheck disable=SC1090
. "$PACKAGES_FILE"

require_var SPOTIFY_VERSION
require_var SPOTIFY_URL
require_var SPOTIFY_SHA256
require_var SPICETIFY_VERSION
require_var SPICETIFY_URL
require_var SPICETIFY_SHA256
require_var MARKETPLACE_VERSION
require_var MARKETPLACE_URL
require_var MARKETPLACE_SHA256

validate_sha256 "$SPOTIFY_SHA256" Spotify
validate_sha256 "$SPICETIFY_SHA256" Spicetify
validate_sha256 "$MARKETPLACE_SHA256" Marketplace
validate_https_url "$SPOTIFY_URL" Spotify
validate_https_url "$SPICETIFY_URL" Spicetify
validate_https_url "$MARKETPLACE_URL" Marketplace

RELEASE_ID="format${RUNTIME_FORMAT}-spotify-${SPOTIFY_VERSION}-${SPOTIFY_SHA256:0:12}-spicetify-${SPICETIFY_VERSION}-${SPICETIFY_SHA256:0:12}-marketplace-${MARKETPLACE_VERSION}-${MARKETPLACE_SHA256:0:12}"
case "$RELEASE_ID" in
    *[!A-Za-z0-9._-]*) die "invalid release id derived from package metadata" ;;
esac

RELEASE_DIR="$RUNTIME_DIR/releases/$RELEASE_ID"
CURRENT="$RUNTIME_DIR/current"
FINAL="$RELEASE_DIR"

# Clear only abandoned staging directories; published releases and the current
# symlink are never removed on startup, so a failed update keeps the previous
# working release active.
find "$RUNTIME_DIR/staging" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true

if release_valid "$RELEASE_DIR"; then
    log "reusing cached runtime release $RELEASE_ID"
    ensure_prefs
    read_bridge_token
    inject_extension "$RELEASE_DIR/spotify-root/usr/share/spotify/Apps/xpui/extensions/remote-bridge.js"
    activate_release
    set_status ready
    COMPLETED=1
    log "runtime ready (cached release $RELEASE_ID)"
    exit 0
fi

WORK="$RUNTIME_DIR/staging/$RELEASE_ID.$$"
rm -rf "$WORK"
mkdir -p "$WORK/downloads" "$WORK/spotify-root" "$WORK/spicetify" \
    "$WORK/config/spicetify/CustomApps" "$WORK/config/spicetify/Extensions" \
    "$WORK/state" "$WORK/cache"

set_status spotify
log "installing Spotify $SPOTIFY_VERSION"
download "$SPOTIFY_URL" "$WORK/downloads/spotify.deb" "Spotify package"
verify_sha256 "$WORK/downloads/spotify.deb" "$SPOTIFY_SHA256" "Spotify package"
dpkg-deb -x "$WORK/downloads/spotify.deb" "$WORK/spotify-root" ||
    die "could not extract the Spotify package"
rm -f "$WORK/downloads/spotify.deb"
SPOTIFY_SHARE="$WORK/spotify-root/usr/share/spotify"
[ -x "$SPOTIFY_SHARE/spotify" ] || die "Spotify package has no executable client"
chmod 0755 "$SPOTIFY_SHARE/spotify"

set_status spicetify
log "installing Spicetify $SPICETIFY_VERSION"
download "$SPICETIFY_URL" "$WORK/downloads/spicetify.tar.gz" "Spicetify CLI"
verify_sha256 "$WORK/downloads/spicetify.tar.gz" "$SPICETIFY_SHA256" "Spicetify CLI"
tar -xzf "$WORK/downloads/spicetify.tar.gz" -C "$WORK/spicetify" ||
    die "could not extract the Spicetify CLI"
rm -f "$WORK/downloads/spicetify.tar.gz"
[ -x "$WORK/spicetify/spicetify" ] || die "Spicetify archive has no executable"
chmod 0755 "$WORK/spicetify/spicetify"

set_status marketplace
log "installing Marketplace $MARKETPLACE_VERSION"
download "$MARKETPLACE_URL" "$WORK/downloads/marketplace.zip" "Marketplace"
verify_sha256 "$WORK/downloads/marketplace.zip" "$MARKETPLACE_SHA256" "Marketplace"
mkdir -p "$WORK/downloads/marketplace-unzip"
unzip -q "$WORK/downloads/marketplace.zip" -d "$WORK/downloads/marketplace-unzip" ||
    die "could not extract the Marketplace archive"
[ -f "$WORK/downloads/marketplace-unzip/marketplace-dist/manifest.json" ] ||
    die "unexpected Marketplace archive layout"
mv "$WORK/downloads/marketplace-unzip/marketplace-dist" \
    "$WORK/config/spicetify/CustomApps/marketplace" ||
    die "could not place the Marketplace custom app"
rm -rf "$WORK/downloads"

set_status configuring
log "configuring Spicetify and applying the bridge and Marketplace custom app"
ensure_prefs
cp "$TEMPLATE" "$WORK/config/spicetify/Extensions/remote-bridge.js" ||
    die "could not copy the bridge extension template"
chmod 0644 "$WORK/config/spicetify/Extensions/remote-bridge.js"

export XDG_CONFIG_HOME="$WORK/config"
export XDG_STATE_HOME="$WORK/state"
export XDG_CACHE_HOME="$WORK/cache"
SPICETIFY="$WORK/spicetify/spicetify"
"$SPICETIFY" config spotify_path "$SPOTIFY_SHARE/" || die "could not set spotify_path"
"$SPICETIFY" config prefs_path "$PREF_PATH" || die "could not set prefs_path"
"$SPICETIFY" config check_spicetify_update 0 || die "could not disable update checks"
"$SPICETIFY" config extensions remote-bridge.js || die "could not enable remote-bridge.js"
"$SPICETIFY" config custom_apps marketplace || die "could not enable Marketplace"
"$SPICETIFY" backup apply --no-restart || die "Spicetify apply failed"

INDEX="$SPOTIFY_SHARE/Apps/xpui/index.html"
EXTENSIONS="$SPOTIFY_SHARE/Apps/xpui/extensions"
grep -Fq "src='extensions/remote-bridge.js'" "$INDEX" ||
    die "bridge extension is not referenced by the client index"
grep -Fq "src='extensions/marketplace/extension.js'" "$INDEX" ||
    die "Marketplace custom app is not referenced by the client index"
[ -s "$EXTENSIONS/remote-bridge.js" ] || die "bridge extension was not installed"
[ -s "$EXTENSIONS/marketplace/extension.js" ] || die "Marketplace extension was not installed"
[ -f "$WORK/config/spicetify/CustomApps/marketplace/manifest.json" ] ||
    die "Marketplace manifest is missing"

# Keep the generated index and extension source protected read-only; only the
# per-run bridge extension file is replaced atomically at activation.
chmod 0444 "$INDEX"
chmod 0755 "$EXTENSIONS"

read_bridge_token
inject_extension "$EXTENSIONS/remote-bridge.js"
rm -rf "$WORK/state" "$WORK/cache"

# Make the recorded Spicetify configuration match the published release path.
sed -i "s|$WORK|$FINAL|g" "$WORK/config/spicetify/config-xpui.ini" 2>/dev/null || true

cat > "$WORK/.complete" <<EOF
format=$RUNTIME_FORMAT
release_id=$RELEASE_ID
spotify_version=$SPOTIFY_VERSION
spotify_sha256=$SPOTIFY_SHA256
spicetify_version=$SPICETIFY_VERSION
spicetify_sha256=$SPICETIFY_SHA256
marketplace_version=$MARKETPLACE_VERSION
marketplace_sha256=$MARKETPLACE_SHA256
EOF
chmod 0644 "$WORK/.complete"
sync

if [ -e "$FINAL" ]; then
    STALE_TARGET="$RUNTIME_DIR/staging/stale-$RELEASE_ID-$$"
    rm -rf "$STALE_TARGET"
    mv "$FINAL" "$STALE_TARGET" || die "could not move aside an incomplete release"
fi
mv "$WORK" "$FINAL" || die "could not publish runtime release"
WORK=""
if [ -n "$STALE_TARGET" ]; then
    rm -rf "$STALE_TARGET" 2>/dev/null || true
fi

activate_release
set_status ready
COMPLETED=1
log "runtime ready (release $RELEASE_ID)"

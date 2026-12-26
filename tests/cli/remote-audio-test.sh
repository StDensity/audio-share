#!/usr/bin/env bash
# Isolated tests for scripts/remote-audio. All Docker, Tailscale, curl, ss and
# destructive/provisioning flows use safe mocks in a temporary sandbox. No real
# host, Docker daemon, network, Tailscale, or repository state is touched.
set -u
set -o pipefail

TEST_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$TEST_DIR/../.." && pwd)
TEST_TMP=$(mktemp -d "${TMPDIR:-/tmp}/ra-cli-tests.XXXXXX") || exit 1
trap 'rm -rf -- "$TEST_TMP"' EXIT
ORIG_PATH="$PATH"
MOCK_TEMPLATE="$TEST_TMP/mock-template"
mkdir -p "$MOCK_TEMPLATE"

PASS=0
FAIL=0
OUT=""
STATUS=0
SANDBOX=""
REPO=""
MOCK_STATE=""
SANDBOX_N=0

pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1" >&2; }
assert_eq() {
  local expected="$1" actual="$2" msg="$3"
  if [ "$expected" = "$actual" ]; then pass "$msg"; else fail "$msg (expected='$expected' actual='$actual')"; fi
}
assert_contains() {
  local haystack="$1" needle="$2" msg="$3"
  case "$haystack" in *"$needle"*) pass "$msg" ;; *) fail "$msg (missing '$needle')" ;; esac
}
assert_not_contains() {
  local haystack="$1" needle="$2" msg="$3"
  case "$haystack" in *"$needle"*) fail "$msg (unexpected '$needle')" ;; *) pass "$msg" ;; esac
}
assert_file_exists() { if [ -e "$1" ]; then pass "$2"; else fail "$2 (missing $1)"; fi; }
assert_file_missing() { if [ ! -e "$1" ]; then pass "$2"; else fail "$2 (still exists $1)"; fi; }
assert_mode() {
  local expected="$1" file="$2" msg="$3" actual
  actual=$(stat -c '%a' "$file" 2>/dev/null || echo unknown)
  assert_eq "$expected" "$actual" "$msg"
}
assert_log_contains() {
  local log="$1" pattern="$2" msg="$3"
  if [ -f "$log" ] && grep -Eq -- "$pattern" "$log"; then pass "$msg"; else fail "$msg (pattern '$pattern' not in $log)"; fi
}
assert_log_not_contains() {
  local log="$1" pattern="$2" msg="$3"
  if [ -f "$log" ] && grep -Eq -- "$pattern" "$log"; then fail "$msg (forbidden pattern '$pattern' in $log)"; else pass "$msg"; fi
}
assert_no_secrets_in_output() {
  local msg="$1" lt ct
  lt=$(sed -n 's/^LIFECYCLE_TOKEN=//p' "$REPO/.env" | tail -n1)
  ct=$(sed -n 's/^CONTROL_TOKEN=//p' "$REPO/.env" | tail -n1)
  if [ -n "$lt" ] && [[ "$OUT" == *"$lt"* ]]; then fail "$msg (LIFECYCLE_TOKEN leaked)"; return; fi
  if [ -n "$ct" ] && [[ "$OUT" == *"$ct"* ]]; then fail "$msg (CONTROL_TOKEN leaked)"; return; fi
  pass "$msg"
}

write_mocks() {
  cat > "$MOCK_TEMPLATE/docker" <<'MOCK'
#!/usr/bin/env bash
set -u
: "${MOCK_STATE:?}"
LOG="$MOCK_STATE/docker.log"
printf '%s\n' "$*" >> "$LOG"
if [ "$1" = "info" ]; then
  [ "${MOCK_DOCKER_DOWN:-0}" = 1 ] && exit 1
  exit 0
fi
if [ "$1" = "version" ]; then
  echo "Docker version 29.0.0, build mock"
  exit 0
fi
if [ "$1" = "compose" ] && [ "${2:-}" = "version" ]; then
  echo "Docker Compose version v2.29.0"
  exit 0
fi
if [ "$1" = "volume" ]; then
  sub="${2:-}"; name="${3:-}"
  case "$sub" in
    inspect) [ -d "$MOCK_STATE/volumes/$name" ] || exit 1; echo '[{"Name":"'"$name"'"}]'; exit 0 ;;
    create) mkdir -p "$MOCK_STATE/volumes/$name"; echo "$name"; exit 0 ;;
    rm)
      [ -d "$MOCK_STATE/volumes/$name" ] || exit 1
      [ "${MOCK_VOLUME_RM_FAIL:-0}" = 1 ] && exit 1
      rm -rf "$MOCK_STATE/volumes/$name"; echo "$name"; exit 0 ;;
  esac
fi
if [ "$1" = "image" ]; then
  sub="${2:-}"; tag="${3:-}"
  case "$sub" in
    inspect) [ -f "$MOCK_STATE/images/$tag" ] || exit 1; echo '[{"Id":"mock"}]'; exit 0 ;;
    rm) [ -f "$MOCK_STATE/images/$tag" ] || exit 1; rm -f "$MOCK_STATE/images/$tag"; exit 0 ;;
  esac
fi
if [ "$1" = "build" ]; then
  tag=""; prev=""
  for a in "$@"; do
    if [ "$prev" = "-t" ]; then tag="$a"; fi
    prev="$a"
  done
  if [ -n "${MOCK_BUILD_FAIL_TAG:-}" ] && [ "$tag" = "$MOCK_BUILD_FAIL_TAG" ]; then echo "mock build failure" >&2; exit 1; fi
  if [ -n "$tag" ]; then mkdir -p "$MOCK_STATE/images"; : > "$MOCK_STATE/images/$tag"; fi
  exit 0
fi
if [ "$1" = "compose" ]; then
  shift
  sub=""; i=0; args=("$@")
  while [ "$i" -lt "${#args[@]}" ]; do
    a="${args[$i]}"
    if [ "$a" = "-f" ]; then i=$((i + 2)); continue; fi
    case "$a" in -*) i=$((i + 1)); continue ;; esac
    sub="$a"; break
  done
  case "$sub" in
    version) echo "Docker Compose version v2.29.0"; exit 0 ;;
    config) [ "${MOCK_COMPOSE_FAIL:-0}" = 1 ] && exit 1; exit 0 ;;
    up) [ "${MOCK_UP_FAIL:-0}" = 1 ] && exit 1; touch "$MOCK_STATE/running"; exit 0 ;;
    down) rm -f "$MOCK_STATE/running" "$MOCK_STATE/paused"; exit 0 ;;
    ps) [ -f "$MOCK_STATE/running" ] && echo "audio-share-phase2-control-1"; exit 0 ;;
    pause) touch "$MOCK_STATE/paused"; exit 0 ;;
    unpause) rm -f "$MOCK_STATE/paused"; exit 0 ;;
    logs) echo "mock logs"; exit 0 ;;
    *) exit 0 ;;
  esac
fi
if [ "$1" = "inspect" ]; then
  fmt=""; name=""
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -f|--format) fmt="$2"; shift 2 ;;
      -*) shift ;;
      *) name="$1"; shift ;;
    esac
  done
  [ -f "$MOCK_STATE/running" ] || exit 1
  case "$name" in
    audio-share-phase2-control-1)
      [ "${MOCK_CONTROL_DOWN:-0}" = 1 ] && { echo exited; exit 0; }
      if [ "${MOCK_CONTROL_UNHEALTHY:-0}" = 1 ]; then health=unhealthy; else health=healthy; fi
      state=running ;;
    audio-share-phase2-spotify-1)
      state=running; health=healthy ;;
    *) exit 1 ;;
  esac
  case "$fmt" in
    *RestartCount*) echo 0 ;;
    *State.Health*) echo "$health" ;;
    *State.Status*) echo "$state" ;;
    *) echo "$state" ;;
  esac
  exit 0
fi
if [ "$1" = "run" ]; then
  shift
  entry=""; declare -a mounts_src=() mounts_dst=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --entrypoint) entry="$2"; shift 2 ;;
      -v)
        IFS=':' read -r s d _m <<< "$2"
        mounts_src+=("$s"); mounts_dst+=("$d"); shift 2 ;;
      --network|--cap-add|--cap-drop|--user|--security-opt|--name|--mount|--tmpfs) shift 2 ;;
      --rm|--read-only) shift ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  image="${1:-}"; shift || true
  if [ "$entry" = "tar" ]; then
    is_create=0; is_extract=0
    for a in "$@"; do
      [ "$a" = "-czf" ] && is_create=1
      [ "$a" = "-xzf" ] && is_extract=1
    done
    if [ "$is_create" = 1 ]; then
      env_root=""
      for idx in "${!mounts_dst[@]}"; do
        if [ "${mounts_dst[$idx]}" = "/backup-env" ]; then
          case "${mounts_src[$idx]}" in /*) ;; *) echo "mock refusal non-absolute bind mount ${mounts_src[$idx]}" >&2; exit 1 ;; esac
          env_root="${mounts_src[$idx]}"
        fi
        if [ "${mounts_dst[$idx]}" = "/backup-env/.env" ]; then
          case "${mounts_src[$idx]}" in /*) ;; *) echo "mock refusal non-absolute bind mount ${mounts_src[$idx]}" >&2; exit 1 ;; esac
          env_root="$MOCK_STATE/envbind"; rm -rf "$env_root"; mkdir -p "$env_root"; cp "${mounts_src[$idx]}" "$env_root/.env"
        fi
      done
      if [ -z "$env_root" ] || [ ! -d "$env_root" ]; then env_root="$MOCK_STATE/emptyenv"; mkdir -p "$env_root"; fi
      declare -a newargs=()
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -C)
            if [ "$2" = "/backup-src" ]; then newargs+=(-C "$MOCK_STATE/volumes");
            elif [ "$2" = "/backup-env" ]; then newargs+=(-C "$env_root");
            else newargs+=(-C "$2"); fi
            shift 2 ;;
          *) newargs+=("$1"); shift ;;
        esac
      done
      tar "${newargs[@]}"
      exit $?
    elif [ "$is_extract" = 1 ]; then
      archive=""; target=""; member="${!#}"
      for idx in "${!mounts_dst[@]}"; do
        case "${mounts_dst[$idx]}" in
          /restore-input.tar.gz)
            case "${mounts_src[$idx]}" in /*) ;; *) echo "mock refusal non-absolute archive mount ${mounts_src[$idx]}" >&2; exit 1 ;; esac
            archive="${mounts_src[$idx]}" ;;
          /restore-target)
            if [[ "${mounts_src[$idx]}" == /* ]]; then target="${mounts_src[$idx]}"; else target="$MOCK_STATE/volumes/${mounts_src[$idx]}"; fi ;;
        esac
      done
      [ -n "$archive" ] && [ -n "$target" ] || exit 1
      case "$target" in "$MOCK_STATE"/volumes/*) ;; *) echo "mock refusal target $target" >&2; exit 1 ;; esac
      tar -xzf "$archive" -C "$target" --strip-components=1 "$member"
      exit $?
    fi
    exit 1
  elif [ "$entry" = "sh" ]; then
    target=""
    for idx in "${!mounts_dst[@]}"; do
      if [ "${mounts_dst[$idx]}" = "/restore-target" ]; then
        if [[ "${mounts_src[$idx]}" == /* ]]; then target="${mounts_src[$idx]}"; else target="$MOCK_STATE/volumes/${mounts_src[$idx]}"; fi
      fi
    done
    case "$target" in "$MOCK_STATE"/volumes/*) ;; *) echo "mock refusal target $target" >&2; exit 1 ;; esac
    find "$target" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
    exit 0
  fi
  exit 1
fi
exit 0
MOCK

  cat > "$MOCK_TEMPLATE/tailscale" <<'MOCK'
#!/usr/bin/env bash
set -u
: "${MOCK_STATE:?}"
printf '%s\n' "$*" >> "$MOCK_STATE/tailscale.log"
cmd="${1:-}"
case "$cmd" in
  version)
    echo "${MOCK_TAILSCALE_VERSION:-1.88.1}"
    echo "  tailscale commit: mock"
    exit 0 ;;
  status)
    if [ -f "$MOCK_STATE/tailscale_status.json" ]; then
      cat "$MOCK_STATE/tailscale_status.json"
    else
      state="${MOCK_TAILSCALE_STATE:-Running}"
      dns="${MOCK_TAILSCALE_DNS:-ra-host.example.ts.net.}"
      printf '{"Version":"1.88.1","BackendState":"%s","Self":{"HostName":"ra-host","DNSName":"%s"},"Peer":{}}\n' "$state" "$dns"
    fi
    exit 0 ;;
  serve)
    sub="${2:-}"
    case "$sub" in
      status)
        [ "${MOCK_TAILSCALE_SERVE_STATUS_FAIL:-0}" = 1 ] && { echo "mock serve status failure" >&2; exit 1; }
        if [ -f "$MOCK_STATE/tailscale_serve_status" ]; then cat "$MOCK_STATE/tailscale_serve_status"; else echo "No serve config"; fi
        exit 0 ;;
      --bg)
        [ "${MOCK_TAILSCALE_APPLY_FAIL:-0}" = 1 ] && { echo "mock serve apply failure" >&2; exit 1; }
        port=443; target=""; shift 2
        while [ "$#" -gt 0 ]; do
          case "$1" in
            --https=*) port="${1#*=}"; shift ;;
            http://*) target="$1"; shift ;;
            *) shift ;;
          esac
        done
        dns="${MOCK_TAILSCALE_DNS:-ra-host.example.ts.net.}"; host="${dns%.}"
        if [ "$port" = "443" ]; then header="https://$host"; else header="https://$host:$port"; fi
        { echo "$header (tailnet only)"; echo "|-- / proxy $target"; } > "$MOCK_STATE/tailscale_serve_status"
        exit 0 ;;
      reset|funnel|up|down|off)
        echo "mock tailscale forbidden mutation: $*" >&2; exit 1 ;;
      *) exit 0 ;;
    esac ;;
  up|down|funnel)
    echo "mock tailscale forbidden mutation: $*" >&2; exit 1 ;;
  *) exit 0 ;;
esac
MOCK

  cat > "$MOCK_TEMPLATE/curl" <<'MOCK'
#!/usr/bin/env bash
set -u
: "${MOCK_STATE:?}"
printf '%s\n' "$*" >> "$MOCK_STATE/curl.log"
url=""; skip_next=0
for a in "$@"; do
  if [ "$skip_next" = 1 ]; then skip_next=0; continue; fi
  case "$a" in
    --max-time) skip_next=1 ;;
    http://*|https://*) url="$a" ;;
  esac
done
[ "${MOCK_HEALTH_FAIL:-0}" = 1 ] && exit 7
if [ -f "$MOCK_STATE/running" ] && [[ "$url" == *"/healthz" ]]; then
  echo '{"ok":true}'; exit 0
fi
exit 7
MOCK

  cat > "$MOCK_TEMPLATE/ss" <<'MOCK'
#!/usr/bin/env bash
set -u
: "${MOCK_STATE:?}"
if [ "${1:-}" = "-lun" ]; then
  if [ -f "$MOCK_STATE/webrtc_udp" ]; then cat "$MOCK_STATE/webrtc_udp"; fi
  exit 0
fi
if [ -f "$MOCK_STATE/ss_output" ]; then cat "$MOCK_STATE/ss_output"; exit 0; fi
if [ -f "$MOCK_STATE/running" ] && [ "${MOCK_NO_LISTENER:-0}" != 1 ]; then
  echo "State Recv-Q Send-Q Local Address:Port Peer Address:Port"
  if [ "${MOCK_PUBLIC_LISTENER:-0}" = 1 ]; then
    echo "LISTEN 0 4096 0.0.0.0:${MOCK_CONTROL_PORT:-18090} 0.0.0.0:*"
  else
    echo "LISTEN 0 4096 127.0.0.1:${MOCK_CONTROL_PORT:-18090} 0.0.0.0:*"
  fi
  if [ "${MOCK_VNC_LISTENER:-0}" = 1 ]; then echo "LISTEN 0 4096 0.0.0.0:6080 0.0.0.0:*"; fi
fi
exit 0
MOCK
  chmod +x "$MOCK_TEMPLATE"/*
}

clear_mock_env() {
  unset MOCK_DOCKER_DOWN MOCK_COMPOSE_FAIL MOCK_UP_FAIL MOCK_BUILD_FAIL_TAG MOCK_VOLUME_RM_FAIL \
    MOCK_CONTROL_DOWN MOCK_CONTROL_UNHEALTHY MOCK_HEALTH_FAIL MOCK_NO_LISTENER \
    MOCK_PUBLIC_LISTENER MOCK_VNC_LISTENER MOCK_CONTROL_PORT \
    MOCK_TAILSCALE_STATE MOCK_TAILSCALE_VERSION MOCK_TAILSCALE_DNS MOCK_TAILSCALE_APPLY_FAIL \
    MOCK_TAILSCALE_SERVE_STATUS_FAIL \
    MOCK_SECRET_TEST RA_UNAME_S RA_UNAME_M RA_OS_RELEASE_FILE 2>/dev/null || true
  export PATH="$ORIG_PATH"
}

new_sandbox() {
  clear_mock_env
  SANDBOX_N=$((SANDBOX_N + 1))
  SANDBOX="$TEST_TMP/sandbox-$SANDBOX_N"
  REPO="$SANDBOX/repo"
  MOCK_STATE="$SANDBOX/state"
  mkdir -p "$REPO/deploy/spike" "$REPO/deploy/spicetify" "$REPO/scripts" "$SANDBOX/mockbin" "$MOCK_STATE"
  cp "$ROOT/scripts/remote-audio" "$REPO/scripts/remote-audio"
  chmod +x "$REPO/scripts/remote-audio"
  local f
  for f in compose.yaml compose.dev.yaml Dockerfile; do
    cp "$ROOT/$f" "$REPO/$f"
  done
  cp "$ROOT/deploy/spike/Dockerfile" "$REPO/deploy/spike/Dockerfile"
  cp "$ROOT/deploy/spicetify/Dockerfile" "$REPO/deploy/spicetify/Dockerfile"
  cp "$MOCK_TEMPLATE"/* "$SANDBOX/mockbin/"
  chmod +x "$SANDBOX/mockbin"/*
  cat > "$SANDBOX/os-release" <<'EOF'
ID=ubuntu
VERSION_ID="24.04"
PRETTY_NAME="Ubuntu 24.04 LTS"
EOF
  export MOCK_STATE RA_OS_RELEASE_FILE="$SANDBOX/os-release"
  export PATH="$SANDBOX/mockbin:$ORIG_PATH"
}

run_cli() {
  set +e
  OUT=$(bash "$REPO/scripts/remote-audio" "$@" 2>&1)
  STATUS=$?
  set -u
}
run_cli_stdin() {
  local input="$1"; shift
  set +e
  OUT=$(printf '%s\n' "$input" | bash "$REPO/scripts/remote-audio" "$@" 2>&1)
  STATUS=$?
  set -u
}

env_val() { sed -n "s/^$1=//p" "$REPO/.env" | tail -n1; }
archive_of() { find "$REPO/backups" -maxdepth 1 -name 'remote-audio-*.tar.gz' 2>/dev/null | sort | head -n1; }
archives_count() { find "$REPO/backups" -maxdepth 1 -name 'remote-audio-*.tar.gz' 2>/dev/null | wc -l | tr -d ' '; }

install_tailscale() {
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access tailscale --yes
}
install_local() {
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --yes
}

# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

test_help_and_preflight_refusals() {
  new_sandbox
  run_cli --help
  assert_eq 0 "$STATUS" "help exits 0"
  assert_contains "$OUT" "install" "help lists install"
  run_cli --version
  assert_eq 0 "$STATUS" "version exits 0"
  assert_contains "$OUT" "remote-audio self-hosting CLI" "version output"

  run_cli install --non-interactive --discovery mpris-only --access local --yes
  assert_eq 1 "$STATUS" "non-interactive install requires --acknowledge-spotify-setup"
  assert_file_missing "$REPO/.env" "refused install did not create .env"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build ' "refused install did not build"

  new_sandbox
  RA_UNAME_M=aarch64 run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --yes
  assert_eq 1 "$STATUS" "aarch64 rejected"
  assert_contains "$OUT" "x86_64" "aarch64 error explains x86_64 requirement"
  assert_file_missing "$REPO/.env" "arch refusal did not create .env"

  new_sandbox
  printf 'ID=arch\nPRETTY_NAME="Arch Linux"\n' > "$SANDBOX/os-release"
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --yes
  assert_eq 1 "$STATUS" "unsupported distro rejected"
  assert_contains "$OUT" "Ubuntu/Debian" "distro error mentions Ubuntu/Debian"
  assert_file_missing "$REPO/.env" "distro refusal did not create .env"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --access local --yes
  assert_eq 1 "$STATUS" "non-interactive install requires explicit discovery decision"
  assert_contains "$OUT" "--discovery" "discovery error mentions flag"
  assert_file_missing "$REPO/.env" "missing discovery decision did not create .env"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery enable --access local --yes
  assert_eq 1 "$STATUS" "discovery enable requires terms acceptance"
  assert_contains "$OUT" "acknowledge-discovery-risk" "discovery warning requires acknowledgement"
  assert_file_missing "$REPO/.env" "missing terms did not create .env"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --yes
  assert_eq 1 "$STATUS" "non-interactive install requires explicit access decision"
  assert_contains "$OUT" "--access" "access error mentions flag"
}

test_tailscale_install_and_privacy() {
  new_sandbox
  install_tailscale
  assert_eq 0 "$STATUS" "tailscale install succeeds"
  assert_file_exists "$REPO/.env" ".env created"
  assert_mode 600 "$REPO/.env" ".env mode 600"
  local lt ct
  lt=$(env_val LIFECYCLE_TOKEN); ct=$(env_val CONTROL_TOKEN)
  if [[ "$lt" =~ ^[0-9a-f]{64}$ ]] && [[ "$ct" =~ ^[0-9a-f]{64}$ ]] && [ "$lt" != "$ct" ]; then
    pass "distinct 64-hex tokens generated"
  else
    fail "tokens not distinct 64-hex values"
  fi
  assert_eq "https://ra-host.example.ts.net" "$(env_val CONTROL_ORIGIN)" "tailscale origin"
  assert_eq "ra-host.example.ts.net" "$(env_val CONTROL_ALLOWED_HOSTS)" "tailscale allowed host"
  assert_eq "18090" "$(env_val CONTROL_PORT)" "control port"
  assert_eq "0.1.0" "$(env_val PHASE2_VERSION)" "version"
  assert_eq "false" "$(env_val DISCOVERY_APPROVED)" "discovery not approved in MPRIS-only"
  assert_eq "0" "$(env_val ENABLE_BRIDGE)" "bridge disabled in env"
  assert_eq "" "$(env_val BRIDGE_SOCKET)" "bridge socket blank in MPRIS-only"
  assert_eq "" "$(env_val BRIDGE_TOKEN_FILE)" "bridge token blank in MPRIS-only"
  assert_eq "true" "$(env_val CONTROL_COOKIE_SECURE)" "secure cookies true for tailscale"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "WebRTC disabled by default"
  assert_eq "tailscale" "$(env_val REMOTE_AUDIO_ACCESS_MODE)" "access mode recorded"
  assert_eq "mpris-only" "$(env_val REMOTE_AUDIO_DISCOVERY_MODE)" "discovery mode recorded"
  assert_eq "443" "$(env_val REMOTE_AUDIO_TAILSCALE_HTTPS_PORT)" "tailscale https port recorded"

  local dlog="$MOCK_STATE/docker.log"
  assert_log_contains "$dlog" 'build -f deploy/spike/Dockerfile -t spotify-spike:dev \.' "base image built first"
  assert_log_contains "$dlog" 'build -f deploy/spicetify/Dockerfile .*spotify-spicetify:0\.1\.0' "spicetify image built"
  assert_log_contains "$dlog" 'build --target control .*remote-audio-control:0\.1\.0' "control image built"
  local spike_line spiceline ctrl_line up_line
  spike_line=$(grep -n 'deploy/spike/Dockerfile' "$dlog" | head -n1 | cut -d: -f1)
  spiceline=$(grep -n 'deploy/spicetify/Dockerfile' "$dlog" | head -n1 | cut -d: -f1)
  ctrl_line=$(grep -n -- '--target control' "$dlog" | head -n1 | cut -d: -f1)
  up_line=$(grep -n 'compose .* up -d' "$dlog" | head -n1 | cut -d: -f1)
  if [ -n "$spike_line" ] && [ -n "$spiceline" ] && [ -n "$ctrl_line" ] && [ "$spike_line" -lt "$spiceline" ] && [ "$spiceline" -lt "$ctrl_line" ]; then
    pass "images built in required order"
  else
    fail "image build order wrong (spike=$spike_line spicetify=$spiceline control=$ctrl_line)"
  fi
  assert_log_contains "$dlog" 'volume create spotify-spike-shared' "shared volume created"
  assert_log_contains "$dlog" 'volume create spotify-spike-machine' "machine volume created"
  assert_log_contains "$dlog" 'volume create spotify-spike-cache' "cache volume created"
  assert_log_contains "$dlog" 'volume create spotify-spike-config' "config volume created"
  assert_log_contains "$dlog" 'volume create spotify-spike-data' "data volume created"
  assert_log_contains "$dlog" 'compose -f compose\.yaml config --quiet' "default compose config used"
  assert_log_contains "$dlog" 'compose -f compose\.yaml up -d' "stack started with default compose"
  assert_log_not_contains "$dlog" 'compose\.phase2|compose\.spike|compose\.webrtc|remote-audio\.runtime\.yaml' "no obsolete or WebRTC overlay compose files used"
  assert_log_contains "$dlog" 'build .*0\.1\.0' "version tag used in build"
  assert_file_missing "$REPO/.remote-audio.runtime.yaml" "no runtime overlay when WebRTC disabled"
  assert_contains "$OUT" "Tailscale Serve" "summary mentions Tailscale Serve"
  assert_contains "$OUT" "MPRIS-only" "summary states MPRIS-only"
  assert_contains "$OUT" "no Funnel was enabled" "summary clarifies no Funnel was enabled"

  local tlog="$MOCK_STATE/tailscale.log"
  assert_log_contains "$tlog" '^version$' "tailscale version checked"
  assert_log_contains "$tlog" '^status --json$' "tailscale auth/status checked"
  assert_log_contains "$tlog" '^serve status$' "existing serve mappings checked"
  assert_log_contains "$tlog" '^serve --bg --https=443 http://127\.0\.0\.1:18090$' "tailscale serve applied to loopback control"
  assert_log_not_contains "$tlog" 'serve reset' "tailscale serve reset never called"
  assert_log_not_contains "$tlog" '(^| )funnel( |$)' "tailscale funnel never called"
  assert_log_not_contains "$tlog" '^up( |$)' "tailscale up never called automatically"
  assert_no_secrets_in_output "install output does not leak tokens"
}

test_tailscale_conflicts_and_auth_guidance() {
  new_sandbox
  rm -f "$SANDBOX/mockbin/tailscale"
  install_tailscale
  assert_eq 1 "$STATUS" "missing tailscale CLI fails install"
  assert_contains "$OUT" "Tailscale CLI not found" "missing CLI guidance"
  assert_file_missing "$REPO/.env" "missing CLI did not write env"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "missing CLI did not mutate Docker"

  new_sandbox
  MOCK_TAILSCALE_VERSION=1.50.9 install_tailscale
  assert_eq 1 "$STATUS" "old tailscale CLI rejected"
  assert_contains "$OUT" "older than 1.52" "old version explains minimum"
  assert_file_missing "$REPO/.env" "old version did not write env"
  assert_log_contains "$MOCK_STATE/tailscale.log" '^version$' "old version checked"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" '^serve ' "old version did not touch serve"

  new_sandbox
  MOCK_TAILSCALE_STATE=NeedsLogin install_tailscale
  assert_eq 1 "$STATUS" "logged-out tailscale fails install"
  assert_contains "$OUT" "sudo tailscale up" "logged-out guidance tells user to authenticate"
  assert_file_missing "$REPO/.env" "logged-out did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" '^up( |$)' "logged-out did not call tailscale up"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "logged-out did not mutate Docker"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
# Funnel on:
https://ra-host.example.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:18090
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "Funnel enabled fails install"
  assert_contains "$OUT" "Funnel" "Funnel refusal explains risk"
  assert_file_missing "$REPO/.env" "Funnel refusal did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "Funnel refusal did not change Serve or call Funnel"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "Funnel refusal did not mutate Docker"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
https://ra-host.example.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:9999
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "conflicting Serve mapping fails install"
  assert_contains "$OUT" "already has a mapping" "conflict refusal explains existing mapping"
  assert_file_missing "$REPO/.env" "conflict did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel|serve --https' "conflict did not overwrite/reset Serve"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "conflict did not mutate Docker"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
https://ra-host.example.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:18090
EOF
  install_tailscale
  assert_eq 0 "$STATUS" "existing identical Serve mapping is accepted"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "existing identical mapping not rewritten or reset"
  assert_contains "$OUT" "preserved" "identical mapping reported preserved"

  new_sandbox
  MOCK_TAILSCALE_DNS=ra-host.example.ts.net. install_tailscale
  assert_eq 0 "$STATUS" "tailscale install with trailing-dot DNS name works"
  assert_eq "https://ra-host.example.ts.net" "$(env_val CONTROL_ORIGIN)" "trailing dot stripped from origin"
}

test_proxy_local_and_discovery_modes() {
  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access proxy --origin https://audio.example.com --allowed-hosts audio.example.com --yes
  assert_eq 0 "$STATUS" "proxy install succeeds"
  assert_eq "https://audio.example.com" "$(env_val CONTROL_ORIGIN)" "proxy origin written"
  assert_eq "audio.example.com" "$(env_val CONTROL_ALLOWED_HOSTS)" "proxy allowed host written"
  assert_eq "proxy" "$(env_val REMOTE_AUDIO_ACCESS_MODE)" "proxy access recorded"
  assert_contains "$OUT" "WebSocket" "proxy guidance mentions WebSocket"
  assert_contains "$OUT" "reverse proxy" "proxy guidance mentions reverse proxy"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml up -d' "proxy uses default compose stack"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose\.phase2|remote-audio\.runtime\.yaml' "proxy uses no obsolete or overlay compose file"
  assert_file_missing "$MOCK_STATE/tailscale.log" "proxy did not call tailscale"
  assert_no_secrets_in_output "proxy install output does not leak tokens"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access proxy --origin http://audio.example.com --yes
  assert_eq 1 "$STATUS" "proxy rejects plain HTTP origin"
  assert_file_missing "$REPO/.env" "proxy HTTP rejection did not write env"

  new_sandbox
  MOCK_CONTROL_PORT=18091 run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --control-port 18091 --yes
  assert_eq 0 "$STATUS" "local install succeeds"
  assert_eq "http://127.0.0.1:18091" "$(env_val CONTROL_ORIGIN)" "local origin uses custom port"
  assert_eq "127.0.0.1:18091" "$(env_val CONTROL_ALLOWED_HOSTS)" "local allowed host includes port"
  assert_eq "local" "$(env_val REMOTE_AUDIO_ACCESS_MODE)" "local access recorded"
  assert_eq "false" "$(env_val CONTROL_COOKIE_SECURE)" "local access disables Secure cookie via env"
  assert_contains "$OUT" "Never expose" "local summary warns never expose"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml config --quiet' "local uses default compose config"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml up -d' "local uses default compose up"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose\.phase2|remote-audio\.runtime\.yaml' "local uses no obsolete or overlay compose file"
  assert_file_missing "$MOCK_STATE/tailscale.log" "local install did not call tailscale"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery enable --acknowledge-discovery-risk --access local --yes
  assert_eq 0 "$STATUS" "discovery enable install with terms succeeds"
  assert_eq "true" "$(env_val DISCOVERY_APPROVED)" "discovery approved written"
  assert_eq "1" "$(env_val ENABLE_BRIDGE)" "bridge enabled written"
  assert_eq "/run/audiocontrol/bridge.sock" "$(env_val BRIDGE_SOCKET)" "discovery bridge socket written"
  assert_eq "/run/audiocontrol/bridge.token" "$(env_val BRIDGE_TOKEN_FILE)" "discovery bridge token path written"
  assert_eq "discovery" "$(env_val REMOTE_AUDIO_DISCOVERY_MODE)" "discovery mode recorded"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml config --quiet' "discovery uses default compose config"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose\.phase2|compose\.spicetify|remote-audio\.runtime\.yaml' "discovery uses no obsolete compose override"
  assert_contains "$OUT" "ENABLED" "discovery summary says enabled"
}

test_preserve_existing_config_and_data() {
  new_sandbox
  local token_a token_b
  token_a=$(printf 'a%.0s' $(seq 1 64))
  token_b=$(printf 'b%.0s' $(seq 1 64))
  mkdir -p "$MOCK_STATE/volumes/spotify-spike-config" "$MOCK_STATE/volumes/spotify-spike-machine" "$MOCK_STATE/volumes/spotify-spike-cache" "$MOCK_STATE/volumes/spotify-spike-data" "$MOCK_STATE/volumes/spotify-spike-shared"
  printf 'keep-profile-prefs\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  printf 'keep-machine-id\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  cat > "$REPO/.env" <<EOF
# operator comment preserved
PHASE2_VERSION=0.1.0
LIFECYCLE_TOKEN=${token_a}
CONTROL_TOKEN=${token_b}
CONTROL_ORIGIN=https://audio.example.com
CONTROL_ALLOWED_HOSTS=audio.example.com
CONTROL_PORT=18090
DISCOVERY_APPROVED=false
ENABLE_BRIDGE=1
CUSTOM_SETTING=keep-me
EOF
  chmod 644 "$REPO/.env"
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access proxy --yes
  assert_eq 0 "$STATUS" "install over existing .env succeeds"
  assert_mode 600 "$REPO/.env" "existing .env mode tightened to 600"
  assert_eq "$token_a" "$(env_val LIFECYCLE_TOKEN)" "existing lifecycle token preserved"
  assert_eq "$token_b" "$(env_val CONTROL_TOKEN)" "existing control token preserved"
  assert_eq "https://audio.example.com" "$(env_val CONTROL_ORIGIN)" "existing origin preserved"
  assert_eq "audio.example.com" "$(env_val CONTROL_ALLOWED_HOSTS)" "existing allowed hosts preserved"
  assert_eq "keep-me" "$(env_val CUSTOM_SETTING)" "unknown env setting preserved"
  assert_contains "$(cat "$REPO/.env")" "# operator comment preserved" "existing env comment preserved"
  assert_eq "false" "$(env_val DISCOVERY_APPROVED)" "explicit MPRIS-only decision recorded"
  assert_eq "0" "$(env_val ENABLE_BRIDGE)" "bridge env value disabled for MPRIS-only"
  assert_eq "" "$(env_val BRIDGE_SOCKET)" "bridge socket cleared for MPRIS-only"
  assert_eq "" "$(env_val BRIDGE_TOKEN_FILE)" "bridge token path cleared for MPRIS-only"
  assert_eq "true" "$(env_val CONTROL_COOKIE_SECURE)" "secure cookie default recorded"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "WebRTC mode recorded as disabled"
  assert_eq "keep-profile-prefs" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "existing profile volume data preserved"
  assert_eq "keep-machine-id" "$(cat "$MOCK_STATE/volumes/spotify-spike-machine/machine-id")" "existing machine volume data preserved"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'volume rm|volume prune|compose .* down' "install did not delete volumes or stop unrelated stack"

  # Existing conflicting origin must never be silently overwritten.
  new_sandbox
  token_a=$(printf 'a%.0s' $(seq 1 64)); token_b=$(printf 'b%.0s' $(seq 1 64))
  cat > "$REPO/.env" <<EOF
PHASE2_VERSION=0.1.0
LIFECYCLE_TOKEN=${token_a}
CONTROL_TOKEN=${token_b}
CONTROL_ORIGIN=https://audio.example.com
CONTROL_ALLOWED_HOSTS=audio.example.com
CONTROL_PORT=18090
DISCOVERY_APPROVED=false
ENABLE_BRIDGE=0
EOF
  chmod 600 "$REPO/.env"
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access proxy --origin https://other.example.com --yes
  assert_eq 1 "$STATUS" "install refuses to overwrite existing origin"
  assert_contains "$OUT" "Refusing to overwrite existing CONTROL_ORIGIN" "origin preservation error is clear"
  assert_eq "https://audio.example.com" "$(env_val CONTROL_ORIGIN)" "existing origin unchanged after refusal"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "refused origin change did not mutate Docker"
}

test_interactive_install() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 run_cli_stdin $'y\nmpris-only\nlocal\ndisabled' install
  assert_eq 0 "$STATUS" "interactive local install succeeds"
  assert_contains "$OUT" "I have read the Spotify setup notice" "interactive prompts Spotify setup acknowledgement"
  assert_contains "$OUT" "Discovery mode" "interactive prompts discovery decision"
  assert_contains "$OUT" "Access method" "interactive prompts access decision"
  assert_contains "$OUT" "Optional WebRTC transport" "interactive prompts optional WebRTC"
  assert_eq "local" "$(env_val REMOTE_AUDIO_ACCESS_MODE)" "interactive local mode written"
  assert_eq "mpris-only" "$(env_val REMOTE_AUDIO_DISCOVERY_MODE)" "interactive MPRIS-only written"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "interactive WebRTC disabled written"

  new_sandbox
  MOCK_CONTROL_PORT=18090 run_cli_stdin $'y\nmpris-only\nlocal\nenable\n100.64.10.20\n50123' install
  assert_eq 0 "$STATUS" "interactive WebRTC-enabled install succeeds"
  assert_eq "enabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "interactive WebRTC enabled written"
  assert_eq "100.64.10.20" "$(env_val WEBRTC_BIND_IP)" "interactive WebRTC IP written"
  assert_eq "50123" "$(env_val WEBRTC_UDP_PORT)" "interactive WebRTC UDP port written"
  assert_file_exists "$REPO/.remote-audio.runtime.yaml" "interactive WebRTC generates runtime overlay"
  assert_contains "$OUT" "WebRTC: enabled" "interactive WebRTC summary shown"

  new_sandbox
  run_cli_stdin $'n' install
  assert_eq 1 "$STATUS" "interactive decline of Spotify setup aborts"
  assert_contains "$OUT" "aborted" "decline message says aborted"
  assert_file_missing "$REPO/.env" "declined install did not write env"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "declined install did not mutate Docker"

  new_sandbox
  run_cli_stdin $'y\nmpris-only\nproxy\ndisabled\nhttps://audio.example.com\naudio.example.com' install
  assert_eq 0 "$STATUS" "interactive proxy install succeeds"
  assert_eq "https://audio.example.com" "$(env_val CONTROL_ORIGIN)" "interactive proxy origin"
  assert_eq "audio.example.com" "$(env_val CONTROL_ALLOWED_HOSTS)" "interactive proxy allowed host"

  new_sandbox
  run_cli_stdin $'y\nenable\nn' install
  assert_eq 1 "$STATUS" "interactive discovery terms denial aborts"
  assert_file_missing "$REPO/.env" "denied discovery terms did not write env"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "denied discovery terms did not mutate Docker"
}

test_update_backup_and_preservation() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "baseline local install succeeds for update test"
  local lt ct
  lt=$(env_val LIFECYCLE_TOKEN); ct=$(env_val CONTROL_TOKEN)
  mkdir -p "$MOCK_STATE/volumes/spotify-spike-config" "$MOCK_STATE/volumes/spotify-spike-machine" "$MOCK_STATE/volumes/spotify-spike-data"
  printf 'marker-profile\n' > "$MOCK_STATE/volumes/spotify-spike-config/marker"
  printf 'marker-machine\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  printf 'marker-data\n' > "$MOCK_STATE/volumes/spotify-spike-data/state"
  : > "$MOCK_STATE/docker.log"

  run_cli update --version 0.2.0
  assert_eq 0 "$STATUS" "update to 0.2.0 succeeds"
  assert_eq "0.2.0" "$(env_val PHASE2_VERSION)" "update changes PHASE2_VERSION"
  assert_eq "$lt" "$(env_val LIFECYCLE_TOKEN)" "update preserves lifecycle token"
  assert_eq "$ct" "$(env_val CONTROL_TOKEN)" "update preserves control token"
  assert_eq "http://127.0.0.1:18090" "$(env_val CONTROL_ORIGIN)" "update preserves origin"
  assert_mode 600 "$REPO/.env" "update preserves .env mode"
  assert_eq "marker-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/marker")" "update preserves profile data"
  assert_eq "marker-data" "$(cat "$MOCK_STATE/volumes/spotify-spike-data/state")" "update preserves data volume"
  local count backup
  count=$(archives_count)
  assert_eq "1" "$count" "update creates default pre-update backup"
  backup=$(archive_of)
  assert_file_exists "$backup" "pre-update backup archive exists"
  assert_mode 600 "$backup" "pre-update backup archive mode 600"
  assert_mode 700 "$REPO/backups" "backup directory mode 700"
  if tar -tzf "$backup" | grep -q '^spotify-spike-config/marker$' && tar -tzf "$backup" | grep -q '^\.env$'; then
    pass "pre-update backup contains profile data and .env"
  else
    fail "pre-update backup missing expected members"
  fi
  local dlog="$MOCK_STATE/docker.log"
  assert_log_contains "$dlog" 'build -f deploy/spike/Dockerfile -t spotify-spike:dev \.' "update rebuilds base image"
  assert_log_contains "$dlog" 'build -f deploy/spicetify/Dockerfile .*spotify-spicetify:0\.2\.0' "update builds new spicetify tag"
  assert_log_contains "$dlog" 'build --target control .*remote-audio-control:0\.2\.0' "update builds new control tag"
  assert_log_contains "$dlog" 'compose -f compose\.yaml config --quiet' "update validates default compose config"
  assert_log_contains "$dlog" 'compose -f compose\.yaml up -d' "update recreates stack with default compose"
  assert_log_not_contains "$dlog" 'compose\.phase2|remote-audio\.runtime\.yaml' "update does not use obsolete or overlay compose when WebRTC disabled"
  assert_log_not_contains "$dlog" 'volume rm|volume prune|compose .* down' "update never deletes volumes or downs stack"
  assert_no_secrets_in_output "update output does not leak tokens"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  : > "$MOCK_STATE/docker.log"
  run_cli update --discovery enable
  assert_eq 1 "$STATUS" "update discovery enable requires terms flag"
  assert_contains "$OUT" "acknowledge-discovery-risk" "update discovery warning requires acknowledgement"
  assert_eq "0" "$(archives_count)" "failed update did not create backup"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build ' "failed update did not build"

  new_sandbox
  run_cli update --version 0.2.0
  assert_eq 1 "$STATUS" "update without install fails"
  assert_contains "$OUT" "run install first" "update missing install guidance"
}

test_backup_restore_safety_and_integrity() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "install succeeds for backup/restore test"
  local orig_lt orig_ct
  orig_lt=$(env_val LIFECYCLE_TOKEN); orig_ct=$(env_val CONTROL_TOKEN)
  printf 'secret-profile-data\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  printf 'machine-id-value\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  printf 'spotify-state\n' > "$MOCK_STATE/volumes/spotify-spike-data/state"
  printf 'cache-only\n' > "$MOCK_STATE/volumes/spotify-spike-cache/cachefile"
  : > "$MOCK_STATE/docker.log"

  run_cli backup
  assert_eq 0 "$STATUS" "backup succeeds"
  local archive
  archive=$(archive_of)
  assert_file_exists "$archive" "backup archive created"
  assert_file_exists "${archive}.sha256" "backup checksum created"
  assert_mode 600 "$archive" "backup archive mode 600"
  assert_mode 600 "${archive}.sha256" "backup checksum mode 600"
  assert_mode 700 "$REPO/backups" "backup dir mode 700"
  if tar -tzf "$archive" | grep -q '^spotify-spike-config/prefs$' && tar -tzf "$archive" | grep -q '^spotify-spike-machine/machine-id$' && tar -tzf "$archive" | grep -q '^spotify-spike-data/state$' && tar -tzf "$archive" | grep -q '^\.env$'; then
    pass "backup contains config/machine/data volumes and .env"
  else
    fail "backup archive missing expected members"
  fi
  if tar -tzf "$archive" | grep -q '^spotify-spike-cache/' || tar -tzf "$archive" | grep -q '^spotify-spike-shared/'; then
    fail "backup unexpectedly includes cache/shared volumes"
  else
    pass "backup excludes cache and shared volumes by default"
  fi
  assert_no_secrets_in_output "backup output does not leak tokens"

  # Mutate data and configuration; an unconfirmed restore must change nothing.
  printf 'mutated-profile\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  printf 'mutated-machine\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  sed -i "s/^CONTROL_TOKEN=.*/CONTROL_TOKEN=$(printf 'c%.0s' $(seq 1 64))/" "$REPO/.env"
  : > "$MOCK_STATE/docker.log"
  run_cli_stdin "n" restore "$archive"
  assert_eq 1 "$STATUS" "restore declines without confirmation"
  assert_contains "$OUT" "aborted" "restore refusal says aborted"
  assert_eq "mutated-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "declined restore leaves volume untouched"
  assert_eq "1" "$(archives_count)" "declined restore creates no safety backup"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose .* down|--entrypoint sh|--entrypoint tar' "declined restore does not stop or modify volumes"

  run_cli restore "$archive" --yes
  assert_eq 0 "$STATUS" "restore with --yes succeeds"
  assert_eq "secret-profile-data" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "restore recovers profile config"
  assert_eq "machine-id-value" "$(cat "$MOCK_STATE/volumes/spotify-spike-machine/machine-id")" "restore recovers machine id"
  assert_eq "spotify-state" "$(cat "$MOCK_STATE/volumes/spotify-spike-data/state")" "restore recovers data volume"
  assert_eq "$orig_lt" "$(env_val LIFECYCLE_TOKEN)" "restore recovers lifecycle token"
  assert_eq "$orig_ct" "$(env_val CONTROL_TOKEN)" "restore recovers control token"
  assert_mode 600 "$REPO/.env" "restored .env mode 600"
  assert_eq "2" "$(archives_count)" "restore creates default safety backup"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* down' "restore stops stack with compose down"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'down -v|down --volumes|volume rm' "restore never removes volumes with down -v"
  assert_contains "$OUT" "stopped" "restore default leaves stack stopped"
  assert_contains "$OUT" "safety backup" "restore output mentions safety backup"
  assert_no_secrets_in_output "restore output does not leak tokens"
  local down_line clear_line
  down_line=$(grep -n 'compose .* down' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  clear_line=$(grep -n -- '--entrypoint sh' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  if [ -n "$down_line" ] && [ -n "$clear_line" ] && [ "$down_line" -lt "$clear_line" ]; then pass "restore stops stack before modifying volumes"; else fail "restore order wrong (down=$down_line clear=$clear_line)"; fi

  # Malicious archives are rejected before any mutation.
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  local evil_dir="$SANDBOX/evil"; mkdir -p "$evil_dir"
  printf 'x\n' > "$evil_dir/safe"
  local bad="$SANDBOX/path-traversal.tar.gz"
  tar -czf "$bad" -C "$evil_dir" --transform='s|^safe$|../safe|' safe 2>/dev/null || true
  if [ -s "$bad" ]; then
    : > "$MOCK_STATE/docker.log"
    run_cli restore "$bad" --yes
    assert_eq 1 "$STATUS" "path-traversal archive rejected"
    assert_contains "$OUT" "unsafe path" "path-traversal error is explicit"
    assert_log_not_contains "$MOCK_STATE/docker.log" 'compose .* down|--entrypoint' "rejected archive does not modify stack"
    assert_eq "0" "$(archives_count)" "rejected archive creates no backup"
  else
    fail "could not construct path-traversal archive for test"
  fi

  local sym_dir="$SANDBOX/sym"; mkdir -p "$sym_dir"
  ln -s /etc/passwd "$sym_dir/link"
  cp "$REPO/.env" "$sym_dir/.env"
  local symarch="$SANDBOX/symlink.tar.gz"
  tar -czf "$symarch" -C "$sym_dir" link .env
  run_cli restore "$symarch" --yes
  assert_eq 1 "$STATUS" "symlink archive rejected"
  assert_contains "$OUT" "unsupported entry type" "symlink entry rejection explicit"

  # Wrong checksum fails before confirmation/mutation.
  local tampered="$SANDBOX/tampered.tar.gz"
  cp "$archive" "$tampered"
  printf 'deadbeef  %s\n' "$(basename "$tampered")" > "${tampered}.sha256"
  run_cli restore "$tampered" --yes
  assert_eq 1 "$STATUS" "bad checksum rejected"
  assert_contains "$OUT" "checksum verification failed" "checksum error explicit"
}

test_uninstall_safe_defaults_and_explicit_removal() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  mkdir -p "$REPO/backups"; printf 'keep-backup\n' > "$REPO/backups/keep.txt"
  : > "$MOCK_STATE/docker.log"
  run_cli_stdin "n" uninstall
  assert_eq 1 "$STATUS" "uninstall declines without confirmation"
  assert_contains "$OUT" "aborted" "uninstall refusal says aborted"
  assert_file_exists "$MOCK_STATE/running" "declined uninstall keeps stack running"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose .* down' "declined uninstall did not stop stack"

  run_cli uninstall --yes
  assert_eq 0 "$STATUS" "default uninstall succeeds with --yes"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* down' "uninstall stops stack via compose down"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'down -v|down --volumes' "uninstall never uses down -v"
  assert_file_exists "$REPO/.env" "default uninstall keeps .env"
  assert_file_exists "$REPO/backups/keep.txt" "default uninstall keeps backups"
  assert_file_exists "$MOCK_STATE/volumes/spotify-spike-config" "default uninstall keeps volumes"
  assert_file_exists "$MOCK_STATE/images/spotify-spike:dev" "default uninstall keeps images"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'volume rm|image rm' "default uninstall removes no volumes/images"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  mkdir -p "$REPO/backups"; printf 'keep-backup\n' > "$REPO/backups/keep.txt"
  : > "$MOCK_STATE/docker.log"
  run_cli uninstall --yes --remove-volumes --remove-config --remove-images
  assert_eq 0 "$STATUS" "explicit removal uninstall succeeds"
  assert_file_missing "$REPO/.env" "explicit uninstall removes .env"
  assert_file_missing "$MOCK_STATE/volumes/spotify-spike-config" "explicit uninstall removes config volume"
  assert_file_missing "$MOCK_STATE/volumes/spotify-spike-shared" "explicit uninstall removes shared volume"
  assert_file_exists "$REPO/backups/keep.txt" "explicit uninstall keeps backups"
  assert_file_missing "$MOCK_STATE/images/spotify-spike:dev" "explicit uninstall removes base image"
  assert_file_missing "$MOCK_STATE/images/spotify-spicetify:0.1.0" "explicit uninstall removes spicetify image"
  assert_file_missing "$MOCK_STATE/images/remote-audio-control:0.1.0" "explicit uninstall removes control image"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* down' "explicit uninstall stops stack first"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'down -v|down --volumes' "explicit uninstall still never uses down -v"
  local down_line rm_line
  down_line=$(grep -n 'compose .* down' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  rm_line=$(grep -n 'volume rm' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  if [ -n "$down_line" ] && [ -n "$rm_line" ] && [ "$down_line" -lt "$rm_line" ]; then pass "explicit uninstall removes volumes only after down"; else fail "uninstall order wrong (down=$down_line rm=$rm_line)"; fi

  new_sandbox
  install_tailscale
  : > "$MOCK_STATE/tailscale.log"
  run_cli uninstall --yes
  assert_eq 0 "$STATUS" "tailscale uninstall succeeds"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel|^up|serve --https.*off' "uninstall does not mutate Tailscale Serve"
  assert_file_exists "$MOCK_STATE/tailscale_serve_status" "uninstall leaves existing Serve config"
  assert_contains "$OUT" "tailscale serve --https=443 http://127.0.0.1:18090 off" "uninstall prints manual Serve disable command"
}

test_status_and_doctor() {
  new_sandbox
  run_cli status
  assert_eq 1 "$STATUS" "status without .env exits nonzero"
  assert_contains "$OUT" "not configured" "status reports unconfigured"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_tailscale
  assert_eq 0 "$STATUS" "baseline tailscale install for status/doctor"
  run_cli backup >/dev/null 2>&1 || true
  : > "$MOCK_STATE/docker.log"
  : > "$MOCK_STATE/tailscale.log"
  MOCK_CONTROL_PORT=18090 run_cli status
  assert_eq 0 "$STATUS" "status exits 0 when healthy"
  assert_contains "$OUT" "Remote Audio status" "status heading"
  assert_contains "$OUT" "MPRIS-only" "status shows discovery mode"
  assert_contains "$OUT" "Tailscale" "status shows access mode"
  assert_contains "$OUT" "Control health: OK" "status shows health OK"
  assert_no_secrets_in_output "status output does not leak tokens"

  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 0 "$STATUS" "doctor exits 0 on healthy stack"
  assert_contains "$OUT" "failures=0" "doctor reports no failures"
  assert_contains "$OUT" "PASS  .env mode 600" "doctor checks .env mode"
  assert_contains "$OUT" "PASS  tokens are distinct" "doctor checks token distinctness"
  assert_contains "$OUT" "PASS  Tailscale Serve maps HTTPS port 443" "doctor checks tailscale mapping"
  assert_no_secrets_in_output "doctor output does not leak tokens"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create|volume rm|image rm|compose .* (up|down)|docker run| run ' "doctor makes no mutating Docker calls"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel|^up' "doctor makes no mutating Tailscale calls"
  assert_log_contains "$MOCK_STATE/tailscale.log" '^serve status$' "doctor reads serve status"

  # Doctor failures: permissions and network exposure.
  chmod 644 "$REPO/.env"
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails on loose .env permissions"
  assert_contains "$OUT" ".env mode is 644" "doctor reports loose permissions"
  chmod 600 "$REPO/.env"

  MOCK_CONTROL_PORT=18090 MOCK_PUBLIC_LISTENER=1 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails on non-loopback control listener"
  assert_contains "$OUT" "non-loopback" "doctor reports non-loopback listener"

  MOCK_CONTROL_PORT=18090 MOCK_VNC_LISTENER=1 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails on noVNC listener"
  assert_contains "$OUT" "6080/noVNC" "doctor reports VNC listener"

  MOCK_CONTROL_PORT=18090 MOCK_HEALTH_FAIL=1 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails on failed health endpoint"
  assert_contains "$OUT" "did not respond" "doctor reports health endpoint failure"

  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
# Funnel on:
https://ra-host.example.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:18090
EOF
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails when Funnel is enabled"
  assert_contains "$OUT" "Funnel is enabled" "doctor reports Funnel risk"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "local install for doctor warning test"
  : > "$MOCK_STATE/docker.log"
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 0 "$STATUS" "doctor exits 0 in local mode with warning"
  assert_contains "$OUT" "local access mode" "doctor warns local mode is test-only"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create|volume rm|compose .* (up|down)' "local doctor is read-only"
}

test_webrtc_installer_and_runtime_overlay() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123 --yes
  assert_eq 0 "$STATUS" "WebRTC-enabled install succeeds"
  assert_eq "enabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "WebRTC mode enabled recorded"
  assert_eq "100.64.10.20" "$(env_val WEBRTC_BIND_IP)" "WebRTC bind IP recorded"
  assert_eq "100.64.10.20" "$(env_val WEBRTC_ADVERTISE_IP)" "WebRTC advertise IP recorded"
  assert_eq "50123" "$(env_val WEBRTC_UDP_PORT)" "WebRTC UDP port recorded"
  assert_eq "false" "$(env_val CONTROL_COOKIE_SECURE)" "local mode still disables Secure cookie with WebRTC"
  local overlay="$REPO/.remote-audio.runtime.yaml"
  assert_file_exists "$overlay" "generated runtime overlay exists only when WebRTC enabled"
  assert_mode 600 "$overlay" "runtime overlay mode 600"
  local ocontent
  ocontent=$(cat "$overlay")
  assert_contains "$ocontent" "# Generated by scripts/remote-audio" "runtime overlay marker present"
  assert_contains "$ocontent" "network_mode: host" "runtime overlay uses host networking"
  assert_contains "$ocontent" "ports: !reset []" "runtime overlay removes published ports"
  assert_contains "$ocontent" 'CONTROL_ADDR: 127.0.0.1:${CONTROL_PORT:-18090}' "runtime overlay keeps HTTP on loopback port"
  assert_contains "$ocontent" 'WEBRTC_ENABLED: "true"' "runtime overlay enables WebRTC"
  assert_contains "$ocontent" "WEBRTC_BIND_IP" "runtime overlay binds explicit IP"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml -f \.remote-audio\.runtime\.yaml config --quiet' "WebRTC install validates compose with runtime overlay"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml -f \.remote-audio\.runtime\.yaml up -d' "WebRTC install starts with runtime overlay"
  assert_contains "$OUT" "WebRTC: enabled" "install summary reports WebRTC enabled"
  assert_contains "$OUT" "HTTP remains available" "install summary preserves HTTP fallback"
  assert_no_secrets_in_output "WebRTC install output does not leak tokens"

  printf 'UNCONN 0 0 100.64.10.20:50123 0.0.0.0:*\n' > "$MOCK_STATE/webrtc_udp"
  MOCK_CONTROL_PORT=18090 run_cli status
  assert_eq 0 "$STATUS" "status succeeds with WebRTC enabled"
  assert_contains "$OUT" "WebRTC: enabled" "status reports WebRTC enabled"
  assert_contains "$OUT" "Runtime overlay: .remote-audio.runtime.yaml present" "status reports runtime overlay present"

  : > "$MOCK_STATE/docker.log"
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 0 "$STATUS" "doctor succeeds with WebRTC enabled and explicit UDP listener"
  assert_contains "$OUT" "PASS  WebRTC UDP 100.64.10.20:50123 bound to explicit tailnet IP" "doctor verifies explicit WebRTC UDP listener"
  assert_contains "$OUT" "PASS  WebRTC runtime overlay .remote-audio.runtime.yaml present" "doctor verifies runtime overlay"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create|volume rm|image rm|compose .* (up|down)|docker run| run ' "WebRTC doctor remains read-only"

  printf 'UNCONN 0 0 0.0.0.0:50123 0.0.0.0:*\n' > "$MOCK_STATE/webrtc_udp"
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 1 "$STATUS" "doctor rejects wildcard WebRTC UDP listener"
  assert_contains "$OUT" "wildcard address" "doctor explains wildcard UDP refusal"
  printf 'UNCONN 0 0 100.64.10.20:50123 0.0.0.0:*\n' > "$MOCK_STATE/webrtc_udp"

  rm -f "$overlay"
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails when enabled runtime overlay is missing"
  assert_contains "$OUT" "runtime overlay .remote-audio.runtime.yaml is missing" "doctor reports missing runtime overlay"
  MOCK_CONTROL_PORT=18090 run_cli update --version 0.2.0 --no-backup
  assert_eq 0 "$STATUS" "update regenerates overlay and preserves WebRTC when flags omitted"
  assert_eq "enabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "update preserves WebRTC enabled"
  assert_file_exists "$overlay" "update regeneration restores runtime overlay"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml -f \.remote-audio\.runtime\.yaml up -d' "update starts with preserved WebRTC overlay"

  printf 'keep-webrtc-profile\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  : > "$MOCK_STATE/docker.log"
  MOCK_CONTROL_PORT=18090 run_cli update --webrtc disabled --no-backup
  assert_eq 0 "$STATUS" "update disables WebRTC"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "update records WebRTC disabled"
  assert_file_missing "$overlay" "disabling WebRTC removes generated runtime overlay"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml up -d' "disabled WebRTC update uses base compose up"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml -f \.remote-audio\.runtime\.yaml up -d' "disabled WebRTC update does not start with runtime overlay"
  assert_file_missing "$overlay" "disabled WebRTC update leaves no runtime overlay"
  assert_eq "keep-webrtc-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "WebRTC toggle preserves profile data"
  assert_contains "$OUT" "webrtc=disabled" "update summary reports WebRTC disabled"

  # Fresh install with WebRTC disabled writes no overlay and keeps HTTP compose.
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "default install without WebRTC succeeds"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "install defaults WebRTC disabled"
  assert_file_missing "$REPO/.remote-audio.runtime.yaml" "default install creates no runtime overlay"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml up -d' "default install uses base compose"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'remote-audio\.runtime\.yaml' "default install never uses runtime overlay"

  # Uninstall --remove-config removes the generated overlay with .env.
  new_sandbox
  MOCK_CONTROL_PORT=18090 run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123 --yes
  assert_eq 0 "$STATUS" "WebRTC install for uninstall test succeeds"
  run_cli uninstall --yes --remove-config
  assert_eq 0 "$STATUS" "uninstall --remove-config succeeds with WebRTC enabled"
  assert_file_missing "$REPO/.env" "uninstall --remove-config removes .env"
  assert_file_missing "$REPO/.remote-audio.runtime.yaml" "uninstall --remove-config removes generated overlay"
}

test_webrtc_validation_failures() {
  local spec ip port
  for spec in \
    "0.0.0.0|50000" "127.0.0.1|50000" "8.8.8.8|50000" \
    "100.63.255.255|50000" "100.128.0.1|50000" "100.64.1|50000" \
    "fd7a::1|50000" "100.64.10.20|0" "100.64.10.20|65536" "100.64.10.20|abc"; do
    ip="${spec%%|*}"
    port="${spec##*|}"
    new_sandbox
    run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-ip "$ip" --webrtc-udp-port "$port" --yes
    assert_eq 1 "$STATUS" "reject invalid WebRTC ip=$ip port=$port"
    assert_file_missing "$REPO/.env" "rejected WebRTC ip=$ip port=$port did not write .env"
    assert_file_missing "$REPO/.remote-audio.runtime.yaml" "rejected WebRTC ip=$ip port=$port did not create overlay"
    assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create|up -d' "rejected WebRTC ip=$ip port=$port did not mutate Docker"
  done

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-udp-port 50000 --yes
  assert_eq 1 "$STATUS" "WebRTC enable requires explicit IP"
  assert_contains "$OUT" "--webrtc-ip" "missing WebRTC IP error mentions flag"
  assert_file_missing "$REPO/.env" "missing WebRTC IP did not write .env"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-ip 100.64.10.20 --yes
  assert_eq 1 "$STATUS" "WebRTC enable requires explicit UDP port"
  assert_contains "$OUT" "--webrtc-udp-port" "missing WebRTC UDP port error mentions flag"
  assert_file_missing "$REPO/.env" "missing WebRTC UDP port did not write .env"

  new_sandbox
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc disabled --webrtc-ip 100.64.10.20 --webrtc-udp-port 50000 --yes
  assert_eq 1 "$STATUS" "WebRTC IP/UDP flags rejected while disabled"
  assert_contains "$OUT" "require --webrtc enable" "disabled WebRTC flags error is explicit"
  assert_file_missing "$REPO/.env" "disabled WebRTC flags did not write .env"

  new_sandbox
  printf 'foreign-overlay-content\n' > "$REPO/.remote-audio.runtime.yaml"
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-ip 100.64.10.20 --webrtc-udp-port 50000 --yes
  assert_eq 1 "$STATUS" "unrecognized runtime overlay path is refused"
  assert_contains "$OUT" "unrecognized file" "foreign overlay refusal is explicit"
  assert_contains "$(cat "$REPO/.remote-audio.runtime.yaml")" "foreign-overlay-content" "foreign overlay is not modified"
  assert_file_missing "$REPO/.env" "foreign overlay refusal did not write .env"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create|up -d' "foreign overlay refusal did not mutate Docker"
}

test_legacy_env_migration_and_restore_overlay() {
  new_sandbox
  local ta tb
  ta=$(printf 'a%.0s' $(seq 1 64))
  tb=$(printf 'b%.0s' $(seq 1 64))
  local v
  for v in spotify-spike-shared spotify-spike-machine spotify-spike-cache spotify-spike-config spotify-spike-data; do mkdir -p "$MOCK_STATE/volumes/$v"; done
  cat > "$REPO/.env" <<EOF
# legacy phased installer env without new optional keys
PHASE2_VERSION=0.1.0
LIFECYCLE_TOKEN=${ta}
CONTROL_TOKEN=${tb}
CONTROL_ORIGIN=https://audio.example.com
CONTROL_ALLOWED_HOSTS=audio.example.com
CONTROL_PORT=18090
DISCOVERY_APPROVED=true
ENABLE_BRIDGE=1
REMOTE_AUDIO_ACCESS_MODE=proxy
REMOTE_AUDIO_DISCOVERY_MODE=discovery
EOF
  chmod 600 "$REPO/.env"
  : > "$MOCK_STATE/docker.log"
  run_cli update --no-backup
  assert_eq 0 "$STATUS" "legacy discovery-enabled .env migrates on update"
  assert_eq "$ta" "$(env_val LIFECYCLE_TOKEN)" "legacy migration preserves lifecycle token"
  assert_eq "$tb" "$(env_val CONTROL_TOKEN)" "legacy migration preserves control token"
  assert_eq "/run/audiocontrol/bridge.sock" "$(env_val BRIDGE_SOCKET)" "legacy discovery gets explicit bridge socket"
  assert_eq "/run/audiocontrol/bridge.token" "$(env_val BRIDGE_TOKEN_FILE)" "legacy discovery gets explicit bridge token path"
  assert_eq "true" "$(env_val DISCOVERY_APPROVED)" "legacy discovery approval preserved"
  assert_eq "1" "$(env_val ENABLE_BRIDGE)" "legacy bridge enabled value preserved"
  assert_eq "true" "$(env_val CONTROL_COOKIE_SECURE)" "legacy non-local env gets secure cookie default key"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "legacy env defaults WebRTC disabled"
  assert_file_missing "$REPO/.remote-audio.runtime.yaml" "legacy env migration creates no WebRTC overlay"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml config --quiet' "legacy env validates with default compose"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml up -d' "legacy env recreates with default compose"

  new_sandbox
  for v in spotify-spike-shared spotify-spike-machine spotify-spike-cache spotify-spike-config spotify-spike-data; do mkdir -p "$MOCK_STATE/volumes/$v"; done
  cat > "$REPO/.env" <<EOF
PHASE2_VERSION=0.1.0
LIFECYCLE_TOKEN=${ta}
CONTROL_TOKEN=${tb}
CONTROL_ORIGIN=http://127.0.0.1:18090
CONTROL_ALLOWED_HOSTS=127.0.0.1:18090
CONTROL_PORT=18090
DISCOVERY_APPROVED=false
ENABLE_BRIDGE=0
REMOTE_AUDIO_ACCESS_MODE=local
REMOTE_AUDIO_DISCOVERY_MODE=mpris-only
EOF
  chmod 600 "$REPO/.env"
  run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --yes
  assert_eq 0 "$STATUS" "legacy local .env remains compatible with install"
  assert_eq "false" "$(env_val CONTROL_COOKIE_SECURE)" "legacy local env gets cookie-secure false"
  assert_eq "$ta" "$(env_val LIFECYCLE_TOKEN)" "legacy local install preserves tokens"
  assert_eq "disabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "legacy local install defaults WebRTC disabled"

  # Backup of a WebRTC-enabled install restores .env and regenerates the overlay.
  new_sandbox
  MOCK_CONTROL_PORT=18090 run_cli install --non-interactive --acknowledge-spotify-setup --discovery mpris-only --access local --webrtc enable --webrtc-ip 100.64.10.20 --webrtc-udp-port 50123 --yes
  assert_eq 0 "$STATUS" "WebRTC install for restore test succeeds"
  printf 'restored-webrtc-profile\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  run_cli backup >/dev/null
  assert_eq 0 "$STATUS" "WebRTC-enabled backup succeeds"
  local archive
  archive=$(archive_of)
  assert_file_exists "$archive" "WebRTC-enabled backup archive exists"
  run_cli update --webrtc disabled --no-backup >/dev/null
  assert_eq 0 "$STATUS" "temporary WebRTC disable succeeds"
  assert_file_missing "$REPO/.remote-audio.runtime.yaml" "temporary disable removes overlay"
  : > "$MOCK_STATE/docker.log"
  run_cli restore "$archive" --yes --start
  assert_eq 0 "$STATUS" "restore of WebRTC-enabled backup succeeds"
  assert_eq "enabled" "$(env_val REMOTE_AUDIO_WEBRTC_MODE)" "restore recovers WebRTC mode"
  assert_file_exists "$REPO/.remote-audio.runtime.yaml" "restore regenerates runtime overlay from archived .env"
  assert_eq "restored-webrtc-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "restore recovers profile data"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose -f compose\.yaml -f \.remote-audio\.runtime\.yaml up -d' "restore --start uses regenerated WebRTC overlay"
}

test_compose_files_match_migration_goal() {
  # Static checks against the real repository files (no Docker calls).
  local root="$ROOT"
  assert_file_exists "$root/compose.yaml" "default compose file exists"
  assert_file_exists "$root/compose.dev.yaml" "development compose file exists"
  local obsolete
  for obsolete in compose.phase2.yaml compose.phase2.mpris-only.yaml compose.phase2.local.yaml compose.spike.yaml compose.prod.yaml compose.control.yaml compose.webrtc.yaml; do
    assert_file_missing "$root/$obsolete" "obsolete compose file removed: $obsolete"
  done
  assert_contains "$(cat "$root/compose.yaml")" "name: audio-share-phase2" "default compose preserves project name"
  assert_contains "$(cat "$root/compose.yaml")" '127.0.0.1:${CONTROL_PORT:-18090}:8090' "default control port remains loopback-only"
  assert_contains "$(cat "$root/compose.yaml")" 'spotify-spike-config:/home/spike/.config/spotify' "default profile config volume mount preserved"
  assert_contains "$(cat "$root/compose.yaml")" 'stop_grace_period: 45s' "spike stop grace preserved in default stack"
  assert_not_contains "$(cat "$root/compose.yaml")" 'network_mode: host' "default compose never enables host networking"
  assert_contains "$(cat "$root/compose.yaml")" 'ENABLE_BRIDGE: ${ENABLE_BRIDGE:-0}' "default compose MPRIS-only bridge default"
  assert_contains "$(cat "$root/compose.yaml")" 'BRIDGE_SOCKET: ${BRIDGE_SOCKET:-}' "default compose bridge socket blank by default"
  assert_contains "$(cat "$root/compose.yaml")" 'DISCOVERY_APPROVED: ${DISCOVERY_APPROVED:-false}' "default compose discovery not approved by default"
  assert_contains "$(cat "$root/compose.yaml")" 'WEBRTC_ENABLED: "false"' "default compose WebRTC disabled"
  assert_contains "$(cat "$root/compose.yaml")" 'CONTROL_COOKIE_SECURE: ${CONTROL_COOKIE_SECURE:-true}' "default compose secure cookies default"
  assert_contains "$(cat "$root/compose.dev.yaml")" "name: audio-share-dev" "development project is isolated"
  assert_not_contains "$(cat "$root/compose.dev.yaml")" "external: true" "development owns its volumes"
  assert_contains "$(cat "$root/compose.dev.yaml")" 'target: control' "development compose builds control image"
  assert_contains "$(cat "$root/compose.dev.yaml")" 'BASE_IMAGE: spotify-spike:dev' "development compose builds Spicetify image from pinned base"
  assert_contains "$(cat "$root/compose.dev.yaml")" '127.0.0.1:${DEV_CONTROL_PORT:-18091}:8090' "development compose remains loopback-only"
  assert_contains "$(cat "$root/compose.dev.yaml")" 'CONTROL_COOKIE_SECURE: "false"' "development compose disables Secure cookie for localhost only"
  assert_not_contains "$(cat "$root/compose.dev.yaml")" 'network_mode: host' "development compose never enables host networking"
  assert_file_exists "$root/tests/cli/remote-audio-test.sh" "CLI test suite present"
}

test_tailscale_serve_status_failures_and_strict_parsing() {
  new_sandbox
  MOCK_TAILSCALE_SERVE_STATUS_FAIL=1 install_tailscale
  assert_eq 1 "$STATUS" "failed tailscale serve status aborts install"
  assert_contains "$OUT" "Could not read Tailscale Serve status" "serve status failure is reported"
  assert_contains "$OUT" "Nothing was changed" "serve status failure promises no changes"
  assert_file_missing "$REPO/.env" "serve status failure did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "serve status failure did not modify Serve"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "serve status failure did not mutate Docker"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
tailscale serve status: unrecognized new format
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "unknown Serve output aborts install"
  assert_contains "$OUT" "not recognized" "unknown Serve output error explicit"
  assert_file_missing "$REPO/.env" "unknown Serve output did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "unknown Serve output did not modify Serve"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "unknown Serve output did not mutate Docker"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
https://ra-host.example.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:18090
unexpected extra line
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "Serve output with unknown extra line is not treated as same"
  assert_contains "$OUT" "not recognized" "mixed unknown Serve output error explicit"
  assert_file_missing "$REPO/.env" "mixed unknown Serve output did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "mixed unknown Serve output did not modify Serve"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
https://ra-host.example.ts.net (tailnet only)
|-- tcp 22
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "non-web Serve mapping on selected port is refused"
  assert_contains "$OUT" "already has a mapping" "non-web mapping refusal is explicit"
  assert_file_missing "$REPO/.env" "non-web mapping did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "non-web mapping did not modify Serve"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
tcp://ra-host.example.ts.net:443
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "non-web Serve header is not treated as none"
  assert_contains "$OUT" "not recognized" "non-web header refusal is explicit"
  assert_file_missing "$REPO/.env" "non-web header did not write env"

  new_sandbox
  cat > "$MOCK_STATE/tailscale_serve_status" <<'EOF'
https://ra-host.example.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:18090/extra
EOF
  install_tailscale
  assert_eq 1 "$STATUS" "root target with path suffix is not treated as same"
  assert_contains "$OUT" "already has a mapping" "path suffix conflict is explicit"
  assert_file_missing "$REPO/.env" "path suffix conflict did not write env"
  assert_log_not_contains "$MOCK_STATE/tailscale.log" 'serve --bg|serve reset|funnel' "path suffix conflict did not modify Serve"
  assert_log_not_contains "$MOCK_STATE/docker.log" '(^| )build |volume create| up -d' "path suffix conflict did not mutate Docker"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_tailscale
  assert_eq 0 "$STATUS" "baseline tailscale install for unknown status checks"
  printf 'unrecognized serve status output\n' > "$MOCK_STATE/tailscale_serve_status"
  MOCK_CONTROL_PORT=18090 run_cli doctor
  assert_eq 1 "$STATUS" "doctor fails on unknown Serve status"
  assert_contains "$OUT" "not recognized" "doctor reports unknown Serve status"
  MOCK_CONTROL_PORT=18090 run_cli status
  assert_eq 1 "$STATUS" "status fails on unknown Serve status"
  assert_contains "$OUT" "not recognized" "status reports unknown Serve output"
}

test_tailscale_large_status_json() {
  new_sandbox
  {
    printf '{"Version":"1.88.1","BackendState":"Running","Self":{"HostName":"ra-host","DNSName":"ra-host.example.ts.net."},"Peer":{'
    local i sep=""
    for i in $(seq 1 4000); do
      printf '%s"peer-%s":{"HostName":"peer-%s","DNSName":"peer-%s.example.ts.net.","Online":true}' "$sep" "$i" "$i" "$i"
      sep=","
    done
    printf '}}\n'
  } > "$MOCK_STATE/tailscale_status.json"
  install_tailscale
  assert_eq 0 "$STATUS" "large tailnet status --json works under pipefail"
  assert_eq "https://ra-host.example.ts.net" "$(env_val CONTROL_ORIGIN)" "large tailnet MagicDNS parsed"
  assert_not_contains "$OUT" "Broken pipe" "large tailnet does not emit broken pipe errors"
}

test_backup_validation_paths_and_roundtrip() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "install succeeds for backup directory test"
  local existing_dir="$SANDBOX/user-backups"
  mkdir -p "$existing_dir"
  chmod 755 "$existing_dir"
  printf 'keep\n' > "$existing_dir/keep.txt"
  run_cli backup --backup-dir "$existing_dir"
  assert_eq 0 "$STATUS" "backup into preexisting directory succeeds"
  assert_mode 755 "$existing_dir" "preexisting backup directory mode is preserved"
  assert_file_exists "$existing_dir/keep.txt" "preexisting backup directory contents preserved"
  assert_contains "$OUT" "leaving its permissions unchanged" "preexisting directory mode warning shown"
  local archive
  archive=$(find "$existing_dir" -maxdepth 1 -name 'remote-audio-*.tar.gz' | head -n1)
  assert_file_exists "$archive" "archive created in preexisting directory"
  assert_mode 600 "$archive" "archive in preexisting directory mode 600"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  printf 'rel-profile\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  printf 'rel-machine\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  printf 'rel-data\n' > "$MOCK_STATE/volumes/spotify-spike-data/state"
  : > "$MOCK_STATE/docker.log"
  run_cli backup --backup-dir relative-backups
  assert_eq 0 "$STATUS" "backup with relative backup dir succeeds"
  local rel_archive
  rel_archive=$(find "$REPO/relative-backups" -maxdepth 1 -name 'remote-audio-*.tar.gz' 2>/dev/null | head -n1)
  assert_file_exists "$rel_archive" "relative backup dir resolves under repository"
  assert_log_contains "$MOCK_STATE/docker.log" '-v /[^ ]*:/backup-env:ro' "backup bind mount uses absolute staging path"
  assert_log_not_contains "$MOCK_STATE/docker.log" '-v relative-backups' "backup bind mount does not use relative path"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* pause' "backup pauses running stack before tar"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* unpause' "backup unpauses stack after tar"
  local pause_line tar_line unpause_line
  pause_line=$(grep -n 'compose .* pause' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  tar_line=$(grep -n 'run --rm .*--entrypoint tar' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  unpause_line=$(grep -n 'compose .* unpause' "$MOCK_STATE/docker.log" | head -n1 | cut -d: -f1)
  if [ -n "$pause_line" ] && [ -n "$tar_line" ] && [ -n "$unpause_line" ] && [ "$pause_line" -lt "$tar_line" ] && [ "$tar_line" -lt "$unpause_line" ]; then
    pass "backup pause/tar/unpause order"
  else
    fail "backup pause/tar/unpause order wrong (pause=$pause_line tar=$tar_line unpause=$unpause_line)"
  fi
  assert_file_missing "$MOCK_STATE/paused" "stack is not left paused after backup"

  printf 'mutated\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  : > "$MOCK_STATE/docker.log"
  run_cli restore "relative-backups/$(basename "$rel_archive")" --yes --backup-dir relative-safety
  assert_eq 0 "$STATUS" "restore with relative archive path succeeds"
  assert_eq "rel-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "relative archive restore recovers profile"
  assert_log_contains "$MOCK_STATE/docker.log" '-v /[^ ]*:/restore-input\.tar\.gz:ro' "restore archive bind mount is absolute"
  assert_log_not_contains "$MOCK_STATE/docker.log" '-v relative-' "restore bind mounts do not use relative paths"
  assert_file_exists "$REPO/relative-safety" "relative restore safety backup dir created"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  local cfg="$MOCK_STATE/volumes/spotify-spike-config"
  mkdir -p "$cfg/nested dir"
  printf 'regular-target\n' > "$cfg/target.txt"
  printf 'nested-file\n' > "$cfg/nested dir/file name.txt"
  ln -s target.txt "$cfg/link-file"
  ln -s "nested dir" "$cfg/link-dir"
  ln "$cfg/target.txt" "$cfg/hard-link.txt"
  printf 'machine\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  printf 'data\n' > "$MOCK_STATE/volumes/spotify-spike-data/state"
  : > "$MOCK_STATE/docker.log"
  run_cli backup
  assert_eq 1 "$STATUS" "backup rejects symbolic links even to existing files"
  assert_eq "0" "$(archives_count)" "no linked files published"
  assert_file_missing "$MOCK_STATE/paused" "link rejection resumes the stack"
  rm -f "$cfg/link-file" "$cfg/link-dir"
  ln -s "$REPO/.env" "$cfg/external-secret"
  run_cli backup
  assert_eq 1 "$STATUS" "backup cannot copy outside secrets into the profile"
  assert_eq "0" "$(archives_count)" "no archive containing outside secrets"
  rm -f "$cfg/external-secret"
  run_cli backup
  assert_eq 0 "$STATUS" "backup with hardlinks succeeds"
  local link_archive
  link_archive=$(archive_of)
  assert_file_exists "$link_archive" "hardlink backup archive exists"
  if tar -tvzf "$link_archive" | awk 'NR == 1 { ok=1 } { if (substr($0,1,1) != "-" && substr($0,1,1) != "d") ok=0 } END { exit (ok ? 0 : 1) }'; then
    pass "generated archive contains only regular files and directories"
  else
    fail "generated archive still contains symlink/hardlink entries"
  fi
  local extract_dir="$SANDBOX/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$link_archive" -C "$extract_dir"
  assert_eq "regular-target" "$(cat "$extract_dir/spotify-spike-config/hard-link.txt")" "hardlink dereferenced in backup"
  printf 'changed\n' > "$cfg/target.txt"
  run_cli restore "$link_archive" --yes
  assert_eq 0 "$STATUS" "restore of dereferenced backup succeeds"
  assert_eq "regular-target" "$(cat "$cfg/target.txt")" "round-trip restored regular file"
  assert_eq "regular-target" "$(cat "$cfg/hard-link.txt")" "round-trip restored hardlink as regular file"
  assert_eq "nested-file" "$(cat "$cfg/nested dir/file name.txt")" "round-trip restored nested file with spaces"

  if command -v mkfifo >/dev/null 2>&1; then
    new_sandbox
    MOCK_CONTROL_PORT=18090 install_local
    mkfifo "$MOCK_STATE/volumes/spotify-spike-config/pipe"
    run_cli backup
    assert_eq 1 "$STATUS" "backup rejects archive containing a FIFO"
    assert_contains "$OUT" "restore-safety validation" "FIFO backup validation error is explicit"
    assert_contains "$OUT" "no archive was written" "FIFO backup says no archive written"
    assert_eq "0" "$(archives_count)" "FIFO backup leaves no archive"
    assert_file_missing "$MOCK_STATE/paused" "failed backup does not leave stack paused"
  fi

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  ln -s does-not-exist "$MOCK_STATE/volumes/spotify-spike-config/dangling"
  run_cli backup
  assert_eq 1 "$STATUS" "backup with dangling symlink fails safely"
  assert_contains "$OUT" "no archive was written" "dangling symlink backup has remediation"
  assert_eq "0" "$(archives_count)" "dangling symlink backup leaves no archive"
  assert_file_missing "$MOCK_STATE/paused" "dangling symlink failure unpauses stack"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* unpause' "dangling symlink failure attempts unpause"
}

test_restore_empty_start_and_partial_safety() {
  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "baseline install succeeds for restore fixture"
  printf 'fixture-profile\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  mkdir -p "$MOCK_STATE/volumes/spotify-spike-config/nested"
  printf 'nested-data\n' > "$MOCK_STATE/volumes/spotify-spike-config/nested/file"
  printf 'fixture-machine\n' > "$MOCK_STATE/volumes/spotify-spike-machine/machine-id"
  printf 'fixture-data\n' > "$MOCK_STATE/volumes/spotify-spike-data/state"
  run_cli backup
  assert_eq 0 "$STATUS" "fixture backup succeeds"
  local fixture_archive
  fixture_archive=$(archive_of)
  assert_file_exists "$fixture_archive" "fixture archive exists"

  new_sandbox
  assert_eq "0" "$(archives_count)" "fresh restore sandbox has no backups"
  run_cli restore "$fixture_archive" --yes --start
  assert_eq 0 "$STATUS" "restore --start on empty system succeeds"
  assert_eq "fixture-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "empty-system restore recovers profile"
  assert_eq "nested-data" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/nested/file")" "empty-system restore recovers nested file"
  assert_eq "fixture-machine" "$(cat "$MOCK_STATE/volumes/spotify-spike-machine/machine-id")" "empty-system restore recovers machine id"
  assert_eq "fixture-data" "$(cat "$MOCK_STATE/volumes/spotify-spike-data/state")" "empty-system restore recovers data"
  assert_file_exists "$REPO/.env" "empty-system restore installs .env"
  assert_mode 600 "$REPO/.env" "empty-system restored .env mode 600"
  local v
  for v in spotify-spike-shared spotify-spike-cache spotify-spike-config spotify-spike-machine spotify-spike-data; do
    assert_file_exists "$MOCK_STATE/volumes/$v" "empty-system restore --start ensures volume $v"
  done
  assert_file_exists "$MOCK_STATE/running" "empty-system restore --start starts stack"
  assert_log_contains "$MOCK_STATE/docker.log" 'volume create spotify-spike-shared' "restore --start creates missing shared volume"
  assert_log_contains "$MOCK_STATE/docker.log" 'volume create spotify-spike-cache' "restore --start creates missing cache volume"
  assert_log_contains "$MOCK_STATE/docker.log" 'compose .* up -d' "restore --start runs compose up"
  assert_eq "0" "$(archives_count)" "empty-system restore creates no safety backup"

  new_sandbox
  MOCK_CONTROL_PORT=18090 install_local
  assert_eq 0 "$STATUS" "partial fixture baseline install succeeds"
  printf 'partial-keep\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  local partial_env_before
  partial_env_before=$(cat "$REPO/.env")
  rm -rf "$MOCK_STATE/volumes/spotify-spike-machine"
  : > "$MOCK_STATE/docker.log"
  run_cli restore "$fixture_archive" --yes
  assert_eq 1 "$STATUS" "restore refuses partial existing data without safety backup"
  assert_contains "$OUT" "refusing restore" "partial restore refusal is explicit"
  assert_contains "$OUT" "safety backup" "partial restore refusal mentions safety backup"
  assert_eq "partial-keep" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "partial restore refusal leaves profile data untouched"
  assert_eq "$partial_env_before" "$(cat "$REPO/.env")" "partial restore refusal leaves .env untouched"
  assert_file_missing "$MOCK_STATE/volumes/spotify-spike-machine" "partial restore refusal does not create volumes"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose .* down|--entrypoint sh|--entrypoint tar' "partial restore refusal does not mutate stack or volumes"
  assert_eq "0" "$(archives_count)" "partial restore refusal creates no safety backup"

  run_cli restore "$fixture_archive" --yes --no-safety-backup
  assert_eq 0 "$STATUS" "explicit --no-safety-backup permits partial restore"
  assert_eq "fixture-profile" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "explicit opt-out restores profile"
  assert_file_exists "$MOCK_STATE/volumes/spotify-spike-machine/machine-id" "explicit opt-out restores machine volume"
  assert_contains "$OUT" "Skipping safety backup" "explicit opt-out warns about skipped safety backup"

  new_sandbox
  mkdir -p "$MOCK_STATE/volumes/spotify-spike-config"
  printf 'orphan-data\n' > "$MOCK_STATE/volumes/spotify-spike-config/prefs"
  : > "$MOCK_STATE/docker.log"
  run_cli restore "$fixture_archive" --yes
  assert_eq 1 "$STATUS" "restore refuses target data without .env and safety backup"
  assert_contains "$OUT" "refusing restore" "missing .env partial refusal explicit"
  assert_eq "orphan-data" "$(cat "$MOCK_STATE/volumes/spotify-spike-config/prefs")" "missing .env partial refusal leaves data untouched"
  assert_log_not_contains "$MOCK_STATE/docker.log" 'compose .* down|--entrypoint sh|--entrypoint tar' "missing .env partial refusal does not mutate stack"
}

write_mocks

for t in \
  test_help_and_preflight_refusals \
  test_tailscale_install_and_privacy \
  test_tailscale_conflicts_and_auth_guidance \
  test_tailscale_serve_status_failures_and_strict_parsing \
  test_tailscale_large_status_json \
  test_proxy_local_and_discovery_modes \
  test_preserve_existing_config_and_data \
  test_interactive_install \
  test_update_backup_and_preservation \
  test_backup_restore_safety_and_integrity \
  test_backup_validation_paths_and_roundtrip \
  test_restore_empty_start_and_partial_safety \
  test_uninstall_safe_defaults_and_explicit_removal \
  test_status_and_doctor \
  test_webrtc_installer_and_runtime_overlay \
  test_webrtc_validation_failures \
  test_legacy_env_migration_and_restore_overlay \
  test_compose_files_match_migration_goal
do
  printf '\n-- %s --\n' "$t"
  "$t"
done

printf '\nResult: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]

#!/usr/bin/env bash
# Run the local control-service reliability soak on an isolated loopback port.
#
# Docker is required; Go is not. The harness always uses the mock provider,
# synthetic audio and its own container/port. It never touches 8090/6080.
#
# Usage:
#   tests/soak/run-soak.sh                 # 3-minute smoke
#   tests/soak/run-soak.sh --soak          # 24-hour, four-listener run
#   tests/soak/run-soak.sh --duration 5m --listeners 4
#
# Environment variables understood by soak.js can also be set directly.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../.." && pwd)"
export SOAK_MODE="${SOAK_MODE:-smoke}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --smoke) export SOAK_MODE=smoke ;;
    --soak) export SOAK_MODE=soak ;;
    --duration) shift; export SOAK_DURATION="${1:?--duration needs a value}" ;;
    --interval) shift; export SOAK_INTERVAL="${1:?--interval needs a value}" ;;
    --listeners) shift; export SOAK_LISTENERS="${1:?--listeners needs a value}" ;;
    --image) shift; export SOAK_IMAGE="${1:?--image needs a value}" ;;
    --port) shift; export SOAK_PORT="${1:?--port needs a value}" ;;
    --results-dir) shift; export SOAK_RESULTS_DIR="${1:?--results-dir needs a value}" ;;
    --rebuild) export SOAK_REBUILD=true ;;
    --skip-build) export SOAK_SKIP_BUILD=true ;;
    --keep) export SOAK_KEEP=true ;;
    -h|--help)
      sed -n '2,16p' "$0"
      exit 0
      ;;
    *)
      printf 'unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift
done

if ! command -v node >/dev/null 2>&1; then
  printf 'Node.js 18+ is required on the host (Docker alone is not enough for the driver).\n' >&2
  exit 3
fi
if ! command -v docker >/dev/null 2>&1; then
  printf 'Docker is not on PATH. Start the Docker daemon and retry.\n' >&2
  exit 3
fi

cd "$repo_root"
exec node tests/soak/soak.js

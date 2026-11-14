#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TAG="ppgw-clash-party:latest"
PLATFORMS=""
PUSH=0
NO_CACHE=0

detect_host_platform() {
  case "$(uname -m)" in
    x86_64|amd64)
      echo "linux/amd64"
      ;;
    aarch64|arm64)
      echo "linux/arm64"
      ;;
    *)
      echo "linux/amd64"
      ;;
  esac
}

usage() {
  cat <<'EOF'
Usage: scripts/build-docker.sh [OPTIONS]

Build the unprivileged PPGW x Clash Party Docker Proxy Edition image.

Options:
  -t, --tag <IMAGE:TAG>       Image tag (default: ppgw-clash-party:latest)
      --platform <PLATFORMS>  Target platform(s), e.g. linux/amd64 or linux/amd64,linux/arm64
      --push                  Push multi-arch image via docker buildx (defaults platforms to linux/amd64,linux/arm64)
      --no-cache              Pass --no-cache to docker build
  -h, --help                  Show this help message

Examples:
  ./scripts/build-docker.sh
  ./scripts/build-docker.sh -t ghcr.io/myorg/ppgw-clash-party:v0.1.0 --push
  ./scripts/build-docker.sh --platform linux/arm64 -t ppgw-clash-party:arm64
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -t|--tag)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires an argument" >&2
        exit 1
      fi
      TAG="$2"
      shift 2
      ;;
    --tag=*)
      TAG="${1#*=}"
      shift
      ;;
    --platform)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires an argument" >&2
        exit 1
      fi
      PLATFORMS="$2"
      shift 2
      ;;
    --platform=*)
      PLATFORMS="${1#*=}"
      shift
      ;;
    --push)
      PUSH=1
      shift
      ;;
    --no-cache)
      NO_CACHE=1
      shift
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

HOST_PLATFORM="$(detect_host_platform)"
if [[ -z "${PLATFORMS}" ]]; then
  if [[ "${PUSH}" -eq 1 ]]; then
    PLATFORMS="linux/amd64,linux/arm64"
  else
    PLATFORMS="${HOST_PLATFORM}"
  fi
fi

EXTRA_ARGS=()
if [[ "${NO_CACHE}" -eq 1 ]]; then
  EXTRA_ARGS+=("--no-cache")
fi

if [[ "${PUSH}" -eq 1 || "${PLATFORMS}" == *","* || "${PLATFORMS}" != "${HOST_PLATFORM}" ]]; then
  OUTPUT_FLAG="--load"
  if [[ "${PUSH}" -eq 1 ]]; then
    OUTPUT_FLAG="--push"
  elif [[ "${PLATFORMS}" == *","* ]]; then
    echo "error: multi-platform build (${PLATFORMS}) requires --push (docker --load only supports a single platform)" >&2
    exit 1
  fi
  echo ">>> docker buildx build --platform ${PLATFORMS} -t ${TAG} ${OUTPUT_FLAG}"
  docker buildx build \
    --platform "${PLATFORMS}" \
    -t "${TAG}" \
    "${OUTPUT_FLAG}" \
    "${EXTRA_ARGS[@]}" \
    "${REPO_ROOT}"
else
  echo ">>> docker build -t ${TAG} (${PLATFORMS})"
  docker build \
    -t "${TAG}" \
    "${EXTRA_ARGS[@]}" \
    "${REPO_ROOT}"
fi


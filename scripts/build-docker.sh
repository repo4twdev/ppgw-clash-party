#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TAG="ppgw-clash-party:latest"
PLATFORMS=""
PUSH=0
NO_CACHE=0
NO_TESSERA=0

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
  --no-tessera            Skip bundling tessera-client into the Docker image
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
    --no-tessera)
      NO_TESSERA=1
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

STAGED_TESSERA_BIN_DIR="${REPO_ROOT}/docker/tessera-bin"
cleanup_staged_tessera() {
  rm -f "${STAGED_TESSERA_BIN_DIR}/tessera-client-"*
}
trap cleanup_staged_tessera EXIT
cleanup_staged_tessera

RESOLVED_TESSERA_SRC="${TESSERA_SRC:-}"
if [[ "${NO_TESSERA}" -eq 0 && -z "${RESOLVED_TESSERA_SRC}" ]]; then
  if [[ -f "${REPO_ROOT}/../tessera/go.mod" ]]; then
    RESOLVED_TESSERA_SRC="${REPO_ROOT}/../tessera"
  elif [[ -f "/tmp/tessera/go.mod" ]]; then
    RESOLVED_TESSERA_SRC="/tmp/tessera"
  fi
fi

if [[ "${NO_TESSERA}" -eq 0 && -n "${RESOLVED_TESSERA_SRC}" && -f "${RESOLVED_TESSERA_SRC}/go.mod" ]]; then
  mkdir -p "${STAGED_TESSERA_BIN_DIR}"
  IFS=',' read -r -a PLATFORM_LIST <<<"${PLATFORMS}"
  TARGET_ARCHES=""
  for plat in "${PLATFORM_LIST[@]}"; do
    case "${plat}" in
      linux/amd64) TARGET_ARCHES="${TARGET_ARCHES} amd64" ;;
      linux/arm64) TARGET_ARCHES="${TARGET_ARCHES} arm64" ;;
    esac
  done
  TARGET_ARCHES="$(echo "${TARGET_ARCHES}" | xargs)"
  if [[ -n "${TARGET_ARCHES}" ]]; then
    echo ">>> Building tessera-client (${TARGET_ARCHES}) from ${RESOLVED_TESSERA_SRC}..."
    docker run --rm \
      -v "${RESOLVED_TESSERA_SRC}:/src" \
      -v "${STAGED_TESSERA_BIN_DIR}:/out" \
      -v ppgw-go-pkg:/go/pkg/mod \
      -e CGO_ENABLED=0 \
      -e GOOS=linux \
      -e GOPROXY="${GOPROXY:-https://goproxy.cn,https://proxy.golang.org,direct}" \
      -e HOST_UID="$(id -u)" \
      -e HOST_GID="$(id -g)" \
      -e TARGET_ARCHES="${TARGET_ARCHES}" \
      -w /src \
      golang:1.27-alpine \
      /bin/sh -euc '
        for attempt in 1 2 3; do
          go mod download && break
          sleep 2
        done
        for arch in ${TARGET_ARCHES}; do
          GOARCH="${arch}" go build -trimpath -ldflags="-s -w" -o "/out/tessera-client-${arch}" ./cmd/tessera-client
          chmod 0755 "/out/tessera-client-${arch}"
          chown "${HOST_UID}:${HOST_GID}" "/out/tessera-client-${arch}"
        done
      '
  fi
fi

export DOCKER_BUILDKIT=1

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


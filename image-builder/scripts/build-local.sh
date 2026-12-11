#!/usr/bin/env bash
# PPGW x Clash Party — Fast Incremental Local Docker Builder
# Supports two build targets via --edition <kiosk|web>:
#   - kiosk (default): HDMI Kiosk GUI (X11/Openbox/Electron) + :80 Web Console + tty1 Console TUI
#   - web            : Pure-Node :80 Web Console + HDMI tty1 NIC/Appliance TUI (no Electron/Chromium/X11)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BUILDER_DIR}/.." && pwd)"

CACHE_DIR="${CACHE_DIR:-${BUILDER_DIR}/.cache}"
STAMP_DIR="${CACHE_DIR}/stamps"
OUT_DIR="${OUT_DIR:-${BUILDER_DIR}/dist}"
VERSION="${VERSION:-0.1.0}"
EDITION="${EDITION:-kiosk}"
ARCH="${ARCH:-amd64}"
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

FAST_MODE=0
FORCE_REBUILD=0
RUN_TESTS=0
FORMAT_ARGS=()

usage() {
  cat <<'EOF'
Usage: build-local.sh [OPTIONS]

Options:
  -e, --edition <kiosk|hdmi|web>  Appliance edition to build:
                                    kiosk/hdmi : HDMI GUI Kiosk (Electron) + Web UI (default)
                                    web        : Pure-Node Web UI + HDMI tty1 Console TUI (no Electron/X11)
  --web, --headless               Shorthand for --edition web
  --kiosk, --hdmi                 Shorthand for --edition kiosk
  -a, --arch <amd64|arm64>        Target CPU architecture (default: amd64)
  -f, --format, --formats <LIST>  Image format(s) to build: vhdx, qcow2, vmdk, img.gz, iso, upd, all
                                  (Default: ${FORMATS:-all})
  --iso                           Shorthand for --format iso
  --fast                          Dev speed mode: Cargo thin-LTO, zstd level 6 SquashFS, skip tsc
  --test                          Run Rust unit tests during Rust build
  --force                         Force rebuild of Rust, Clash Party, and Rootfs ignoring cache stamps
  --clean-cache                   Remove local .cache and Docker build cache volumes, then exit
  -h, --help                      Show this help message

Examples:
  ./image-builder/scripts/build-local.sh --edition web -f vhdx   # Slim Web-Only + HDMI TUI .vhdx
  ./image-builder/scripts/build-local.sh --edition web -f iso    # Slim Web-Only Installer .iso
  ./image-builder/scripts/build-local.sh --edition hdmi -f iso   # HDMI Kiosk + Web Installer .iso
  ./image-builder/scripts/build-local.sh -f vhdx                 # Full Kiosk + Web .vhdx
  ./image-builder/scripts/build-local.sh --fast -f qcow2         # Fast incremental KVM/PVE .qcow2
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -v|--version)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires a version argument" >&2
        exit 1
      fi
      VERSION="${2#v}"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      VERSION="${VERSION#v}"
      shift
      ;;
    -e|--edition)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires an edition argument (kiosk, hdmi, or web)" >&2
        exit 1
      fi
      EDITION="$(tr '[:upper:]' '[:lower:]' <<<"$2")"
      shift 2
      ;;
    --edition=*)
      EDITION="$(tr '[:upper:]' '[:lower:]' <<<"${1#*=}")"
      shift
      ;;
    --web|--headless)
      EDITION="web"
      shift
      ;;
    --kiosk|--hdmi)
      EDITION="kiosk"
      shift
      ;;
    -a|--arch)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires an architecture argument (amd64 or arm64)" >&2
        exit 1
      fi
      ARCH="$(tr '[:upper:]' '[:lower:]' <<<"$2")"
      shift 2
      ;;
    --arch=*)
      ARCH="$(tr '[:upper:]' '[:lower:]' <<<"${1#*=}")"
      shift
      ;;
    --iso)
      FORMAT_ARGS+=("--format" "iso")
      shift
      ;;
    --fast)
      FAST_MODE=1
      shift
      ;;
    --test)
      RUN_TESTS=1
      shift
      ;;
    --force)
      FORCE_REBUILD=1
      shift
      ;;
    --clean-cache)
      echo "Cleaning ${CACHE_DIR} and Docker build cache volumes..."
      rm -rf "${CACHE_DIR}"
      docker volume rm ppgw-cargo-registry ppgw-cargo-git ppgw-cargo-target ppgw-pnpm-store ppgw-electron-cache 2>/dev/null || true
      echo "Done."
      exit 0
      ;;
    -f|--format|--formats)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires a format argument" >&2
        exit 1
      fi
      FORMAT_ARGS+=("--format" "$2")
      shift 2
      ;;
    --format=*|--formats=*)
      FORMAT_ARGS+=("$1")
      shift
      ;;
    *)
      FORMAT_ARGS+=("$1")
      shift
      ;;
  esac
done

[[ "${EDITION}" == "hdmi" ]] && EDITION="kiosk"
if [[ "${EDITION}" != "kiosk" && "${EDITION}" != "web" ]]; then
  echo "error: unsupported edition '${EDITION}' (supported: kiosk, hdmi, web)" >&2
  exit 1
fi

case "${ARCH}" in
  amd64|x86_64|x64)
    ARCH="amd64"
    NPM_ARCH="x64"
    RUST_TARGET=""
    ;;
  arm64|aarch64)
    ARCH="arm64"
    NPM_ARCH="arm64"
    RUST_TARGET="aarch64-unknown-linux-gnu"
    ;;
  *)
    echo "error: unsupported arch '${ARCH}' (supported: amd64, arm64)" >&2
    exit 1
    ;;
esac

mkdir -p "${STAMP_DIR}" "${OUT_DIR}"
echo "==> Target Edition: ${EDITION} (Arch: ${ARCH})"

compute_tree_hash() {
  (
    cd "${REPO_ROOT}"
    find "$@" -type f -print0 2>/dev/null \
      | LC_ALL=C sort -z \
      | xargs -0 sha256sum \
      | sha256sum \
      | awk '{print $1}'
  )
}

# 1. Ensure Docker builder images exist (only rebuilt when Dockerfile changes)
BUILDER_DF_HASH="$(sha256sum "${BUILDER_DIR}/Dockerfile.builder" | awk '{print $1}')"
if ! docker image inspect ppgw-appliance-builder >/dev/null 2>&1 \
  || [[ ! -f "${STAMP_DIR}/builder-image.sha256" ]] \
  || [[ "$(cat "${STAMP_DIR}/builder-image.sha256")" != "${BUILDER_DF_HASH}" ]]; then
  echo "==> [Docker] Building ppgw-appliance-builder image..."
  docker build -t ppgw-appliance-builder -f "${BUILDER_DIR}/Dockerfile.builder" "${BUILDER_DIR}"
  echo "${BUILDER_DF_HASH}" > "${STAMP_DIR}/builder-image.sha256"
fi

# 2. Incremental Rust build (sniffbox & sb-agent)
RUST_HASH="$(printf '%s\n' "${ARCH}" && compute_tree_hash sniffbox/Cargo.toml sniffbox/Cargo.lock sniffbox/build.sh sniffbox/crates)"
if [[ "${FORCE_REBUILD}" -eq 0 \
  && -x "${REPO_ROOT}/sniffbox/target/release/sniffbox" \
  && -x "${REPO_ROOT}/sniffbox/target/release/sb-agent" \
  && -f "${STAMP_DIR}/rust-${ARCH}.sha256" \
  && "$(cat "${STAMP_DIR}/rust-${ARCH}.sha256")" == "${RUST_HASH}" ]]; then
  echo "==> [Rust] Unchanged (${RUST_HASH:0:12}), skipping sniffbox & sb-agent compile."
else
  echo "==> [Rust] Building sniffbox & sb-agent for ${ARCH} (incremental cache enabled)..."
  if ! docker image inspect ppgw-rust-builder >/dev/null 2>&1; then
    docker build -t ppgw-rust-builder - <<'EOF'
FROM rust:1-bookworm
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake ninja-build clang libclang-dev protobuf-compiler pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
EOF
  fi

  docker run --rm \
    -v "${REPO_ROOT}:/workspace" \
    -v ppgw-cargo-registry:/usr/local/cargo/registry \
    -v ppgw-cargo-git:/usr/local/cargo/git \
    -v ppgw-cargo-target:/cargo-target \
    -e CARGO_TARGET_DIR=/cargo-target \
    -e ARCH="${ARCH}" \
    -e RUST_TARGET="${RUST_TARGET}" \
    -e FAST_MODE="${FAST_MODE}" \
    -e RUN_TESTS="${RUN_TESTS}" \
    -e HOST_UID="${HOST_UID}" \
    -e HOST_GID="${HOST_GID}" \
    -w /workspace/sniffbox \
    ppgw-rust-builder \
    /bin/bash -euc '
      git config --global --add safe.directory /workspace
      if ! rustc -vV >/dev/null 2>&1; then
        FALLBACK_TC="$(rustup toolchain list | awk "NR==1{print \$1}" | sed "s/ (default)//")"
        if [[ -n "${FALLBACK_TC}" ]]; then
          export RUSTUP_TOOLCHAIN="${FALLBACK_TC}"
        fi
      fi
      if [[ "${FAST_MODE}" == "1" ]]; then
        export CARGO_PROFILE_RELEASE_LTO=thin
        export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
      fi
      if [[ "${RUN_TESTS}" == "1" ]]; then
        cargo test -p sb-dns -p sb-ppgw -p sb-web -p sb-agent
      fi
      TARGET_ARGS=()
      OUT_SUBDIR="release"
      if [[ -n "${RUST_TARGET}" && "${RUST_TARGET}" != "x86_64-unknown-linux-gnu" ]]; then
        rustup target add "${RUST_TARGET}"
        if [[ "${RUST_TARGET}" == "aarch64-unknown-linux-gnu" ]] && ! command -v aarch64-linux-gnu-gcc >/dev/null 2>&1; then
          apt-get update && apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu g++-aarch64-linux-gnu libc6-dev-arm64-cross
        fi
        export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
        export CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc
        TARGET_ARGS=(--target "${RUST_TARGET}")
        OUT_SUBDIR="${RUST_TARGET}/release"
      fi
      cargo build --release "${TARGET_ARGS[@]}" --bin sniffbox --bin sb-agent
      mkdir -p /workspace/sniffbox/target/release
      cp -f "/cargo-target/${OUT_SUBDIR}/sniffbox" /workspace/sniffbox/target/release/sniffbox
      cp -f "/cargo-target/${OUT_SUBDIR}/sb-agent" /workspace/sniffbox/target/release/sb-agent
      if [[ -z "${RUST_TARGET}" ]]; then
        strip /workspace/sniffbox/target/release/sniffbox /workspace/sniffbox/target/release/sb-agent
      elif command -v aarch64-linux-gnu-strip >/dev/null 2>&1; then
        aarch64-linux-gnu-strip /workspace/sniffbox/target/release/sniffbox /workspace/sniffbox/target/release/sb-agent
      fi
      chmod 0755 /workspace/sniffbox/target/release/sniffbox /workspace/sniffbox/target/release/sb-agent
      chown -R "${HOST_UID}:${HOST_GID}" /workspace/sniffbox/target
    '
  echo "${RUST_HASH}" > "${STAMP_DIR}/rust-${ARCH}.sha256"
fi

# 2b. Optional incremental TESSERA client build (auto-detects TESSERA_SRC, ../tessera, or /tmp/tessera)
TESSERA_HASH="none"
RESOLVED_TESSERA_SRC="${TESSERA_SRC:-}"
if [[ -z "${RESOLVED_TESSERA_SRC}" ]]; then
  if [[ -f "${REPO_ROOT}/../tessera/go.mod" ]]; then
    RESOLVED_TESSERA_SRC="${REPO_ROOT}/../tessera"
  elif [[ -f "/tmp/tessera/go.mod" ]]; then
    RESOLVED_TESSERA_SRC="/tmp/tessera"
  fi
fi

if [[ -n "${RESOLVED_TESSERA_SRC}" && -f "${RESOLVED_TESSERA_SRC}/go.mod" ]]; then
  mkdir -p "${CACHE_DIR}/downloads"
  TESSERA_OUT="${CACHE_DIR}/downloads/tessera-client-${ARCH}"
  TESSERA_HASH="$(
    printf '%s\n' "${ARCH}"
    cd "${RESOLVED_TESSERA_SRC}"
    find go.mod go.sum cmd pkg internal -type f -print0 2>/dev/null \
      | LC_ALL=C sort -z \
      | xargs -0 sha256sum \
      | sha256sum \
      | awk '{print $1}'
  )"
  if [[ "${FORCE_REBUILD}" -eq 0 \
    && -x "${TESSERA_OUT}" \
    && -f "${STAMP_DIR}/tessera-${ARCH}.sha256" \
    && "$(cat "${STAMP_DIR}/tessera-${ARCH}.sha256")" == "${TESSERA_HASH}" ]]; then
    echo "==> [TESSERA] Unchanged (${TESSERA_HASH:0:12}), skipping tessera-client compile."
  else
    echo "==> [TESSERA] Building tessera-client (${ARCH}) from ${RESOLVED_TESSERA_SRC}..."
    docker run --rm \
      -v "${RESOLVED_TESSERA_SRC}:/src" \
      -v "${CACHE_DIR}/downloads:/out" \
      -v ppgw-go-pkg:/go/pkg/mod \
      -e CGO_ENABLED=0 \
      -e GOOS=linux \
      -e GOARCH="${ARCH}" \
      -e GOPROXY="${GOPROXY:-https://goproxy.cn,https://proxy.golang.org,direct}" \
      -e HOST_UID="${HOST_UID}" \
      -e HOST_GID="${HOST_GID}" \
      -w /src \
      golang:1.27-alpine \
      /bin/sh -euc '
        for attempt in 1 2 3; do
          go mod download && break
          sleep 2
        done
        go build -trimpath -ldflags="-s -w" -o "/out/tessera-client-${GOARCH}" ./cmd/tessera-client
        chmod 0755 "/out/tessera-client-${GOARCH}"
        chown "${HOST_UID}:${HOST_GID}" "/out/tessera-client-${GOARCH}"
      '
    echo "${TESSERA_HASH}" > "${STAMP_DIR}/tessera-${ARCH}.sha256"
  fi
fi

# 3. Incremental Clash Party Linux build (kiosk Electron bundle OR web pure-Node bundle)
CLASH_DEPS_HASH="$(compute_tree_hash clash-party/package.json clash-party/pnpm-lock.yaml)"
CLASH_HASH="$(printf '%s\n' "${ARCH}" && compute_tree_hash \
  clash-party/package.json \
  clash-party/pnpm-lock.yaml \
  clash-party/electron.vite.config.ts \
  clash-party/electron-builder.yml \
  clash-party/scripts/prepare.mjs \
  clash-party/src)"

if [[ "${EDITION}" == "web" ]]; then
  if [[ "${FORCE_REBUILD}" -eq 0 \
    && -x "${REPO_ROOT}/clash-party/dist/linux-web/node" \
    && -f "${REPO_ROOT}/clash-party/dist/linux-web/out/main/headless-server.cjs" \
    && -x "${REPO_ROOT}/clash-party/dist/linux-web/resources/sidecar/mihomo" \
    && ! -L "${REPO_ROOT}/clash-party/dist/linux-web/resources/sidecar/mihomo" \
    && -x "${REPO_ROOT}/clash-party/dist/linux-web/resources/sidecar/mihomo-smart" \
    && ! -L "${REPO_ROOT}/clash-party/dist/linux-web/resources/sidecar/mihomo-smart" \
    && -f "${REPO_ROOT}/clash-party/dist/linux-web/resources/files/sub-store.bundle.js" \
    && -f "${REPO_ROOT}/clash-party/dist/linux-web/resources/files/sub-store-frontend/index.html" \
    && -f "${STAMP_DIR}/clash-web-${ARCH}.sha256" \
    && "$(cat "${STAMP_DIR}/clash-web-${ARCH}.sha256")" == "${CLASH_HASH}" ]]; then
    echo "==> [Clash Party Web] Unchanged (${CLASH_HASH:0:12}), skipping pure-Node Web bundle."
  else
    echo "==> [Clash Party Web] Building pure-Node Web Gateway bundle (${ARCH}, no Electron/Chromium)..."
    PREV_DEPS_HASH=""
    [[ -f "${STAMP_DIR}/clash-deps.sha256" ]] && PREV_DEPS_HASH="$(cat "${STAMP_DIR}/clash-deps.sha256")"

    docker run --rm \
      -v "${REPO_ROOT}:/workspace" \
      -v ppgw-pnpm-store:/pnpm-store \
      -v ppgw-electron-cache:/root/.cache \
      -e npm_config_arch="${NPM_ARCH}" \
      -e npm_config_target_arch="${NPM_ARCH}" \
      -e NPM_ARCH="${NPM_ARCH}" \
      -e FAST_MODE="${FAST_MODE}" \
      -e CLASH_DEPS_HASH="${CLASH_DEPS_HASH}" \
      -e PREV_DEPS_HASH="${PREV_DEPS_HASH}" \
      -e HOST_UID="${HOST_UID}" \
      -e HOST_GID="${HOST_GID}" \
      -w /workspace/clash-party \
      node:24-bookworm \
      /bin/bash -euc '
        git config --global --add safe.directory /workspace
        corepack enable && corepack prepare pnpm@11.8.0 --activate || npm install -g pnpm
        pnpm config set store-dir /pnpm-store

        if [[ ! -d node_modules || "${CLASH_DEPS_HASH}" != "${PREV_DEPS_HASH}" ]]; then
          pnpm install --ignore-scripts --no-frozen-lockfile
        fi

        if [[ ! -x extra/sidecar/mihomo || ! -x extra/sidecar/mihomo-smart || ! -f extra/files/Model.bin ]]; then
          node scripts/prepare.mjs "--${NPM_ARCH}"
        elif [[ ! -f extra/files/sub-store.bundle.js || ! -f extra/files/sub-store-frontend/index.html ]]; then
          node scripts/prepare.mjs --substore-only "--${NPM_ARCH}"
        fi

        if [[ "${FAST_MODE}" != "1" ]]; then
          pnpm run typecheck
        fi

        PPGW_WEB_ONLY=true npx electron-vite build

        rm -rf dist/linux-web
        mkdir -p dist/linux-web/out dist/linux-web/resources/sidecar dist/linux-web/resources/files
        cp -f /usr/local/bin/node dist/linux-web/node
        strip dist/linux-web/node || true
        chmod 0755 dist/linux-web/node
        cp -r out/main dist/linux-web/out/main
        cp -r out/renderer dist/linux-web/out/renderer
        cp -f extra/sidecar/mihomo dist/linux-web/resources/sidecar/mihomo
        cp -f extra/sidecar/mihomo-smart dist/linux-web/resources/sidecar/mihomo-smart
        chmod 0755 dist/linux-web/resources/sidecar/mihomo dist/linux-web/resources/sidecar/mihomo-smart
        cp -r extra/files/. dist/linux-web/resources/files/
        chown -R "${HOST_UID}:${HOST_GID}" node_modules extra out dist 2>/dev/null || true
      '
    echo "${CLASH_DEPS_HASH}" > "${STAMP_DIR}/clash-deps.sha256"
    echo "${CLASH_HASH}" > "${STAMP_DIR}/clash-web-${ARCH}.sha256"
  fi
else
  if [[ "${FORCE_REBUILD}" -eq 0 \
    && -x "${REPO_ROOT}/clash-party/dist/linux-unpacked/mihomo-party" \
    && -x "${REPO_ROOT}/clash-party/dist/linux-unpacked/resources/sidecar/mihomo" \
    && ! -L "${REPO_ROOT}/clash-party/dist/linux-unpacked/resources/sidecar/mihomo" \
    && -x "${REPO_ROOT}/clash-party/dist/linux-unpacked/resources/sidecar/mihomo-smart" \
    && ! -L "${REPO_ROOT}/clash-party/dist/linux-unpacked/resources/sidecar/mihomo-smart" \
    && -f "${REPO_ROOT}/clash-party/dist/linux-unpacked/resources/files/sub-store.bundle.js" \
    && -f "${REPO_ROOT}/clash-party/dist/linux-unpacked/resources/files/sub-store-frontend/index.html" \
    && -f "${STAMP_DIR}/clash-${ARCH}.sha256" \
    && "$(cat "${STAMP_DIR}/clash-${ARCH}.sha256")" == "${CLASH_HASH}" ]]; then
    echo "==> [Clash Party Kiosk] Unchanged (${CLASH_HASH:0:12}), skipping Electron bundle."
  else
    echo "==> [Clash Party Kiosk] Building Linux ${ARCH} Electron app bundle (incremental cache enabled)..."
    PREV_DEPS_HASH=""
    [[ -f "${STAMP_DIR}/clash-deps.sha256" ]] && PREV_DEPS_HASH="$(cat "${STAMP_DIR}/clash-deps.sha256")"

    docker run --rm \
      -v "${REPO_ROOT}:/workspace" \
      -v ppgw-pnpm-store:/pnpm-store \
      -v ppgw-electron-cache:/root/.cache \
      -e npm_config_arch="${NPM_ARCH}" \
      -e npm_config_target_arch="${NPM_ARCH}" \
      -e NPM_ARCH="${NPM_ARCH}" \
      -e FAST_MODE="${FAST_MODE}" \
      -e CLASH_DEPS_HASH="${CLASH_DEPS_HASH}" \
      -e PREV_DEPS_HASH="${PREV_DEPS_HASH}" \
      -e HOST_UID="${HOST_UID}" \
      -e HOST_GID="${HOST_GID}" \
      -w /workspace/clash-party \
      node:24-bookworm \
      /bin/bash -euc '
        git config --global --add safe.directory /workspace
        corepack enable && corepack prepare pnpm@11.8.0 --activate || npm install -g pnpm
        pnpm config set store-dir /pnpm-store

        if [[ ! -d node_modules || "${CLASH_DEPS_HASH}" != "${PREV_DEPS_HASH}" ]]; then
          pnpm install --ignore-scripts --no-frozen-lockfile
        fi
        if [[ ! -f node_modules/electron/path.txt ]]; then
          pnpm run ensure:electron
        fi

        if [[ ! -x extra/sidecar/mihomo || ! -x extra/sidecar/mihomo-smart || ! -f extra/files/Model.bin ]]; then
          node scripts/prepare.mjs "--${NPM_ARCH}"
        elif [[ ! -f extra/files/sub-store.bundle.js || ! -f extra/files/sub-store-frontend/index.html ]]; then
          node scripts/prepare.mjs --substore-only "--${NPM_ARCH}"
        fi

        if [[ "${FAST_MODE}" != "1" ]]; then
          pnpm run typecheck
        fi

        npx electron-vite build
        npx electron-builder --linux dir "--${NPM_ARCH}" --publish never -c.npmRebuild=false
        chmod +x dist/linux-unpacked/mihomo-party dist/linux-unpacked/clash-party 2>/dev/null || true
        chmod +x dist/linux-unpacked/resources/sidecar/mihomo* 2>/dev/null || true
        chown -R "${HOST_UID}:${HOST_GID}" node_modules extra out dist 2>/dev/null || true
      '
    echo "${CLASH_DEPS_HASH}" > "${STAMP_DIR}/clash-deps.sha256"
    echo "${CLASH_HASH}" > "${STAMP_DIR}/clash-${ARCH}.sha256"
  fi
fi

# 4. Incremental Rootfs SquashFS + Multi/Single Format Disk Packaging
OVERLAY_HASH="$(compute_tree_hash sniffbox/webroot image-builder/overlay image-builder/scripts/build-rootfs.sh)"
ROOTFS_COMBINED_HASH="$(printf '%s\n%s\n%s\n%s\n%s\n%s\n' "${EDITION}" "${ARCH}" "${RUST_HASH}" "${TESSERA_HASH}" "${CLASH_HASH}" "${OVERLAY_HASH}" | sha256sum | awk '{print $1}')"

if [[ "${EDITION}" == "web" ]]; then
  SQFS_FILE="${OUT_DIR}/rootfs-web.squashfs"
  VMLINUZ_FILE="${OUT_DIR}/vmlinuz-web"
  INITRD_FILE="${OUT_DIR}/initrd-web.img"
  ROOTFS_STAMP="${STAMP_DIR}/rootfs-web-${ARCH}.sha256"
else
  SQFS_FILE="${OUT_DIR}/rootfs.squashfs"
  VMLINUZ_FILE="${OUT_DIR}/vmlinuz"
  INITRD_FILE="${OUT_DIR}/initrd.img"
  ROOTFS_STAMP="${STAMP_DIR}/rootfs-${ARCH}.sha256"
fi

SKIP_ROOTFS=0
if [[ "${FORCE_REBUILD}" -eq 0 \
  && -f "${SQFS_FILE}" \
  && -f "${VMLINUZ_FILE}" \
  && -f "${INITRD_FILE}" \
  && -f "${ROOTFS_STAMP}" \
  && "$(cat "${ROOTFS_STAMP}")" == "${ROOTFS_COMBINED_HASH}" ]]; then
  SKIP_ROOTFS=1
  echo "==> [Rootfs:${EDITION}] Unchanged (${ROOTFS_COMBINED_HASH:0:12}), reusing ${SQFS_FILE##*/} & ${INITRD_FILE##*/}."
fi

SQFS_LVL=12
[[ "${FAST_MODE}" -eq 1 ]] && SQFS_LVL=6

REQUIRE_TESSERA_FLAG=0
[[ "${TESSERA_HASH}" != "none" ]] && REQUIRE_TESSERA_FLAG=1

docker run --rm --privileged \
  -v /dev:/dev \
  -v "${REPO_ROOT}:/workspace" \
  -e VERSION="${VERSION}" \
  -e EDITION="${EDITION}" \
  -e ARCH="${ARCH}" \
  -e FORMATS="${FORMATS:-all}" \
  -e FAST_MODE="${FAST_MODE}" \
  -e WORK_DIR=/tmp/ppgw-rootfs-work \
  -e USE_CACHE=1 \
  -e SQUASHFS_LEVEL="${SQFS_LVL}" \
  -e SKIP_ROOTFS="${SKIP_ROOTFS}" \
  -e REQUIRE_TESSERA="${REQUIRE_TESSERA_FLAG}" \
  -e HOST_UID="${HOST_UID}" \
  -e HOST_GID="${HOST_GID}" \
  -w /workspace \
  ppgw-appliance-builder \
  /bin/bash -euc '
    if [[ "${SKIP_ROOTFS}" != "1" ]]; then
      ./image-builder/scripts/build-rootfs.sh --edition "${EDITION}" --arch "${ARCH}"
    fi
    ./image-builder/scripts/build-images.sh --edition "${EDITION}" "$@"
    chown -R "${HOST_UID}:${HOST_GID}" /workspace/image-builder/dist /workspace/image-builder/.cache 2>/dev/null || true
  ' -- "${FORMAT_ARGS[@]}"

echo "${ROOTFS_COMBINED_HASH}" > "${ROOTFS_STAMP}"

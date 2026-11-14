#!/usr/bin/env bash
# PPGW x Clash Party — Lossless .upd Firmware Upgrade Bundle Generator
# Format consumed by sb-agent::stage_upgrade (/v1/upgrade):
#   PPGWUPD1\n
#   <sha256_hex> <version>\n
#   <raw SquashFS rootfs bytes (magic 'hsqs')>
set -euo pipefail

SQUASHFS_PATH="${1:-dist/rootfs.squashfs}"
VERSION="${2:-0.1.0}"
ARCH="${ARCH:-amd64}"
OUT_UPD="${3:-dist/ppgw-clash-party-${VERSION}-${ARCH}.upd}"

if [[ ! -f "${SQUASHFS_PATH}" ]]; then
  echo "error: SquashFS image not found at ${SQUASHFS_PATH}" >&2
  exit 1
fi

MAGIC_HEX="$(head -c 4 "${SQUASHFS_PATH}" | od -An -tx1 | tr -d ' \n')"
if [[ "${MAGIC_HEX}" != "68737173" ]]; then
  echo "error: ${SQUASHFS_PATH} does not start with SquashFS 'hsqs' magic (got ${MAGIC_HEX})" >&2
  exit 1
fi

SHA256="$(sha256sum "${SQUASHFS_PATH}" | awk '{print $1}')"
mkdir -p "$(dirname "${OUT_UPD}")"

{
  printf "PPGWUPD1\n"
  printf "%s %s\n" "${SHA256}" "${VERSION}"
  cat "${SQUASHFS_PATH}"
} > "${OUT_UPD}"

sha256sum "${OUT_UPD}" > "${OUT_UPD}.sha256"
echo "Generated lossless upgrade bundle: ${OUT_UPD} (rootfs sha256=${SHA256}, version=${VERSION})"

#!/usr/bin/env bash
# PPGW x Clash Party — Self-Contained Bootable System Installer (.iso) Generator
# Produces a hybrid BIOS (i386-pc) + UEFI (x86_64-efi) + Ventoy-compatible ISO
# containing vmlinuz, initrd + installer TUI overlay, and disk.img.gz.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALLER_DIR="${BUILDER_DIR}/installer"

usage() {
  cat <<'EOF'
Usage: build-iso.sh <edition> <version> <vmlinuz> <initrd> <source_img_or_gz> <out_iso> [raw_bytes]

Arguments:
  edition           web or kiosk
  version           Release version string (e.g. 0.1.0)
  vmlinuz           Path to kernel vmlinuz
  initrd            Path to base initrd.img
  source_img_or_gz  Path to raw .img or pre-compressed .img.gz
  out_iso           Destination .iso file path
  raw_bytes         Optional uncompressed raw image size in bytes
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" || $# -lt 6 ]]; then
  usage
  exit $([[ "${1:-}" == "-h" || "${1:-}" == "--help" ]] && echo 0 || echo 1)
fi

EDITION="$(tr '[:upper:]' '[:lower:]' <<<"$1")"
VERSION="$2"
VMLINUZ="$3"
INITRD="$4"
SOURCE_IMG="$5"
OUT_ISO="$6"
RAW_BYTES="${7:-}"

if [[ "${EDITION}" == "hdmi" ]]; then
  EDITION="kiosk"
fi
if [[ "${EDITION}" != "web" && "${EDITION}" != "kiosk" ]]; then
  echo "error: unsupported edition '${EDITION}' (supported: web, kiosk)" >&2
  exit 1
fi

for req in "${VMLINUZ}" "${INITRD}" "${SOURCE_IMG}" \
  "${INSTALLER_DIR}/initramfs-boot-script" "${INSTALLER_DIR}/ppgw-installer-tui"; do
  if [[ ! -f "${req}" ]]; then
    echo "error: required file not found: ${req}" >&2
    exit 1
  fi
done

for tool in grub-mkrescue xorriso cpio; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "error: required build tool not installed: ${tool}" >&2
    exit 1
  fi
done

WORK_ISO="$(mktemp -d)"
cleanup() {
  rm -rf "${WORK_ISO}"
}
trap cleanup EXIT

ISO_ROOT="${WORK_ISO}/iso"
OVL_ROOT="${WORK_ISO}/ovl"
mkdir -p "${ISO_ROOT}/boot/grub" "${ISO_ROOT}/ppgw-installer" "${OVL_ROOT}/scripts" "${OVL_ROOT}/usr/bin"
chmod 0755 "${OVL_ROOT}/scripts" "${OVL_ROOT}/usr" "${OVL_ROOT}/usr/bin"

if [[ "${SOURCE_IMG}" == *.gz ]]; then
  ln "${SOURCE_IMG}" "${ISO_ROOT}/ppgw-installer/disk.img.gz" 2>/dev/null \
    || cp -f "${SOURCE_IMG}" "${ISO_ROOT}/ppgw-installer/disk.img.gz"
  if [[ -z "${RAW_BYTES}" ]]; then
    RAW_BYTES="$(gzip -dc "${SOURCE_IMG}" | wc -c | tr -d '[:space:]')"
  fi
else
  if [[ -z "${RAW_BYTES}" ]]; then
    RAW_BYTES="$(stat -c '%s' "${SOURCE_IMG}")"
  fi
  GZIP_LEVEL=6
  [[ "${FAST_MODE:-0}" == "1" ]] && GZIP_LEVEL=1
  gzip -c -"${GZIP_LEVEL}" "${SOURCE_IMG}" > "${ISO_ROOT}/ppgw-installer/disk.img.gz"
fi

GZ_BYTES="$(stat -c '%s' "${ISO_ROOT}/ppgw-installer/disk.img.gz")"
GZ_SHA256="$(sha256sum "${ISO_ROOT}/ppgw-installer/disk.img.gz" | awk '{print $1}')"
BUILD_ID="${GZ_SHA256:0:16}"

cat > "${ISO_ROOT}/ppgw-installer/manifest.env" <<EOF
PPGW_EDITION="${EDITION}"
PPGW_VERSION="${VERSION}"
PPGW_BUILD_ID="${BUILD_ID}"
PPGW_IMAGE_FILE="disk.img.gz"
PPGW_IMAGE_RAW_BYTES="${RAW_BYTES}"
PPGW_IMAGE_GZ_BYTES="${GZ_BYTES}"
PPGW_IMAGE_GZ_SHA256="${GZ_SHA256}"
EOF

# Stage ONLY the two installer files in the appended CPIO overlay (never overwrite usrmerge bin/sbin symlinks)
install -m 0755 "${INSTALLER_DIR}/initramfs-boot-script" "${OVL_ROOT}/scripts/ppgw-installer"
install -m 0755 "${INSTALLER_DIR}/ppgw-installer-tui" "${OVL_ROOT}/usr/bin/ppgw-installer-tui"
(
  cd "${OVL_ROOT}"
  find . -mindepth 1 -printf '%P\n' | LC_ALL=C sort | cpio -o -H newc -R 0:0 --quiet | gzip -n -6
) > "${WORK_ISO}/installer.cpio.gz"

cp -f "${VMLINUZ}" "${ISO_ROOT}/boot/vmlinuz"
cat "${INITRD}" "${WORK_ISO}/installer.cpio.gz" > "${ISO_ROOT}/boot/initrd.img"

if [[ "${EDITION}" == "web" ]]; then
  EDITION_LABEL="Web Gateway"
  VOLID="PPGW_INSTALL_WEB"
else
  EDITION_LABEL="HDMI Kiosk + Web Gateway"
  VOLID="PPGW_INSTALL_KIOSK"
fi

cat > "${ISO_ROOT}/boot/grub/grub.cfg" <<EOF
set default=0
set timeout=5

function load_video {
    if [ "\${grub_platform}" = "efi" ]; then
        insmod efi_gop
        insmod efi_uga
    else
        insmod vbe
        insmod vga
        insmod video_bochs
        insmod video_cirrus
    fi
    if [ x\$feature_all_video_module = xy ]; then
        insmod all_video
    fi
}

load_video
set gfxmode=auto
set gfxpayload=keep
insmod gfxterm
if loadfont /boot/grub/fonts/unicode.pf2 ; then
    terminal_output gfxterm
fi

menuentry "Install PPGW x Clash Party (${EDITION_LABEL}) v${VERSION} [Interactive]" {
    set gfxpayload=keep
    echo "Loading PPGW installer..."
    linux /boot/vmlinuz boot=ppgw-installer ppgw_build_id=${BUILD_ID} net.ifnames=0 biosdevname=0 modprobe.blacklist=floppy quiet
    initrd /boot/initrd.img
}

menuentry "Install PPGW x Clash Party (${EDITION_LABEL}) v${VERSION} [Auto-Install Single Disk]" {
    set gfxpayload=keep
    echo "Loading PPGW installer..."
    linux /boot/vmlinuz boot=ppgw-installer ppgw_build_id=${BUILD_ID} ppgw_auto=1 net.ifnames=0 biosdevname=0 modprobe.blacklist=floppy quiet
    initrd /boot/initrd.img
}

menuentry "Install PPGW x Clash Party (${EDITION_LABEL}) v${VERSION} [Serial Console ttyS0 115200]" {
    set gfxpayload=keep
    echo "Loading PPGW installer..."
    linux /boot/vmlinuz boot=ppgw-installer ppgw_build_id=${BUILD_ID} net.ifnames=0 biosdevname=0 modprobe.blacklist=floppy console=tty0 console=ttyS0,115200n8
    initrd /boot/initrd.img
}

menuentry "Boot Installed PPGW System from Local Disk" {
    search --no-floppy --label --set=hdroot PPGW_SYSTEM
    if [ -n "\${hdroot}" ]; then
        configfile (\$hdroot)/boot/grub/grub.cfg
    else
        echo "PPGW_SYSTEM partition not found on any local disk."
        sleep 3
    fi
}
EOF

mkdir -p "$(dirname "${OUT_ISO}")"
rm -f "${OUT_ISO}"
grub-mkrescue -o "${OUT_ISO}" "${ISO_ROOT}" -- -volid "${VOLID}"
echo "Generated bootable installer ISO: ${OUT_ISO} (volid=${VOLID}, build_id=${BUILD_ID})"

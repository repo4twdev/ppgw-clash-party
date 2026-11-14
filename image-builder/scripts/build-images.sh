#!/usr/bin/env bash
# PPGW x Clash Party — Multi-Format Disk Image Builder
# Supports EDITION=kiosk (ppgw-clash-party-<ver>-amd64.*) and EDITION=web (ppgw-clash-party-web-<ver>-amd64.*).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${OUT_DIR:-${BUILDER_DIR}/dist}"
VERSION="${VERSION:-0.1.0}"
EDITION="${EDITION:-kiosk}"
IMAGE_MB="${IMAGE_MB:-3072}"

usage() {
  cat <<'EOF'
Usage: build-images.sh [OPTIONS] [FORMAT...]

Options:
  -e, --edition <kiosk|hdmi|web>  Appliance edition to package: kiosk/hdmi (default) or web
  --web, --headless               Shorthand for --edition web
  --kiosk, --hdmi                 Shorthand for --edition kiosk
  -f, --format, --formats <LIST>  Comma- or space-separated image formats to generate.
                                  Supported: all, img.gz (or img/raw), iso, qcow2, vmdk, vhdx, upd
                                  Default: ${FORMATS:-all}
  --iso                           Shorthand for --format iso
  -h, --help                      Show this help message and exit.

Examples:
  ./image-builder/scripts/build-images.sh --edition web --format vhdx
  ./image-builder/scripts/build-images.sh --edition web --format iso
  ./image-builder/scripts/build-images.sh --edition hdmi --format iso
  ./image-builder/scripts/build-images.sh -f qcow2,vhdx,iso
EOF
}

CLI_FORMATS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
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
    --iso)
      CLI_FORMATS+=("iso")
      shift
      ;;
    -f|--format|--formats)
      if [[ $# -lt 2 ]]; then
        echo "error: $1 requires a format argument" >&2
        usage >&2
        exit 1
      fi
      CLI_FORMATS+=("$2")
      shift 2
      ;;
    --format=*|--formats=*)
      CLI_FORMATS+=("${1#*=}")
      shift
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      CLI_FORMATS+=("$1")
      shift
      ;;
  esac
done

[[ "${EDITION}" == "hdmi" ]] && EDITION="kiosk"
if [[ "${EDITION}" != "kiosk" && "${EDITION}" != "web" ]]; then
  echo "error: unsupported edition '${EDITION}' (supported: kiosk, hdmi, web)" >&2
  exit 1
fi

if [[ ${#CLI_FORMATS[@]} -gt 0 ]]; then
  RAW_FORMAT_SPEC="${CLI_FORMATS[*]}"
else
  RAW_FORMAT_SPEC="${FORMATS:-all}"
fi

WANT_IMG_GZ=0
WANT_ISO=0
WANT_QCOW2=0
WANT_VMDK=0
WANT_VHDX=0
WANT_UPD=0

NORMALIZED_SPEC="${RAW_FORMAT_SPEC//,/ }"
read -r -a FORMAT_TOKENS <<<"${NORMALIZED_SPEC}"
if [[ ${#FORMAT_TOKENS[@]} -eq 0 ]]; then
  FORMAT_TOKENS=("all")
fi

for tok in "${FORMAT_TOKENS[@]}"; do
  lc_tok="$(tr '[:upper:]' '[:lower:]' <<<"${tok}")"
  case "${lc_tok}" in
    all)
      WANT_IMG_GZ=1
      WANT_ISO=1
      WANT_QCOW2=1
      WANT_VMDK=1
      WANT_VHDX=1
      WANT_UPD=1
      ;;
    img|img.gz|raw)
      WANT_IMG_GZ=1
      ;;
    iso)
      WANT_ISO=1
      ;;
    qcow2)
      WANT_QCOW2=1
      ;;
    vmdk)
      WANT_VMDK=1
      ;;
    vhdx)
      WANT_VHDX=1
      ;;
    upd)
      WANT_UPD=1
      ;;
    *)
      echo "error: unsupported image format '${tok}' (supported: all, img.gz, iso, qcow2, vmdk, vhdx, upd)" >&2
      exit 1
      ;;
  esac
done

NEED_DISK_IMAGE=0
if [[ "${WANT_IMG_GZ}" -eq 1 || "${WANT_ISO}" -eq 1 || "${WANT_QCOW2}" -eq 1 || "${WANT_VMDK}" -eq 1 || "${WANT_VHDX}" -eq 1 ]]; then
  NEED_DISK_IMAGE=1
fi

if [[ "${EDITION}" == "web" ]]; then
  SQUASHFS="${OUT_DIR}/rootfs-web.squashfs"
  VMLINUZ="${OUT_DIR}/vmlinuz-web"
  INITRD="${OUT_DIR}/initrd-web.img"
  BASENAME="ppgw-clash-party-web-${VERSION}-amd64"
else
  SQUASHFS="${OUT_DIR}/rootfs.squashfs"
  VMLINUZ="${OUT_DIR}/vmlinuz"
  INITRD="${OUT_DIR}/initrd.img"
  BASENAME="ppgw-clash-party-${VERSION}-amd64"
fi

if [[ ! -f "${SQUASHFS}" ]]; then
  echo "error: missing ${SQUASHFS}; run scripts/build-rootfs.sh --edition ${EDITION} first" >&2
  exit 1
fi
if [[ "${NEED_DISK_IMAGE}" -eq 1 ]]; then
  for req in "${VMLINUZ}" "${INITRD}"; do
    if [[ ! -f "${req}" ]]; then
      echo "error: missing ${req}; run scripts/build-rootfs.sh --edition ${EDITION} first" >&2
      exit 1
    fi
  done
fi

RAW_IMG="${OUT_DIR}/${BASENAME}.img"
mkdir -p "${OUT_DIR}"

SELECTED_DESC=()
[[ "${WANT_IMG_GZ}" -eq 1 ]] && SELECTED_DESC+=("img.gz") && rm -f "${RAW_IMG}.gz"
[[ "${WANT_ISO}"    -eq 1 ]] && SELECTED_DESC+=("iso")    && rm -f "${OUT_DIR}/${BASENAME}.iso"
[[ "${WANT_QCOW2}"  -eq 1 ]] && SELECTED_DESC+=("qcow2")  && rm -f "${OUT_DIR}/${BASENAME}.qcow2"
[[ "${WANT_VMDK}"   -eq 1 ]] && SELECTED_DESC+=("vmdk")   && rm -f "${OUT_DIR}/${BASENAME}.vmdk"
[[ "${WANT_VHDX}"   -eq 1 ]] && SELECTED_DESC+=("vhdx")   && rm -f "${OUT_DIR}/${BASENAME}.vhdx"
[[ "${WANT_UPD}"    -eq 1 ]] && SELECTED_DESC+=("upd")    && rm -f "${OUT_DIR}/${BASENAME}.upd" "${OUT_DIR}/${BASENAME}.upd.sha256"

echo "Target edition: ${EDITION} | Target formats: ${SELECTED_DESC[*]}"

if [[ "${NEED_DISK_IMAGE}" -eq 1 ]]; then
  rm -f "${RAW_IMG}"

  echo "[1/6] Allocating ${IMAGE_MB} MiB sparse disk image and partitioning GPT (Legacy BIOS + UEFI)..."
  truncate -s "${IMAGE_MB}M" "${RAW_IMG}"

  sgdisk --zap-all "${RAW_IMG}"
  # p1: 1 MiB BIOS Boot Partition (EF02) for Legacy BIOS GRUB
  sgdisk -n 1:2048:+1M    -t 1:EF02 -c 1:"BIOS_BOOT"   "${RAW_IMG}"
  # p2: 128 MiB EFI System Partition (EF00) for UEFI Boot
  sgdisk -n 2:0:+128M     -t 2:EF00 -c 2:"EFI_SYSTEM"  "${RAW_IMG}"
  # p3: 1792 MiB System Read-Only Carrier Partition (8300) holding SquashFS + Kernel + Initrd
  sgdisk -n 3:0:+1792M    -t 3:8300 -c 3:"PPGW_SYSTEM" "${RAW_IMG}"
  # p4: Remaining space Data Overlay Partition (8300, auto-expanded to 100% of disk on boot)
  sgdisk -n 4:0:0         -t 4:8300 -c 4:"PPGW_DATA"   "${RAW_IMG}"

  # Keep standard 0xEE Protective MBR and mark p1 (BIOS_BOOT) with Legacy BIOS bootable GPT attribute (bit 2)
  sgdisk -A 1:set:2 "${RAW_IMG}"

  LOOP_DEV="$(losetup --find --show --partscan "${RAW_IMG}")"
  partprobe "${LOOP_DEV}" 2>/dev/null || true
  udevadm settle 2>/dev/null || sleep 1

  USE_KPARTX=0
  P2_DEV="${LOOP_DEV}p2"
  P3_DEV="${LOOP_DEV}p3"
  P4_DEV="${LOOP_DEV}p4"
  if [[ ! -b "${P2_DEV}" ]]; then
    USE_KPARTX=1
    kpartx -av "${LOOP_DEV}"
    sleep 1
    LOOP_NAME="$(basename "${LOOP_DEV}")"
    P2_DEV="/dev/mapper/${LOOP_NAME}p2"
    P3_DEV="/dev/mapper/${LOOP_NAME}p3"
    P4_DEV="/dev/mapper/${LOOP_NAME}p4"
  fi

  MNT_EFI="$(mktemp -d)"
  MNT_SYS="$(mktemp -d)"
  MNT_DATA="$(mktemp -d)"

  cleanup() {
    umount "${MNT_EFI}" 2>/dev/null || true
    umount "${MNT_SYS}" 2>/dev/null || true
    umount "${MNT_DATA}" 2>/dev/null || true
    if [[ "${USE_KPARTX}" -eq 1 ]]; then
      kpartx -dv "${LOOP_DEV}" 2>/dev/null || true
    fi
    losetup -d "${LOOP_DEV}" 2>/dev/null || true
    rm -rf "${MNT_EFI}" "${MNT_SYS}" "${MNT_DATA}" "${RAW_IMG}"
  }
  trap cleanup EXIT

  echo "[2/6] Formatting FAT32 EFI, ext4 PPGW_SYSTEM, and ext4 PPGW_DATA..."
  mkfs.vfat -F 32 -n "PPGW_EFI" "${P2_DEV}"
  mkfs.ext4 -F -m 0 -J size=8  -L "PPGW_SYSTEM" "${P3_DEV}"
  mkfs.ext4 -F -m 1 -J size=16 -L "PPGW_DATA"   "${P4_DEV}"

  mount "${P2_DEV}" "${MNT_EFI}"
  mount "${P3_DEV}" "${MNT_SYS}"
  mount "${P4_DEV}" "${MNT_DATA}"

  echo "[3/6] Populating kernel, initramfs, SquashFS rootfs, and initial OverlayFS dirs..."
  mkdir -p "${MNT_SYS}/boot/grub" "${MNT_DATA}/upper" "${MNT_DATA}/work" "${MNT_DATA}/upgrade"
  cp -f "${VMLINUZ}"  "${MNT_SYS}/boot/vmlinuz"
  cp -f "${INITRD}"   "${MNT_SYS}/boot/initrd.img"
  cp -f "${SQUASHFS}" "${MNT_SYS}/rootfs.squashfs"

  if [[ "${EDITION}" == "web" ]]; then
    cat > "${MNT_SYS}/boot/grub/grub.cfg" <<'EOF'
set default=0
set timeout=1

function load_video {
    if [ "${grub_platform}" = "efi" ]; then
        insmod efi_gop
    else
        insmod vbe
        insmod vga
        insmod video_bochs
        insmod video_cirrus
    fi
}

load_video
set gfxmode=auto
set gfxpayload=keep
insmod gfxterm
if loadfont /boot/grub/fonts/unicode.pf2 ; then
    terminal_output gfxterm
fi

menuentry "PPGW x Clash Party Web Gateway (HDMI Console IP Setup + Web UI)" {
    set gfxpayload=keep
    search --no-floppy --label --set=root PPGW_SYSTEM
    echo "Loading PPGW kernel and initramfs..."
    linux /boot/vmlinuz root=LABEL=PPGW_SYSTEM rootfstype=ext4 ro boot=local ppgw_overlay=1 net.ifnames=0 biosdevname=0 systemd.gpt_auto=0 modprobe.blacklist=floppy quiet PPGW_HEADLESS=1
    initrd /boot/initrd.img
}

menuentry "PPGW x Clash Party Web Gateway (Serial Console ttyS0 + HDMI)" {
    set gfxpayload=keep
    search --no-floppy --label --set=root PPGW_SYSTEM
    echo "Loading PPGW kernel and initramfs..."
    linux /boot/vmlinuz root=LABEL=PPGW_SYSTEM rootfstype=ext4 ro boot=local ppgw_overlay=1 net.ifnames=0 biosdevname=0 systemd.gpt_auto=0 modprobe.blacklist=floppy console=ttyS0,115200n8 console=tty0 PPGW_HEADLESS=1
    initrd /boot/initrd.img
}
EOF
  else
    cat > "${MNT_SYS}/boot/grub/grub.cfg" <<'EOF'
set default=0
set timeout=1

function load_video {
    if [ "${grub_platform}" = "efi" ]; then
        insmod efi_gop
    else
        insmod vbe
        insmod vga
        insmod video_bochs
        insmod video_cirrus
    fi
}

load_video
set gfxmode=auto
set gfxpayload=keep
insmod gfxterm
if loadfont /boot/grub/fonts/unicode.pf2 ; then
    terminal_output gfxterm
fi

menuentry "PPGW x Clash Party Transparent Gateway (Debian 12 Kiosk + Web)" {
    set gfxpayload=keep
    search --no-floppy --label --set=root PPGW_SYSTEM
    echo "Loading PPGW kernel and initramfs..."
    linux /boot/vmlinuz root=LABEL=PPGW_SYSTEM rootfstype=ext4 ro boot=local ppgw_overlay=1 net.ifnames=0 biosdevname=0 systemd.gpt_auto=0 modprobe.blacklist=floppy quiet
    initrd /boot/initrd.img
}

menuentry "PPGW x Clash Party (Headless / Serial Console ttyS0)" {
    set gfxpayload=keep
    search --no-floppy --label --set=root PPGW_SYSTEM
    echo "Loading PPGW kernel and initramfs..."
    linux /boot/vmlinuz root=LABEL=PPGW_SYSTEM rootfstype=ext4 ro boot=local ppgw_overlay=1 net.ifnames=0 biosdevname=0 systemd.gpt_auto=0 modprobe.blacklist=floppy console=ttyS0,115200n8 console=tty0 PPGW_HEADLESS=1
    initrd /boot/initrd.img
}
EOF
  fi

  echo "[4/6] Installing Dual Bootloaders (GRUB i386-pc Legacy BIOS + GRUB x86_64-efi Removable UEFI)..."
  grub-install \
    --target=i386-pc \
    --boot-directory="${MNT_SYS}/boot" \
    --recheck \
    "${LOOP_DEV}"

  grub-install \
    --target=x86_64-efi \
    --efi-directory="${MNT_EFI}" \
    --boot-directory="${MNT_SYS}/boot" \
    --removable \
    --no-nvram

  sync
  umount "${MNT_EFI}" "${MNT_SYS}" "${MNT_DATA}"
  if [[ "${USE_KPARTX}" -eq 1 ]]; then
    kpartx -dv "${LOOP_DEV}" 2>/dev/null || true
  fi
  losetup -d "${LOOP_DEV}"
  trap - EXIT
  rm -rf "${MNT_EFI}" "${MNT_SYS}" "${MNT_DATA}"

  echo "[5/6] Converting raw disk image into selected format(s): ${SELECTED_DESC[*]}..."
  GZIP_LEVEL=6
  [[ "${FAST_MODE:-0}" == "1" ]] && GZIP_LEVEL=1
  RAW_BYTES="$(stat -c '%s' "${RAW_IMG}")"

  if [[ "${WANT_QCOW2}" -eq 1 ]]; then
    echo "  -> Building Proxmox/KVM image: ${BASENAME}.qcow2"
    qemu-img convert -f raw -O qcow2 -c "${RAW_IMG}" "${OUT_DIR}/${BASENAME}.qcow2"
  fi
  if [[ "${WANT_VMDK}" -eq 1 ]]; then
    echo "  -> Building VMware/ESXi image: ${BASENAME}.vmdk"
    qemu-img convert -f raw -O vmdk -o subformat=streamOptimized "${RAW_IMG}" "${OUT_DIR}/${BASENAME}.vmdk"
  fi
  if [[ "${WANT_VHDX}" -eq 1 ]]; then
    echo "  -> Building Hyper-V dynamic image: ${BASENAME}.vhdx"
    qemu-img convert -f raw -O vhdx -o subformat=dynamic,block_size=2M "${RAW_IMG}" "${OUT_DIR}/${BASENAME}.vhdx"
  fi
  if [[ "${WANT_IMG_GZ}" -eq 1 ]]; then
    echo "  -> Compressing bare-metal/USB image: ${BASENAME}.img.gz"
    gzip -c -"${GZIP_LEVEL}" "${RAW_IMG}" > "${RAW_IMG}.gz"
  fi
  if [[ "${WANT_ISO}" -eq 1 ]]; then
    echo "  -> Building self-contained installer ISO: ${BASENAME}.iso"
    ISO_SRC_IMG="${RAW_IMG}"
    [[ -f "${RAW_IMG}.gz" ]] && ISO_SRC_IMG="${RAW_IMG}.gz"
    "${SCRIPT_DIR}/build-iso.sh" "${EDITION}" "${VERSION}" "${VMLINUZ}" "${INITRD}" "${ISO_SRC_IMG}" "${OUT_DIR}/${BASENAME}.iso" "${RAW_BYTES}"
  fi
  rm -f "${RAW_IMG}"
else
  echo "[1-5/6] Skipping raw disk partitioning (only .upd requested)..."
fi

if [[ "${WANT_UPD}" -eq 1 ]]; then
  echo "[6/6] Packaging Web UI 1-click lossless firmware upgrade bundle (.upd)..."
  "${SCRIPT_DIR}/build-upd.sh" "${SQUASHFS}" "${VERSION}" "${OUT_DIR}/${BASENAME}.upd"
else
  echo "[6/6] Skipping .upd upgrade bundle (not selected)..."
fi

(
  cd "${OUT_DIR}"
  CHECKSUM_FILES=()
  for prefix in "ppgw-clash-party-${VERSION}-amd64" "ppgw-clash-party-web-${VERSION}-amd64"; do
    for ext in img.gz iso qcow2 vmdk vhdx upd; do
      if [[ -f "${prefix}.${ext}" ]]; then
        CHECKSUM_FILES+=("${prefix}.${ext}")
      fi
    done
  done
  if [[ ${#CHECKSUM_FILES[@]} -gt 0 ]]; then
    sha256sum "${CHECKSUM_FILES[@]}" > SHA256SUMS
    echo "Appliance artifacts ready in ${OUT_DIR}:"
    ls -lh "${CHECKSUM_FILES[@]}" SHA256SUMS
  fi
)

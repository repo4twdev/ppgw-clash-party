#!/usr/bin/env bash
# PPGW x Clash Party — Multi-Format Disk Image Builder
# Produces:
#   1. ppgw-clash-party-<ver>-amd64.img.gz  (GPT + Hybrid MBR, BIOS + UEFI dual-boot for USB / bare-metal / dd)
#   2. ppgw-clash-party-<ver>-amd64.qcow2   (Proxmox VE / QEMU / KVM)
#   3. ppgw-clash-party-<ver>-amd64.vmdk    (VMware Workstation / ESXi)
#   4. ppgw-clash-party-<ver>-amd64.upd     (Web UI 1-click lossless SquashFS upgrade bundle)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${OUT_DIR:-${BUILDER_DIR}/dist}"
VERSION="${VERSION:-0.1.0}"
IMAGE_MB="${IMAGE_MB:-3072}"

SQUASHFS="${OUT_DIR}/rootfs.squashfs"
VMLINUZ="${OUT_DIR}/vmlinuz"
INITRD="${OUT_DIR}/initrd.img"

for req in "${SQUASHFS}" "${VMLINUZ}" "${INITRD}"; do
  if [[ ! -f "${req}" ]]; then
    echo "error: missing ${req}; run scripts/build-rootfs.sh first" >&2
    exit 1
  fi
done

BASENAME="ppgw-clash-party-${VERSION}-amd64"
RAW_IMG="${OUT_DIR}/${BASENAME}.img"
rm -f "${RAW_IMG}" "${RAW_IMG}.gz" "${OUT_DIR}/${BASENAME}.qcow2" "${OUT_DIR}/${BASENAME}.vmdk"

echo "[1/6] Allocating ${IMAGE_MB} MiB sparse disk image and partitioning GPT + Hybrid MBR..."
truncate -s "${IMAGE_MB}M" "${RAW_IMG}"

sgdisk --zap-all "${RAW_IMG}"
# p1: 1 MiB BIOS Boot Partition (EF02) for Legacy BIOS GRUB
sgdisk -n 1:2048:+1M    -t 1:EF02 -c 1:"BIOS_BOOT"   "${RAW_IMG}"
# p2: 128 MiB EFI System Partition (EF00) for UEFI Boot
sgdisk -n 2:0:+128M     -t 2:EF00 -c 2:"EFI_SYSTEM"  "${RAW_IMG}"
# p3: 1792 MiB System Read-Only Carrier Partition (8300) holding SquashFS + Kernel + Initrd
sgdisk -n 3:0:+1792M    -t 3:8300 -c 3:"PPGW_SYSTEM" "${RAW_IMG}"
# p4: Remaining space Data Overlay Partition (8300, auto-expanded to 100% of disk on first boot)
sgdisk -n 4:0:0         -t 4:8300 -c 4:"PPGW_DATA"   "${RAW_IMG}"

# Create Hybrid MBR for older x86 industrial mini-PCs that require MBR active boot flag
sgdisk -h 2:3:4 "${RAW_IMG}"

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
  rm -rf "${MNT_EFI}" "${MNT_SYS}" "${MNT_DATA}"
}
trap cleanup EXIT

echo "[2/6] Formatting FAT32 EFI, ext4 PPGW_SYSTEM, and ext4 PPGW_DATA..."
mkfs.vfat -F 32 -n "PPGW_EFI" "${P2_DEV}"
mkfs.ext4 -F -L "PPGW_SYSTEM" "${P3_DEV}"
mkfs.ext4 -F -L "PPGW_DATA"   "${P4_DEV}"

mount "${P2_DEV}" "${MNT_EFI}"
mount "${P3_DEV}" "${MNT_SYS}"
mount "${P4_DEV}" "${MNT_DATA}"

echo "[3/6] Populating kernel, initramfs, SquashFS rootfs, and initial OverlayFS dirs..."
mkdir -p "${MNT_SYS}/boot/grub" "${MNT_DATA}/upper" "${MNT_DATA}/work" "${MNT_DATA}/upgrade"
cp -f "${VMLINUZ}"  "${MNT_SYS}/boot/vmlinuz"
cp -f "${INITRD}"   "${MNT_SYS}/boot/initrd.img"
cp -f "${SQUASHFS}" "${MNT_SYS}/rootfs.squashfs"

cat > "${MNT_SYS}/boot/grub/grub.cfg" <<'EOF'
set default=0
set timeout=2

menuentry "PPGW x Clash Party Transparent Gateway (Debian 12 Kiosk + Web)" {
    search --no-floppy --label --set=root PPGW_SYSTEM
    linux /boot/vmlinuz root=LABEL=PPGW_SYSTEM ro boot=local ppgw_overlay=1 net.ifnames=0 biosdevname=0 quiet splash
    initrd /boot/initrd.img
}

menuentry "PPGW x Clash Party (Headless / Serial Console ttyS0)" {
    search --no-floppy --label --set=root PPGW_SYSTEM
    linux /boot/vmlinuz root=LABEL=PPGW_SYSTEM ro boot=local ppgw_overlay=1 net.ifnames=0 biosdevname=0 console=tty0 console=ttyS0,115200n8 PPGW_HEADLESS=1
    initrd /boot/initrd.img
}
EOF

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

echo "[5/6] Converting raw disk image to Proxmox/KVM (.qcow2), VMware/ESXi (.vmdk), and USB (.img.gz)..."
qemu-img convert -f raw -O qcow2 -c "${RAW_IMG}" "${OUT_DIR}/${BASENAME}.qcow2"
qemu-img convert -f raw -O vmdk -o subformat=streamOptimized "${RAW_IMG}" "${OUT_DIR}/${BASENAME}.vmdk"
gzip -c -6 "${RAW_IMG}" > "${RAW_IMG}.gz"
rm -f "${RAW_IMG}"

echo "[6/6] Packaging Web UI 1-click lossless firmware upgrade bundle (.upd)..."
"${SCRIPT_DIR}/build-upd.sh" "${SQUASHFS}" "${VERSION}" "${OUT_DIR}/${BASENAME}.upd"

(
  cd "${OUT_DIR}"
  sha256sum "${BASENAME}.img.gz" "${BASENAME}.qcow2" "${BASENAME}.vmdk" "${BASENAME}.upd" > SHA256SUMS
)
echo "All appliance artifacts built in ${OUT_DIR}:"
ls -lh "${OUT_DIR}/${BASENAME}".* "${OUT_DIR}/SHA256SUMS"

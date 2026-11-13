#!/usr/bin/env bash
# PPGW x Clash Party Appliance — Debian 12 Bookworm Rootfs & SquashFS Builder
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BUILDER_DIR}/.." && pwd)"

WORK_DIR="${WORK_DIR:-${BUILDER_DIR}/work}"
ROOTFS_DIR="${WORK_DIR}/rootfs"
OUT_DIR="${OUT_DIR:-${BUILDER_DIR}/dist}"
DEBIAN_MIRROR="${DEBIAN_MIRROR:-http://deb.debian.org/debian}"
MIHOMO_VERSION="${MIHOMO_VERSION:-v1.19.15}"
CLOUDFLARED_VERSION="${CLOUDFLARED_VERSION:-2025.2.1}"

mkdir -p "${WORK_DIR}" "${OUT_DIR}"
rm -rf "${ROOTFS_DIR}"

echo "[1/6] Bootstrapping minimal Debian 12 (bookworm) amd64 rootfs..."
debootstrap --arch=amd64 --variant=minbase \
  --include="ca-certificates,apt-utils" \
  bookworm "${ROOTFS_DIR}" "${DEBIAN_MIRROR}"

unmount_chroot_vfs() {
  rm -f "${ROOTFS_DIR}/usr/sbin/policy-rc.d" 2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/dev/pts" 2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/dev"     2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/sys"     2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/proc"    2>/dev/null || true
}
trap unmount_chroot_vfs EXIT

mount -t proc proc "${ROOTFS_DIR}/proc"
mount -t sysfs sys "${ROOTFS_DIR}/sys"
mount --bind /dev "${ROOTFS_DIR}/dev"
mount --bind /dev/pts "${ROOTFS_DIR}/dev/pts"

cat > "${ROOTFS_DIR}/usr/sbin/policy-rc.d" <<'PRC'
#!/bin/sh
exit 101
PRC
chmod 0755 "${ROOTFS_DIR}/usr/sbin/policy-rc.d"

echo "[2/6] Installing kernel, systemd-networkd, nftables, LightDM/Openbox Kiosk & Electron deps..."
echo "ppgw-gateway" > "${ROOTFS_DIR}/etc/hostname"

chroot "${ROOTFS_DIR}" env DEBIAN_FRONTEND=noninteractive /bin/bash -eux <<'EOS'
apt-get update
apt-get install -y --no-install-recommends \
  systemd systemd-sysv udev dbus kmod \
  iproute2 nftables iputils-ping curl openssh-server \
  cloud-guest-utils e2fsprogs util-linux procps libcap2-bin \
  linux-image-amd64 initramfs-tools \
  xserver-xorg-core xserver-xorg-input-libinput xserver-xorg-video-fbdev xserver-xorg-video-vesa \
  x11-xserver-utils x11-utils lightdm lightdm-gtk-greeter openbox unclutter \
  libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 libasound2 libgbm1 libdrm2 \
  libatspi2.0-0 libsecret-1-0 xdg-utils fonts-noto-cjk

groupadd -f -g 7890 mihomo
groupadd -f ppgw-admin
id -u ppgw >/dev/null 2>&1 || useradd -m -d /var/lib/ppgw -s /bin/bash -g mihomo -G ppgw-admin,video,input,render ppgw
groupadd -f -g 7844 cfproxy
groupadd -f -g 7845 cfdirect
id -u cfproxy >/dev/null 2>&1 || useradd -r -u 7844 -g 7844 -s /usr/sbin/nologin cfproxy
id -u cfdirect >/dev/null 2>&1 || useradd -r -u 7845 -g 7845 -s /usr/sbin/nologin cfdirect

systemctl enable systemd-networkd.service
systemctl disable ssh.service || true
systemctl enable lightdm.service
EOS

echo "[3/6] Installing sniffbox, sb-agent, webroot, Clash Party bundle, Mihomo & Cloudflared..."
install -Dm755 "${REPO_ROOT}/sniffbox/target/release/sniffbox" "${ROOTFS_DIR}/usr/local/bin/sniffbox"
install -Dm755 "${REPO_ROOT}/sniffbox/target/release/sb-agent" "${ROOTFS_DIR}/usr/local/bin/sb-agent"

mkdir -p "${ROOTFS_DIR}/usr/share/sniffbox/webroot" "${ROOTFS_DIR}/etc/ppgw"
cp -a "${REPO_ROOT}/sniffbox/webroot/." "${ROOTFS_DIR}/usr/share/sniffbox/webroot/"

# Install unpacked Clash Party Linux x64 app into /opt/clash-party
mkdir -p "${ROOTFS_DIR}/opt/clash-party"
if [[ -d "${REPO_ROOT}/clash-party/dist/linux-unpacked" ]]; then
  cp -a "${REPO_ROOT}/clash-party/dist/linux-unpacked/." "${ROOTFS_DIR}/opt/clash-party/"
fi
if [[ -x "${ROOTFS_DIR}/opt/clash-party/mihomo-party" && ! -e "${ROOTFS_DIR}/opt/clash-party/clash-party" ]]; then
  ln -sf mihomo-party "${ROOTFS_DIR}/opt/clash-party/clash-party"
fi

# Ensure Clash Party Smart core (mihomo-smart), official Mihomo core, LightGBM Model.bin & GeoSite.dat are present
mkdir -p "${ROOTFS_DIR}/opt/clash-party/resources/sidecar" "${ROOTFS_DIR}/opt/clash-party/resources/files"
if [[ ! -x "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart" ]]; then
  SMART_VER="$(curl -fsSL "https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/version.txt" | tr -d '[:space:]')"
  curl -fsSL "https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/mihomo-linux-amd64-compatible-${SMART_VER}.gz" \
    | gunzip > "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart"
  chmod 0755 "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart"
fi

if [[ ! -x "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo" ]]; then
  curl -fsSL "https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-linux-amd64-compatible-${MIHOMO_VERSION}.gz" \
    | gunzip > "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo"
  chmod 0755 "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo"
fi

if [[ ! -f "${ROOTFS_DIR}/opt/clash-party/resources/files/Model.bin" ]]; then
  curl -fsSL "https://github.com/vernesong/mihomo/releases/download/LightGBM-Model/Model.bin" \
    -o "${ROOTFS_DIR}/opt/clash-party/resources/files/Model.bin"
fi

if [[ ! -x "${ROOTFS_DIR}/usr/bin/cloudflared" ]]; then
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" \
    -o "${ROOTFS_DIR}/usr/bin/cloudflared"
  chmod 0755 "${ROOTFS_DIR}/usr/bin/cloudflared"
fi

if [[ -f "${ROOTFS_DIR}/opt/clash-party/resources/files/geosite.dat" ]]; then
  cp -f "${ROOTFS_DIR}/opt/clash-party/resources/files/geosite.dat" "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat"
else
  curl -fsSL "https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/geosite.dat" \
    -o "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat" || true
fi

echo "[4/6] Applying appliance overlay configs, Openbox Kiosk & initramfs hooks..."
cp -a "${BUILDER_DIR}/overlay/." "${ROOTFS_DIR}/"
chmod 0755 \
  "${ROOTFS_DIR}/usr/local/bin/ppgw-net-bootstrap" \
  "${ROOTFS_DIR}/usr/local/bin/ppgw-emergency-reset" \
  "${ROOTFS_DIR}/etc/xdg/openbox/autostart" \
  "${ROOTFS_DIR}/etc/initramfs-tools/hooks/ppgw-tools" \
  "${ROOTFS_DIR}/etc/initramfs-tools/scripts/init-bottom/ppgw-overlay"

rm -f "${ROOTFS_DIR}/usr/sbin/policy-rc.d"

chroot "${ROOTFS_DIR}" env DEBIAN_FRONTEND=noninteractive /bin/bash -eux <<'EOS'
for appbin in /opt/clash-party/mihomo-party /opt/clash-party/clash-party; do
  if [[ -f "${appbin}" && ! -L "${appbin}" ]]; then
    setcap 'cap_net_bind_service=+ep' "${appbin}" || true
  fi
done
for corebin in /opt/clash-party/resources/sidecar/mihomo-smart /opt/clash-party/resources/sidecar/mihomo /opt/clash-party/resources/sidecar/mihomo-alpha; do
  if [[ -x "${corebin}" ]]; then
    setcap 'cap_net_bind_service,cap_net_admin,cap_net_raw=+ep' "${corebin}" || true
  fi
done
systemctl enable ppgw-agent.service ppgw-sniffbox.service ppgw-clash-headless.service
update-initramfs -u -k all
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*
EOS

unmount_chroot_vfs
trap - EXIT

echo "[5/6] Extracting kernel + initrd and compressing SquashFS..."
VMLINUZ="$(ls -1 "${ROOTFS_DIR}"/boot/vmlinuz-* | sort -V | tail -n1)"
INITRD="$(ls -1 "${ROOTFS_DIR}"/boot/initrd.img-* | sort -V | tail -n1)"
cp -f "${VMLINUZ}" "${OUT_DIR}/vmlinuz"
cp -f "${INITRD}" "${OUT_DIR}/initrd.img"

rm -f "${OUT_DIR}/rootfs.squashfs"
mksquashfs "${ROOTFS_DIR}" "${OUT_DIR}/rootfs.squashfs" -comp zstd -Xcompression-level 15 -noappend -e boot proc sys dev run tmp
rm -rf "${ROOTFS_DIR}"

echo "[6/6] Rootfs SquashFS ready at ${OUT_DIR}/rootfs.squashfs"

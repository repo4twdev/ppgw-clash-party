#!/usr/bin/env bash
# PPGW x Clash Party Appliance — Debian 12 Bookworm Rootfs & SquashFS Builder
# Supports EDITION=kiosk (default, X11 + Openbox + Electron) and EDITION=web (Pure-Node + HDMI Console TUI).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BUILDER_DIR}/.." && pwd)"

WORK_DIR="${WORK_DIR:-${BUILDER_DIR}/work}"
ROOTFS_DIR="${WORK_DIR}/rootfs"
OUT_DIR="${OUT_DIR:-${BUILDER_DIR}/dist}"
CACHE_DIR="${CACHE_DIR:-${BUILDER_DIR}/.cache}"
DEBIAN_MIRROR="${DEBIAN_MIRROR:-http://deb.debian.org/debian}"
MIHOMO_VERSION="${MIHOMO_VERSION:-v1.19.15}"
CLOUDFLARED_VERSION="${CLOUDFLARED_VERSION:-2025.2.1}"
EDITION="${EDITION:-kiosk}"
ARCH="${ARCH:-amd64}"

# Default to fast incremental caching & zstd level 6 locally; full clean level 15 in CI
if [[ "${CI:-}" == "true" ]]; then
  USE_CACHE="${USE_CACHE:-0}"
  SQUASHFS_LEVEL="${SQUASHFS_LEVEL:-15}"
else
  USE_CACHE="${USE_CACHE:-1}"
  SQUASHFS_LEVEL="${SQUASHFS_LEVEL:-6}"
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    -e|--edition)
      EDITION="$(tr '[:upper:]' '[:lower:]' <<<"${2:-}")"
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
      ARCH="$(tr '[:upper:]' '[:lower:]' <<<"${2:-}")"
      shift 2
      ;;
    --arch=*)
      ARCH="$(tr '[:upper:]' '[:lower:]' <<<"${1#*=}")"
      shift
      ;;
    --fast)
      SQUASHFS_LEVEL=3
      USE_CACHE=1
      shift
      ;;
    --no-cache)
      USE_CACHE=0
      shift
      ;;
    *)
      echo "error: unknown option '$1' (supported: --edition <kiosk|hdmi|web>, --arch <amd64|arm64>, --fast, --no-cache)" >&2
      exit 1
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
    MIHOMO_ARCH="amd64-compatible"
    CF_ARCH="amd64"
    ;;
  arm64|aarch64)
    ARCH="arm64"
    MIHOMO_ARCH="arm64"
    CF_ARCH="arm64"
    ;;
  *)
    echo "error: unsupported arch '${ARCH}' (supported: amd64, arm64)" >&2
    exit 1
    ;;
esac
DEBIAN_ARCH="${ARCH}"
KERNEL_PKG="linux-image-${DEBIAN_ARCH}"

mkdir -p "${WORK_DIR}" "${OUT_DIR}"
rm -rf "${ROOTFS_DIR}"

unmount_chroot_vfs() {
  rm -f "${ROOTFS_DIR}/usr/sbin/policy-rc.d" 2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/var/cache/apt/archives" 2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/dev/pts"                2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/dev"                    2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/sys"                    2>/dev/null || true
  umount -lf "${ROOTFS_DIR}/proc"                   2>/dev/null || true
}
trap unmount_chroot_vfs EXIT

mount_chroot_vfs() {
  mount -t proc proc "${ROOTFS_DIR}/proc"
  mount -t sysfs sys "${ROOTFS_DIR}/sys"
  mount --bind /dev "${ROOTFS_DIR}/dev"
  mount --bind /dev/pts "${ROOTFS_DIR}/dev/pts"
}

if [[ "${EDITION}" == "web" ]]; then
  BASE_INSTALL_SCRIPT="$(cat <<'EOS'
apt-get update
apt-get install -y --no-install-recommends \
  systemd systemd-sysv systemd-timesyncd udev dbus kmod busybox \
  iproute2 nftables iputils-ping curl jq libstdc++6 openssh-server \
  cloud-guest-utils gdisk e2fsprogs util-linux procps libcap2-bin hyperv-daemons \
  __KERNEL_PKG__ initramfs-tools zstd

groupadd -f -g 7890 mihomo
groupadd -f ppgw-admin
id -u ppgw >/dev/null 2>&1 || useradd -m -d /var/lib/ppgw -s /bin/bash -g mihomo -G ppgw-admin ppgw
groupadd -f -g 7844 cfproxy
groupadd -f -g 7845 cfdirect
id -u cfproxy >/dev/null 2>&1 || useradd -r -u 7844 -g 7844 -s /usr/sbin/nologin cfproxy
id -u cfdirect >/dev/null 2>&1 || useradd -r -u 7845 -g 7845 -s /usr/sbin/nologin cfdirect
groupadd -f -g 7846 tessera
id -u tessera >/dev/null 2>&1 || useradd -r -u 7846 -g 7846 -s /usr/sbin/nologin tessera

systemctl enable systemd-networkd.service systemd-timesyncd.service
systemctl disable ssh.service || true
EOS
)"
else
  BASE_INSTALL_SCRIPT="$(cat <<'EOS'
apt-get update
apt-get install -y --no-install-recommends \
  systemd systemd-sysv systemd-timesyncd udev dbus kmod busybox \
  iproute2 nftables iputils-ping curl jq libstdc++6 openssh-server \
  cloud-guest-utils gdisk e2fsprogs util-linux procps libcap2-bin hyperv-daemons \
  __KERNEL_PKG__ initramfs-tools zstd \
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
groupadd -f -g 7846 tessera
id -u tessera >/dev/null 2>&1 || useradd -r -u 7846 -g 7846 -s /usr/sbin/nologin tessera

systemctl enable systemd-networkd.service systemd-timesyncd.service
systemctl disable ssh.service || true
systemctl enable lightdm.service
EOS
)"
fi

BASE_INSTALL_SCRIPT="${BASE_INSTALL_SCRIPT//__KERNEL_PKG__/${KERNEL_PKG}}"
BASE_KEY="$(printf '%s\n%s\n%s\n%s\n' "${EDITION}" "${DEBIAN_ARCH}" "${DEBIAN_MIRROR}" "${BASE_INSTALL_SCRIPT}" | sha256sum | awk '{print substr($1,1,16)}')"
BASE_TAR="${CACHE_DIR}/base-rootfs-bookworm-${EDITION}-${DEBIAN_ARCH}-${BASE_KEY}.tar.zst"

if [[ "${USE_CACHE}" == "1" && -f "${BASE_TAR}" ]]; then
  echo "[1-2/6] Restoring cached Debian 12 (${EDITION}/${DEBIAN_ARCH}) base rootfs snapshot (${BASE_TAR##*/})..."
  mkdir -p "${ROOTFS_DIR}"
  tar --numeric-owner -C "${ROOTFS_DIR}" -I 'zstd -d -T0' -xf "${BASE_TAR}"
  mount_chroot_vfs
else
  echo "[1/6] Bootstrapping minimal Debian 12 (bookworm, edition=${EDITION}, arch=${DEBIAN_ARCH}) rootfs..."
  DEBOOTSTRAP_ARGS=(--arch="${DEBIAN_ARCH}" --variant=minbase --include="ca-certificates,apt-utils")
  if [[ "${USE_CACHE}" == "1" ]]; then
    mkdir -p "${CACHE_DIR}/debootstrap" "${CACHE_DIR}/apt-archives"
    DEBOOTSTRAP_ARGS+=(--cache-dir="${CACHE_DIR}/debootstrap")
  fi
  debootstrap "${DEBOOTSTRAP_ARGS[@]}" bookworm "${ROOTFS_DIR}" "${DEBIAN_MIRROR}"

  mount_chroot_vfs
  if [[ "${USE_CACHE}" == "1" ]]; then
    mkdir -p "${ROOTFS_DIR}/var/cache/apt/archives"
    mount --bind "${CACHE_DIR}/apt-archives" "${ROOTFS_DIR}/var/cache/apt/archives"
  fi

  cat > "${ROOTFS_DIR}/usr/sbin/policy-rc.d" <<'PRC'
#!/bin/sh
exit 101
PRC
  chmod 0755 "${ROOTFS_DIR}/usr/sbin/policy-rc.d"

  echo "[2/6] Installing kernel, systemd-networkd, nftables & ${EDITION} runtime deps..."
  echo "ppgw-gateway" > "${ROOTFS_DIR}/etc/hostname"
  chroot "${ROOTFS_DIR}" env DEBIAN_FRONTEND=noninteractive INITRD=No /bin/bash -eux <<<"${BASE_INSTALL_SCRIPT}"

  if [[ "${USE_CACHE}" == "1" ]]; then
    umount -lf "${ROOTFS_DIR}/var/cache/apt/archives" 2>/dev/null || true
    unmount_chroot_vfs
    rm -rf "${ROOTFS_DIR}/var/lib/apt/lists/"* "${ROOTFS_DIR}/tmp/"* "${ROOTFS_DIR}/var/tmp/"*
    echo "  -> Saving base rootfs snapshot to ${BASE_TAR} for fast subsequent builds..."
    mkdir -p "${CACHE_DIR}"
    rm -f "${CACHE_DIR}/base-rootfs-bookworm-${EDITION}-${DEBIAN_ARCH}-"*.tar.zst
    tar --numeric-owner -C "${ROOTFS_DIR}" -I 'zstd -T0 -3' -cf "${BASE_TAR}.tmp" .
    mv -f "${BASE_TAR}.tmp" "${BASE_TAR}"
    mount_chroot_vfs
  fi
fi

echo "[3/6] Installing sniffbox, sb-agent, webroot, Clash Party (${EDITION}), Mihomo & Cloudflared..."
install -Dm755 "${REPO_ROOT}/sniffbox/target/release/sniffbox" "${ROOTFS_DIR}/usr/local/bin/sniffbox"
install -Dm755 "${REPO_ROOT}/sniffbox/target/release/sb-agent" "${ROOTFS_DIR}/usr/local/bin/sb-agent"

mkdir -p "${ROOTFS_DIR}/usr/share/ppgw/webroot" "${ROOTFS_DIR}/usr/share/sniffbox" "${ROOTFS_DIR}/etc/ppgw"
cp -r --preserve=mode,timestamps,links "${REPO_ROOT}/sniffbox/webroot/." "${ROOTFS_DIR}/usr/share/ppgw/webroot/"
ln -sfn ../ppgw/webroot "${ROOTFS_DIR}/usr/share/sniffbox/webroot"

mkdir -p "${ROOTFS_DIR}/opt/clash-party"
if [[ "${EDITION}" == "web" ]]; then
  if [[ ! -d "${REPO_ROOT}/clash-party/dist/linux-web" ]]; then
    echo "error: missing clash-party/dist/linux-web; build pure-Node bundle first" >&2
    exit 1
  fi
  cp -r --preserve=mode,timestamps,links "${REPO_ROOT}/clash-party/dist/linux-web/." "${ROOTFS_DIR}/opt/clash-party/"
else
  if [[ -d "${REPO_ROOT}/clash-party/dist/linux-unpacked" ]]; then
    cp -r --preserve=mode,timestamps,links "${REPO_ROOT}/clash-party/dist/linux-unpacked/." "${ROOTFS_DIR}/opt/clash-party/"
  fi
  if [[ -x "${ROOTFS_DIR}/opt/clash-party/mihomo-party" && ! -e "${ROOTFS_DIR}/opt/clash-party/clash-party" ]]; then
    ln -sf mihomo-party "${ROOTFS_DIR}/opt/clash-party/clash-party"
  fi
fi

DL_CACHE="${CACHE_DIR}/downloads"
[[ "${USE_CACHE}" == "1" ]] && mkdir -p "${DL_CACHE}"

# Ensure both standard Mihomo core (mihomo) and Smart core (mihomo-smart), LightGBM Model.bin & GeoSite.dat are present as independent binaries.
mkdir -p "${ROOTFS_DIR}/opt/clash-party/resources/sidecar" "${ROOTFS_DIR}/opt/clash-party/resources/files"
if [[ -L "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart" || ! -x "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart" ]]; then
  rm -f "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart"
  if [[ "${USE_CACHE}" == "1" && -f "${DL_CACHE}/mihomo-smart-${ARCH}" ]]; then
    cp -f "${DL_CACHE}/mihomo-smart-${ARCH}" "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart"
  else
    SMART_VER="$(curl -fsSL "https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/version.txt" | tr -d '[:space:]')"
    curl -fsSL "https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/mihomo-linux-${MIHOMO_ARCH}-${SMART_VER}.gz" \
      | gunzip > "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart"
    [[ "${USE_CACHE}" == "1" ]] && cp -f "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart" "${DL_CACHE}/mihomo-smart-${ARCH}"
  fi
  chmod 0755 "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-smart"
fi

if [[ -L "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo" || ! -x "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo" ]]; then
  rm -f "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo"
  if [[ "${USE_CACHE}" == "1" && -f "${DL_CACHE}/mihomo-${ARCH}" ]]; then
    cp -f "${DL_CACHE}/mihomo-${ARCH}" "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo"
  else
    STABLE_VER="$(curl -fsSL "https://github.com/MetaCubeX/mihomo/releases/latest/download/version.txt" | tr -d '[:space:]')"
    curl -fsSL "https://github.com/MetaCubeX/mihomo/releases/download/${STABLE_VER}/mihomo-linux-${MIHOMO_ARCH}-${STABLE_VER}.gz" \
      | gunzip > "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo"
    [[ "${USE_CACHE}" == "1" ]] && cp -f "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo" "${DL_CACHE}/mihomo-${ARCH}"
  fi
  chmod 0755 "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo"
fi

if [[ -L "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-alpha" ]]; then
  rm -f "${ROOTFS_DIR}/opt/clash-party/resources/sidecar/mihomo-alpha"
fi

if [[ ! -f "${ROOTFS_DIR}/opt/clash-party/resources/files/Model.bin" ]]; then
  if [[ "${USE_CACHE}" == "1" && -f "${DL_CACHE}/Model.bin" ]]; then
    cp -f "${DL_CACHE}/Model.bin" "${ROOTFS_DIR}/opt/clash-party/resources/files/Model.bin"
  else
    curl -fsSL "https://github.com/vernesong/mihomo/releases/download/LightGBM-Model/Model.bin" \
      -o "${ROOTFS_DIR}/opt/clash-party/resources/files/Model.bin"
    [[ "${USE_CACHE}" == "1" ]] && cp -f "${ROOTFS_DIR}/opt/clash-party/resources/files/Model.bin" "${DL_CACHE}/Model.bin"
  fi
fi

if [[ ! -f "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store.bundle.js" ]]; then
  if [[ "${USE_CACHE}" == "1" && -f "${DL_CACHE}/sub-store.bundle.js" ]]; then
    cp -f "${DL_CACHE}/sub-store.bundle.js" "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store.bundle.js"
  else
    curl -fsSL "https://github.com/sub-store-org/Sub-Store/releases/latest/download/sub-store.bundle.js" \
      -o "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store.bundle.js"
    [[ "${USE_CACHE}" == "1" ]] && cp -f "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store.bundle.js" "${DL_CACHE}/sub-store.bundle.js"
  fi
fi

if [[ ! -f "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store-frontend/index.html" ]]; then
  if [[ "${USE_CACHE}" == "1" && -d "${DL_CACHE}/sub-store-frontend" && -f "${DL_CACHE}/sub-store-frontend/index.html" ]]; then
    rm -rf "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store-frontend"
    cp -r "${DL_CACHE}/sub-store-frontend" "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store-frontend"
  else
    SS_TMP="$(mktemp -d)"
    curl -fsSL "https://github.com/sub-store-org/Sub-Store-Front-End/releases/latest/download/dist.zip" \
      -o "${SS_TMP}/dist.zip"
    python3 - "${SS_TMP}/dist.zip" "${SS_TMP}/extracted" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as zf:
    zf.extractall(sys.argv[2])
PY
    SS_SRC="${SS_TMP}/extracted"
    [[ -f "${SS_TMP}/extracted/dist/index.html" ]] && SS_SRC="${SS_TMP}/extracted/dist"
    rm -rf "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store-frontend"
    cp -r "${SS_SRC}" "${ROOTFS_DIR}/opt/clash-party/resources/files/sub-store-frontend"
    if [[ "${USE_CACHE}" == "1" ]]; then
      rm -rf "${DL_CACHE}/sub-store-frontend"
      cp -r "${SS_SRC}" "${DL_CACHE}/sub-store-frontend"
    fi
    rm -rf "${SS_TMP}"
  fi
fi

if [[ ! -x "${ROOTFS_DIR}/usr/bin/cloudflared" ]]; then
  CF_CACHED="${DL_CACHE}/cloudflared-${CLOUDFLARED_VERSION}-${ARCH}"
  if [[ "${USE_CACHE}" == "1" && -f "${CF_CACHED}" ]]; then
    cp -f "${CF_CACHED}" "${ROOTFS_DIR}/usr/bin/cloudflared"
  else
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${CF_ARCH}" \
      -o "${ROOTFS_DIR}/usr/bin/cloudflared"
    [[ "${USE_CACHE}" == "1" ]] && cp -f "${ROOTFS_DIR}/usr/bin/cloudflared" "${CF_CACHED}"
  fi
  chmod 0755 "${ROOTFS_DIR}/usr/bin/cloudflared"
fi

TESSERA_SRC_BIN=""
if [[ -n "${TESSERA_BIN:-}" && -f "${TESSERA_BIN}" ]]; then
  TESSERA_SRC_BIN="${TESSERA_BIN}"
elif [[ -f "${DL_CACHE}/tessera-client-${ARCH}" ]]; then
  TESSERA_SRC_BIN="${DL_CACHE}/tessera-client-${ARCH}"
fi
if [[ -n "${TESSERA_SRC_BIN}" ]]; then
  install -Dm755 "${TESSERA_SRC_BIN}" "${ROOTFS_DIR}/usr/local/bin/tessera-client"
elif [[ "${REQUIRE_TESSERA:-0}" == "1" ]]; then
  echo "error: REQUIRE_TESSERA=1 but tessera-client binary not found (set TESSERA_BIN or place ${DL_CACHE}/tessera-client-${ARCH})" >&2
  exit 1
fi

if [[ -f "${ROOTFS_DIR}/opt/clash-party/resources/files/geosite.dat" ]]; then
  ln -sfn /opt/clash-party/resources/files/geosite.dat "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat"
elif [[ "${USE_CACHE}" == "1" && -f "${DL_CACHE}/geosite.dat" ]]; then
  cp -f "${DL_CACHE}/geosite.dat" "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat"
else
  curl -fsSL "https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/geosite.dat" \
    -o "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat" || true
  if [[ "${USE_CACHE}" == "1" && -f "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat" ]]; then
    cp -f "${ROOTFS_DIR}/etc/ppgw/GeoSite.dat" "${DL_CACHE}/geosite.dat"
  fi
fi

echo "[4/6] Applying appliance overlay configs, HDMI Console TUI & initramfs hooks..."
cp -r --preserve=mode,timestamps,links "${BUILDER_DIR}/overlay/." "${ROOTFS_DIR}/"
chown 0:0 "${ROOTFS_DIR}" "${ROOTFS_DIR}/etc" "${ROOTFS_DIR}/usr"
chmod 0755 \
  "${ROOTFS_DIR}/usr/local/bin/nft" \
  "${ROOTFS_DIR}/usr/local/bin/ppgw-net-bootstrap" \
  "${ROOTFS_DIR}/usr/local/bin/ppgw-emergency-reset" \
  "${ROOTFS_DIR}/usr/local/bin/ppgw-console-tui" \
  "${ROOTFS_DIR}/usr/local/bin/ppgw-zram-setup" \
  "${ROOTFS_DIR}/etc/initramfs-tools/hooks/ppgw-tools" \
  "${ROOTFS_DIR}/etc/initramfs-tools/scripts/local-bottom/ppgw-overlay"
ln -sfn ppgw-console-tui "${ROOTFS_DIR}/usr/local/bin/ppgw-console"

if [[ "${EDITION}" == "web" ]]; then
  rm -rf \
    "${ROOTFS_DIR}/etc/X11" \
    "${ROOTFS_DIR}/etc/lightdm" \
    "${ROOTFS_DIR}/etc/xdg/openbox" \
    "${ROOTFS_DIR}/etc/systemd/system/lightdm.service.d"
else
  chmod 0755 "${ROOTFS_DIR}/etc/xdg/openbox/autostart"
fi

rm -f "${ROOTFS_DIR}/usr/sbin/policy-rc.d"

chroot "${ROOTFS_DIR}" env DEBIAN_FRONTEND=noninteractive EDITION="${EDITION}" /bin/bash -eux <<'EOS'
if [[ "${EDITION}" == "kiosk" ]]; then
  echo "/opt/clash-party" > /etc/ld.so.conf.d/clash-party.conf
  ldconfig
  for appbin in /opt/clash-party/mihomo-party /opt/clash-party/clash-party; do
    if [[ -f "${appbin}" && ! -L "${appbin}" ]]; then
      setcap -r "${appbin}" 2>/dev/null || true
    fi
  done
else
  ldconfig
fi

for bin in /usr/local/bin/sniffbox /usr/local/bin/sb-agent; do
  if ! ldd_out="$(ldd -r "${bin}" 2>&1)" || grep -Eq "not found|undefined symbol" <<<"${ldd_out}"; then
    echo "error: ${bin} failed Debian 12 dynamic link check:" >&2
    echo "${ldd_out}" >&2
    exit 1
  fi
done
/usr/local/bin/sniffbox --version
if [[ "${EDITION}" == "web" ]]; then
  /opt/clash-party/node --version
fi

for corebin in /opt/clash-party/resources/sidecar/mihomo-smart /opt/clash-party/resources/sidecar/mihomo /opt/clash-party/resources/sidecar/mihomo-alpha; do
  if [[ -x "${corebin}" && ! -L "${corebin}" ]]; then
    setcap 'cap_net_bind_service,cap_net_admin,cap_net_raw=+ep' "${corebin}" || true
  fi
done

if [[ -e /usr/sbin/nft ]]; then
  nft_real="$(readlink -f /usr/sbin/nft)"
  if [[ -n "${nft_real}" && -f "${nft_real}" ]]; then
    chown root:ppgw-admin "${nft_real}"
    chmod 0750 "${nft_real}"
    setcap 'cap_net_admin,cap_net_raw=+ep' "${nft_real}" || true
  fi
fi

# Prune non-gateway kernel subsystems (audio, webcam/TV, Wi-Fi, Bluetooth, InfiniBand, discrete gaming GPUs)
for kdir in /lib/modules/*; do
  [[ -d "${kdir}/kernel" ]] || continue
  kver="$(basename "${kdir}")"
  rm -rf \
    "${kdir}/kernel/sound" \
    "${kdir}/kernel/drivers/media" \
    "${kdir}/kernel/drivers/infiniband" \
    "${kdir}/kernel/drivers/bluetooth" \
    "${kdir}/kernel/drivers/net/wireless" \
    "${kdir}/kernel/drivers/iio" \
    "${kdir}/kernel/drivers/isdn" \
    "${kdir}/kernel/drivers/firewire" \
    "${kdir}/kernel/drivers/thunderbolt" \
    "${kdir}/kernel/drivers/gpu/drm/amd" \
    "${kdir}/kernel/drivers/gpu/drm/nouveau" \
    "${kdir}/kernel/drivers/gpu/drm/radeon" \
    "${kdir}/kernel/net/bluetooth" \
    "${kdir}/kernel/net/mac80211" \
    "${kdir}/kernel/net/wireless" \
    "${kdir}/kernel/lib/test_bpf.ko" \
    "${kdir}"/kernel/drivers/block/floppy.ko* \
    "${kdir}"/kernel/drivers/hid/wacom.ko* \
    "${kdir}"/kernel/drivers/hid/hid-playstation.ko* \
    "${kdir}"/kernel/drivers/hid/hid-nintendo.ko* \
    "${kdir}"/kernel/drivers/hid/hid-steam.ko* \
    "${kdir}"/kernel/drivers/hid/hid-wiimote.ko* \
    "${kdir}"/kernel/drivers/hid/hid-roccat* \
    "${kdir}/kernel/drivers/hid/surface-hid" \
    "${kdir}/kernel/drivers/hid/amd-sfh-hid" \
    "${kdir}/kernel/drivers/hid/intel-ish-hid"
  depmod -a "${kver}"
done

mkdir -p /etc/ppgw/tessera
chown -R tessera:tessera /etc/ppgw/tessera
chmod 0750 /etc/ppgw/tessera
printf '# Appliance default upstream DNS (managed by sb-agent)\nnameserver 223.5.5.5\nnameserver 119.29.29.29\n' > /etc/resolv.conf

systemctl enable ppgw-agent.service ppgw-sniffbox.service ppgw-tessera.service ppgw-clash-headless.service ppgw-zram.service
# NTP sync is load-bearing: SS2022 upstreams reject handshakes when the clock drifts >30s.
test -x /usr/lib/systemd/systemd-timesyncd
systemctl is-enabled systemd-timesyncd.service
systemctl mask systemd-networkd-wait-online.service e2scrub_reap.service e2scrub_all.timer apt-daily.timer apt-daily-upgrade.timer || true
update-initramfs -c -k all
INITRD_CHECK="$(ls -1 /boot/initrd.img-* | sort -V | tail -n1)"
INITRD_FILES="$(lsinitramfs "${INITRD_CHECK}")"
grep -q "scripts/local-bottom/ppgw-overlay" <<<"${INITRD_FILES}"
grep -Eq "(^|/)grep$" <<<"${INITRD_FILES}"
grep -Eq "(^|/)growpart$" <<<"${INITRD_FILES}"

# Trim redundant licenses, unused locale packs (keep English & Chinese), CJK Serif fonts, docs & APT binary caches
rm -f /opt/clash-party/LICENSES.chromium.html /opt/clash-party/LICENSE.electron.txt
if [[ -d /opt/clash-party/locales ]]; then
  find /opt/clash-party/locales -maxdepth 1 -type f -name '*.pak' \
    ! -name 'en-US.pak' ! -name 'en-GB.pak' ! -name 'zh-CN.pak' ! -name 'zh-TW.pak' -delete
fi
rm -f /usr/share/fonts/opentype/noto/NotoSerifCJK-*.ttc
command -v fc-cache >/dev/null 2>&1 && fc-cache -f || true
rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/lintian/*
if [[ -d /usr/share/locale ]]; then
  find /usr/share/locale -mindepth 1 -maxdepth 1 -type d \
    ! -name 'en*' ! -name 'zh*' ! -name 'C*' -exec rm -rf {} +
fi
rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial /var/cache/apt/*.bin /var/lib/apt/lists/* /tmp/* /var/tmp/*
EOS

unmount_chroot_vfs
trap - EXIT

if [[ "${EDITION}" == "web" ]]; then
  OUT_VMLINUZ="${OUT_DIR}/vmlinuz-web"
  OUT_INITRD="${OUT_DIR}/initrd-web.img"
  OUT_SQUASHFS="${OUT_DIR}/rootfs-web.squashfs"
else
  OUT_VMLINUZ="${OUT_DIR}/vmlinuz"
  OUT_INITRD="${OUT_DIR}/initrd.img"
  OUT_SQUASHFS="${OUT_DIR}/rootfs.squashfs"
fi

echo "[5/6] Extracting kernel + initrd and compressing SquashFS (edition=${EDITION}, zstd level ${SQUASHFS_LEVEL})..."
VMLINUZ="$(ls -1 "${ROOTFS_DIR}"/boot/vmlinuz-* | sort -V | tail -n1)"
INITRD="$(ls -1 "${ROOTFS_DIR}"/boot/initrd.img-* | sort -V | tail -n1)"
cp -f "${VMLINUZ}" "${OUT_VMLINUZ}"
cp -f "${INITRD}" "${OUT_INITRD}"

# Keep empty VFS/overlay mountpoint directories inside SquashFS while excluding their build-time contents
mkdir -p \
  "${ROOTFS_DIR}/boot" \
  "${ROOTFS_DIR}/proc" \
  "${ROOTFS_DIR}/sys" \
  "${ROOTFS_DIR}/dev" \
  "${ROOTFS_DIR}/run" \
  "${ROOTFS_DIR}/tmp" \
  "${ROOTFS_DIR}/data" \
  "${ROOTFS_DIR}/rom" \
  "${ROOTFS_DIR}/mnt/system"
chmod 1777 "${ROOTFS_DIR}/tmp"

rm -f "${OUT_SQUASHFS}"
mksquashfs "${ROOTFS_DIR}" "${OUT_SQUASHFS}" \
  -comp zstd -Xcompression-level "${SQUASHFS_LEVEL}" -processors "$(nproc)" -noappend \
  -wildcards -e 'boot/*' 'proc/*' 'sys/*' 'dev/*' 'run/*' 'tmp/*'
rm -rf "${ROOTFS_DIR}"

echo "[6/6] Rootfs SquashFS ready at ${OUT_SQUASHFS}"

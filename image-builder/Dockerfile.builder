FROM debian:12-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    debootstrap \
    mmdebstrap \
    squashfs-tools \
    dosfstools \
    e2fsprogs \
    gdisk \
    parted \
    kpartx \
    udev \
    util-linux \
    grub-common \
    grub2-common \
    grub-pc-bin \
    grub-efi-amd64-bin \
    mtools \
    xorriso \
    cpio \
    qemu-utils \
    gzip \
    xz-utils \
    zstd \
    jq \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
CMD ["/bin/bash"]

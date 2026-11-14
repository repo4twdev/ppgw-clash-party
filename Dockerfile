# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM node:24-bookworm AS web-builder
WORKDIR /src/clash-party

RUN corepack enable && (corepack prepare pnpm@11.8.0 --activate || npm install -g pnpm@11.8.0)

COPY clash-party/package.json clash-party/pnpm-lock.yaml clash-party/pnpm-workspace.yaml ./
COPY clash-party/patches ./patches
COPY clash-party/src/native/sysproxy ./src/native/sysproxy

RUN pnpm install --ignore-scripts --frozen-lockfile || pnpm install --ignore-scripts --no-frozen-lockfile

COPY clash-party/ ./

RUN PPGW_WEB_ONLY=true pnpm exec electron-vite build

FROM --platform=$BUILDPLATFORM node:24-bookworm AS sidecar-fetcher
ARG TARGETARCH
WORKDIR /src/clash-party

COPY --from=web-builder /src/clash-party/node_modules ./node_modules
COPY clash-party/package.json ./package.json
COPY clash-party/scripts/prepare.mjs ./scripts/prepare.mjs

RUN case "${TARGETARCH}" in \
      amd64) PREPARE_ARCH="x64" ;; \
      arm64) PREPARE_ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && node scripts/prepare.mjs "--${PREPARE_ARCH}" --smart-only \
    && chmod 0755 extra/sidecar/mihomo-smart \
    && ln -sfn mihomo-smart extra/sidecar/mihomo \
    && ln -sfn mihomo-smart extra/sidecar/mihomo-alpha

FROM node:24-bookworm-slim AS runtime
ARG TARGETARCH

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      tini \
      gosu \
      ca-certificates \
      curl \
      iproute2 \
      iputils-ping \
      procps \
      bsdutils \
      tar \
      tzdata \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/clash-party

COPY --from=web-builder /src/clash-party/out/main /opt/clash-party/out/main
COPY --from=web-builder /src/clash-party/out/renderer /opt/clash-party/out/renderer
COPY --from=sidecar-fetcher /src/clash-party/extra/sidecar /opt/clash-party/resources/sidecar
COPY --from=sidecar-fetcher /src/clash-party/extra/files /opt/clash-party/resources/files
COPY docker/entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh \
    /opt/clash-party/resources/sidecar/mihomo-smart \
    && ln -sfn mihomo-smart /opt/clash-party/resources/sidecar/mihomo \
    && ln -sfn mihomo-smart /opt/clash-party/resources/sidecar/mihomo-alpha \
    && mkdir -p /data/auth

ENV PPGW_DOCKER=1 \
    PPGW_WEB_ONLY=true \
    PPGW_DATA_DIR=/data \
    PPGW_WEB_PORT=8080 \
    NODE_ENV=production \
    TZ=Asia/Shanghai

VOLUME ["/data"]
EXPOSE 8080/tcp 7890/tcp 7890/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PPGW_WEB_PORT:-8080}/api/auth/status" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "/opt/clash-party/out/main/headless-server.cjs"]

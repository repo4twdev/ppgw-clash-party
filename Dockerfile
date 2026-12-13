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
    && chmod 0755 extra/sidecar/mihomo extra/sidecar/mihomo-smart

FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS tessera-builder
ARG TARGETARCH
ARG TESSERA_REPO=""
ARG TESSERA_REF="main"
ARG GOPROXY="https://goproxy.cn,https://proxy.golang.org,direct"

COPY docker/tessera-bin/ /prebuilt/
RUN --mount=type=secret,id=tessera_token \
    mkdir -p /out && \
    if [ -f "/prebuilt/tessera-client-${TARGETARCH}" ]; then \
      cp "/prebuilt/tessera-client-${TARGETARCH}" /out/tessera-client; \
    elif [ -n "${TESSERA_REPO}" ]; then \
      apk add --no-cache git ca-certificates && \
      GIT_AUTH_ARG="" && \
      if [ -s /run/secrets/tessera_token ]; then \
        TOKEN="$(tr -d '\r\n' < /run/secrets/tessera_token)" && \
        AUTH_B64="$(printf 'x-access-token:%s' "${TOKEN}" | base64 | tr -d '\r\n')" && \
        GIT_AUTH_ARG="Authorization: Basic ${AUTH_B64}"; \
      fi && \
      if [ -n "${GIT_AUTH_ARG}" ]; then \
        git -c "http.extraHeader=${GIT_AUTH_ARG}" clone --depth 1 --branch "${TESSERA_REF}" "${TESSERA_REPO}" /tessera; \
      else \
        git clone --depth 1 --branch "${TESSERA_REF}" "${TESSERA_REPO}" /tessera; \
      fi && \
      cd /tessera && \
      for attempt in 1 2 3; do go mod download && break; sleep 2; done && \
      CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o /out/tessera-client ./cmd/tessera-client; \
    fi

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
COPY --from=tessera-builder /out /tmp/tessera-out
COPY docker/entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh \
    /opt/clash-party/resources/sidecar/mihomo \
    /opt/clash-party/resources/sidecar/mihomo-smart \
    && if [ -f /tmp/tessera-out/tessera-client ]; then mv /tmp/tessera-out/tessera-client /usr/local/bin/tessera-client && chmod 0755 /usr/local/bin/tessera-client; fi \
    && rm -rf /tmp/tessera-out \
    && mkdir -p /data/auth /data/tessera

ENV PPGW_DOCKER=1 \
    PPGW_WEB_ONLY=true \
    PPGW_DATA_DIR=/data \
    PPGW_WEB_PORT=8080 \
    PPGW_CORE_GOGC=50 \
    NODE_OPTIONS=--max-old-space-size=256 \
    NODE_ENV=production \
    TZ=Asia/Shanghai

VOLUME ["/data"]
EXPOSE 8080/tcp 7890/tcp 7890/udp 10800/tcp 10800/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PPGW_WEB_PORT:-8080}/api/auth/status" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "/opt/clash-party/out/main/headless-server.cjs"]

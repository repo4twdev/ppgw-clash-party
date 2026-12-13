#!/usr/bin/env bash
set -euo pipefail

export PPGW_DOCKER="${PPGW_DOCKER:-1}"
export PPGW_WEB_ONLY="${PPGW_WEB_ONLY:-true}"
export PPGW_DATA_DIR="${PPGW_DATA_DIR:-/data}"
export PPGW_WEB_PORT="${PPGW_WEB_PORT:-8080}"
export NODE_ENV="${NODE_ENV:-production}"

mkdir -p "${PPGW_DATA_DIR}/auth" "${PPGW_DATA_DIR}/tessera"
rm -f "${PPGW_MIHOMO_SOCK:-/tmp/ppgw-mihomo.sock}"

if [ "$(id -u)" = "0" ] && { [ -n "${PUID:-}" ] || [ -n "${PGID:-}" ]; }; then
  TARGET_UID="${PUID:-0}"
  TARGET_GID="${PGID:-0}"

  if ! [[ "${TARGET_UID}" =~ ^[0-9]+$ ]] || ! [[ "${TARGET_GID}" =~ ^[0-9]+$ ]]; then
    echo "[entrypoint] PUID and PGID must be non-negative integers (got PUID='${TARGET_UID}' PGID='${TARGET_GID}')" >&2
    exit 1
  fi

  if [ "${TARGET_UID}" != "0" ] || [ "${TARGET_GID}" != "0" ]; then
    if ! getent group "${TARGET_GID}" >/dev/null 2>&1; then
      groupadd -g "${TARGET_GID}" ppgw
    fi
    if ! getent passwd "${TARGET_UID}" >/dev/null 2>&1; then
      useradd -u "${TARGET_UID}" -g "${TARGET_GID}" -d "${PPGW_DATA_DIR}" -M -s /bin/bash ppgw
    fi
    chown -R "${TARGET_UID}:${TARGET_GID}" "${PPGW_DATA_DIR}"
    export HOME="${PPGW_DATA_DIR}"
    exec gosu "${TARGET_UID}:${TARGET_GID}" "$@"
  fi
fi

exec "$@"


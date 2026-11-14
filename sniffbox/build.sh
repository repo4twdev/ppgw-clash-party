#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

ARCH="${ARCH:-amd64}"
case "$ARCH" in
  amd64|x86_64|x64)
    DEFAULT_TARGET="x86_64-unknown-linux-musl"
    ;;
  arm64|aarch64)
    DEFAULT_TARGET="aarch64-unknown-linux-musl"
    ;;
  *)
    echo "error: unsupported ARCH '$ARCH' (supported: amd64, arm64)" >&2
    exit 1
    ;;
esac

TARGET="${TARGET:-$DEFAULT_TARGET}"
PROFILE="${PROFILE:-release}"

echo ">>> cargo update"
cargo update

echo ">>> cargo test --workspace --locked (gate: build aborts on failure)"
cargo test --workspace --locked

cargo build -p sniffbox --locked --profile "$PROFILE" --target "$TARGET"

BIN="${CARGO_TARGET_DIR:-target}/$TARGET/$PROFILE/sniffbox"
strip "$BIN" 2>/dev/null || true
echo ">>> produced $BIN ($(( $(stat -c %s "$BIN") / 1024 )) KB)"

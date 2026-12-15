#!/usr/bin/env bash
# 下载官方 frp android_arm64 预编译包并替换模块 bin/frpc + bin/frps。
# 官方 android_arm64 资产已带 /system/bin/linker64 解释器（GOOS=android），无需重编 frp 本体。
#
# 用法：
#   scripts/fetch-frp.sh                     # 默认 v0.72.1
#   FRP_VERSION=0.72.1 scripts/fetch-frp.sh
#   GITHUB_MIRROR= scripts/fetch-frp.sh      # 不使用镜像，直连 GitHub
set -euo pipefail

FRP_VERSION="${FRP_VERSION:-0.72.1}"
ASSET="frp_${FRP_VERSION}_android_arm64.tar.gz"
URL="https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/${ASSET}"
SHA_URL="https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_sha256_checksums.txt"
MIRROR="${GITHUB_MIRROR-https://github.skymew.cloud/}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fetch() {
    curl -fsSL --retry 3 --max-time 300 "$1" -o "$2"
}

if ! fetch "$URL" "$TMP/$ASSET"; then
    [ -n "$MIRROR" ] || { echo "[fetch-frp] download failed: $URL"; exit 1; }
    echo "[fetch-frp] direct download failed, retry via mirror ${MIRROR}"
    fetch "${MIRROR}${URL}" "$TMP/$ASSET"
fi
if ! fetch "$SHA_URL" "$TMP/frp_sha256_checksums.txt"; then
    [ -n "$MIRROR" ] || { echo "[fetch-frp] checksum download failed"; exit 1; }
    fetch "${MIRROR}${SHA_URL}" "$TMP/frp_sha256_checksums.txt"
fi

want="$(awk -v f="$ASSET" '$2 == f { print $1 }' "$TMP/frp_sha256_checksums.txt" | head -n1)"
[ -n "$want" ] || { echo "[fetch-frp] checksum entry not found for $ASSET"; exit 1; }

# 官方 checksums 固定值（可被 FRP_ASSET_SHA256 覆盖）
PINNED_SHA="${FRP_ASSET_SHA256:-}"
if [ -z "$PINNED_SHA" ] && [ "$FRP_VERSION" = "0.72.1" ]; then
    PINNED_SHA="a95027c8c582a26d362350f30e1162ff314fdd15bfd41a642cda9cf24fccec43"
fi
if [ -n "$PINNED_SHA" ] && [ "$want" != "$PINNED_SHA" ]; then
    echo "[fetch-frp] checksums.txt entry mismatch: want=$want pinned=$PINNED_SHA"
    exit 1
fi

got="$(sha256sum "$TMP/$ASSET" | awk '{print $1}')"
if [ "$want" != "$got" ]; then
    echo "[fetch-frp] sha256 mismatch: want=$want got=$got"
    exit 1
fi

tar xzf "$TMP/$ASSET" -C "$TMP"
SRC="$TMP/frp_${FRP_VERSION}_android_arm64"
for f in frpc frps; do
    install -m 0755 "$SRC/$f" "$ROOT/bin/$f"
done
file "$ROOT/bin/frpc" "$ROOT/bin/frps"
echo "[fetch-frp] OK: bin/frpc + bin/frps = frp v${FRP_VERSION} android_arm64 (sha256 ${got})"

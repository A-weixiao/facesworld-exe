#!/usr/bin/env bash
# 一键构建 Linux 版：构建编辑器 → cargo 构建 → 组装便携目录与 tar.gz。
#
# 用法（仓库根目录）：
#   bash scripts/build-linux.sh [--arch x64|arm64] [--skip-editor]
#
# 需要：Node.js 20+、Rust stable（会按需 rustup target add）、GTK3 / WebKitGTK 4.1 开发包、pkg-config、C 编译器。
# Ubuntu / Debian 安装依赖：
#   sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev libgdk-pixbuf-2.0-dev \
#        libssl-dev
#   （libssl-dev 仅 cargo 拉取时部分构建脚本可能用到；运行时不依赖 OpenSSL。）
set -euo pipefail
cd "$(dirname "$0")/.."
REPO_ROOT="$(pwd)"
ARCH="x64"
SKIP_EDITOR=0
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="${2:-}"; shift 2 ;;
    --skip-editor) SKIP_EDITOR=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$ARCH" in
  x64) TARGET="x86_64-unknown-linux-gnu" ;;
  arm64) TARGET="aarch64-unknown-linux-gnu" ;;
  *) echo "unsupported arch: $ARCH（只支持 x64 / arm64）" >&2; exit 1 ;;
esac

if [ "$SKIP_EDITOR" != "1" ]; then
  ( cd "$REPO_ROOT/editor" && npm ci --no-audit --no-fund && npm run build )
fi
( cd "$REPO_ROOT" && bash scripts/bundle-linux.sh --target "$TARGET" )

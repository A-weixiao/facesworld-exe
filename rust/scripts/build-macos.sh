#!/bin/bash
# 一键构建 macOS 版：构建编辑器 → cargo 构建 → 组装 .app 与 zip。
#
# 用法（仓库根目录）：
#   bash rust/scripts/build-macos.sh [--arch arm64|x64] [--skip-editor]
#
# 需要：Node.js 20+、Rust stable（会按需 rustup target add）、Xcode Command Line Tools。
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO_ROOT="$(pwd)"
ARCH="arm64"
SKIP_EDITOR=0
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="${2:-}"; shift 2 ;;
    --skip-editor) SKIP_EDITOR=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$ARCH" in
  arm64) TARGET="aarch64-apple-darwin" ;;
  x64) TARGET="x86_64-apple-darwin" ;;
  *) echo "unsupported arch: $ARCH（只支持 arm64 / x64）" >&2; exit 1 ;;
esac

if [ "$SKIP_EDITOR" != "1" ]; then
  ( cd "$REPO_ROOT/editor" && npm ci --no-audit --no-fund && npm run build )
fi
( cd "$REPO_ROOT/rust" && bash scripts/bundle-macos.sh --target "$TARGET" )
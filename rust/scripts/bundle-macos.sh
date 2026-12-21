#!/bin/bash
# 把 cargo 构建产物组装成 Face's World.app（macOS）。
#
# 用法（在仓库的 rust/ 目录下）：
#   scripts/bundle-macos.sh [--target aarch64-apple-darwin|x86_64-apple-darwin] [--skip-build]
#
# 输出：
#   dist/macos/Face's World.app        应用包（ad-hoc 签名，可直接在本机运行）
#   dist/macos/<version>-macos-<arch>.zip  分发包（zip 保留可执行权限与符号链接）
#
# 说明：
#   · 版本号取自 Cargo.toml 的 package.version（当前 1.0.8-alpha）。
#   · 未做 Developer ID 签名与公证：首次打开需在「系统设置 → 隐私与安全性」里放行，
#     或执行 `xattr -dr com.apple.quarantine "/Applications/Face's World.app"`。
#   · 编辑器产物 editor/src/dist 在编译时由 build.rs 内嵌进可执行文件，运行时不落盘。
set -euo pipefail

cd "$(dirname "$0")/.."
RUST_DIR="$(pwd)"
REPO_ROOT="$(cd .. && pwd)"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n 1)"
# CFBundleShortVersionString 要求纯数字点分版本（如 1.0.8）；-alpha 等预发布后缀只用于 zip 文件名
PLIST_VERSION="${VERSION%%-*}"
TARGET=""
SKIP_BUILD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "bundle-macos.sh 只能在 macOS 上运行（需要 lipo / codesign / ditto）。" >&2
  exit 1
fi

if [ -z "$TARGET" ]; then
  case "$(uname -m)" in
    arm64) TARGET="aarch64-apple-darwin" ;;
    x86_64) TARGET="x86_64-apple-darwin" ;;
    *) echo "unsupported host arch: $(uname -m)" >&2; exit 1 ;;
  esac
fi
case "$TARGET" in
  aarch64-apple-darwin) ARCH="arm64" ;;
  x86_64-apple-darwin) ARCH="x64" ;;
  *) echo "unsupported target: $TARGET" >&2; exit 1 ;;
esac

if [ ! -f "$REPO_ROOT/editor/src/dist/index.html" ]; then
  echo "缺少 editor/src/dist/index.html：请先在 editor/ 下运行 npm run build" >&2
  exit 1
fi

if [ "$SKIP_BUILD" != "1" ]; then
  if command -v rustup >/dev/null 2>&1 && ! rustup target list --installed | grep -q "^$TARGET$"; then
    rustup target add "$TARGET"
  fi
  cargo build --release --target "$TARGET"
fi

BIN="$RUST_DIR/target/$TARGET/release/FacesWorld"
if [ ! -f "$BIN" ]; then
  echo "找不到构建产物：$BIN" >&2
  exit 1
fi

OUT_DIR="$RUST_DIR/dist/macos"
APP="$OUT_DIR/Face's World.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/FacesWorld"
chmod +x "$APP/Contents/MacOS/FacesWorld"
sed "s/__VERSION__/$PLIST_VERSION/g" "$RUST_DIR/Info.plist" > "$APP/Contents/Info.plist"

# 应用图标：用 macOS 自带的 iconutil 从 AppIcon.icns（若提供）或 icon.svg 生成。
if [ -f "$RUST_DIR/AppIcon.icns" ]; then
  cp "$RUST_DIR/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
else
  # 没有 .icns 时用系统图标服务的默认处理；不阻塞构建
  :
fi
if [ -f "$APP/Contents/Resources/AppIcon.icns" ]; then
  /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string AppIcon" "$APP/Contents/Info.plist" || true
fi

# ad-hoc 签名（Apple Silicon 要求可执行文件至少带 ad-hoc 签名）
codesign --force --deep --sign - "$APP" >/dev/null
codesign --verify --deep --strict "$APP"

ZIP="$OUT_DIR/$VERSION-macos-$ARCH.zip"
rm -f "$ZIP"
# ditto 会保留可执行位、扩展属性与符号链接；用 zip 便于上传 GitHub Release 资产
( cd "$OUT_DIR" && ditto -c -k --sequesterRsrc --keepParent "Face's World.app" "$ZIP" )

echo "Built: $APP"
echo "Package: $ZIP"
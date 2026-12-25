#!/usr/bin/env bash
# 把 cargo 构建产物组装成 Linux 分发目录与 tar.gz 便携包。
#
# 用法（在仓库根目录下）：
#   bash scripts/bundle-linux.sh [--target x86_64-unknown-linux-gnu|aarch64-unknown-linux-gnu] [--skip-build]
#
# 输出：
#   dist/linux/FacesWorld-linux-<arch>/            可直接运行的便携目录
#     ├── FacesWorld                               可执行文件（编辑器资源已内嵌，运行时无需解压）
#     ├── facesworld                               启动脚本（定位自身目录后 exec 主程序）
#     ├── cc.gn0.facesworld.desktop                桌面入口（可复制到 ~/.local/share/applications/）
#     ├── cc.gn0.facesworld.svg                     矢量图标
#     ├── icons/hicolor/<size>x<size>/apps/cc.gn0.facesworld.png
#     ├── resourcepacks/                           用户资源包目录（随包为空，安装时放 .zip / 目录）
#     ├── README.md                                便携包说明（安装、快捷键、数据位置）
#     └── install-desktop.sh                       可选：为当前用户安装桌面菜单项（不复制程序、不改系统目录）
#   dist/linux/<version>-linux-<arch>.tar.gz       分发包（保留可执行位与符号链接）
#
# 说明：
#   · 版本号取自仓库根 Cargo.toml 的 package.version（与 Windows / macOS 同一版本号）。
#   · 用户数据不在便携目录里：${XDG_DATA_HOME:-~/.local/share}/FacesWorld/（resourcepacks、packs、window.json、
#     app-settings.json、webkit/ 等）；日志在 ${XDG_STATE_HOME:-~/.local/state}/FacesWorld/logs/。
#     设置环境变量 FACESWORLD_STATE_DIR 可把状态目录改到别处（例如放到 U 盘的 data/ 目录）。
#   · 运行依赖：GTK 3.24+、WebKitGTK 4.1（libwebkit2gtk-4.1-0）、libsoup-3.0、GLib/GDK-Pixbuf 与 X11 运行库。
#     不依赖系统 OpenSSL（HTTPS 使用 rustls + 内置根证书）。
#   · 仅支持 Linux x86_64 / aarch64，glibc 2.35+（Ubuntu 22.04+、Debian 12+、Fedora 36+ 等）。
set -euo pipefail

cd "$(dirname "$0")/.."
REPO_ROOT="$(pwd)"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n 1)"
TARGET=""
SKIP_BUILD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ "$(uname -s)" != "Linux" ]; then
  echo "bundle-linux.sh 只能在 Linux 上运行（需要 Linux 链接器与 WebKitGTK 开发包）。" >&2
  exit 1
fi

if [ -z "$TARGET" ]; then
  case "$(uname -m)" in
    x86_64) TARGET="x86_64-unknown-linux-gnu" ;;
    aarch64|arm64) TARGET="aarch64-unknown-linux-gnu" ;;
    *) echo "unsupported host arch: $(uname -m)" >&2; exit 1 ;;
  esac
fi
case "$TARGET" in
  x86_64-unknown-linux-gnu) ARCH="x64" ;;
  aarch64-unknown-linux-gnu) ARCH="arm64" ;;
  *) echo "unsupported target: $TARGET" >&2; exit 1 ;;
esac

if [ ! -f "$REPO_ROOT/editor/src/dist/index.html" ]; then
  echo "缺少 editor/src/dist/index.html：请先在 editor/ 下运行 npm ci && npm run build" >&2
  exit 1
fi

if [ "$SKIP_BUILD" != "1" ]; then
  if command -v rustup >/dev/null 2>&1 && ! rustup target list --installed | grep -q "^$TARGET$"; then
    rustup target add "$TARGET"
  fi
  cargo build --release --target "$TARGET"
fi

BIN="$REPO_ROOT/target/$TARGET/release/FacesWorld"
if [ ! -f "$BIN" ]; then
  echo "找不到构建产物：$BIN" >&2
  exit 1
fi
if ! file "$BIN" 2>/dev/null | grep -q 'ELF'; then
  echo "构建产物不是 Linux ELF 可执行文件：$BIN" >&2
  exit 1
fi

OUT_ROOT="$REPO_ROOT/dist/linux"
PKG="FacesWorld-linux-$ARCH"
OUT_DIR="$OUT_ROOT/$PKG"
TARBALL="$OUT_ROOT/$VERSION-linux-$ARCH.tar.gz"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/icons/hicolor" "$OUT_DIR/resourcepacks"

# 可执行文件：保留权限，不 strip 签名等扩展属性
install -m 0755 "$BIN" "$OUT_DIR/FacesWorld"

# 图标：由 editor/build-icons.mjs 从 logo.svg 生成的 hicolor PNG 阶梯，外加矢量 SVG
cp "$REPO_ROOT/editor/assets/logo.svg" "$OUT_DIR/cc.gn0.facesworld.svg"
if [ -d "$REPO_ROOT/src/icons/hicolor" ]; then
  cp -R "$REPO_ROOT/src/icons/hicolor/." "$OUT_DIR/icons/hicolor/"
else
  echo "缺少 src/icons/hicolor：请先在 editor/ 下运行 node build-icons.mjs --force" >&2
  exit 1
fi

# 启动脚本：解析符号链接所在目录后 exec 主程序；参数原样透传（如指定站点地址）
cat > "$OUT_DIR/facesworld" <<'EOF'
#!/bin/sh
# Face's World Linux 启动脚本：定位便携目录里的 FacesWorld 并 exec（参数透传，例如自定义站点地址）
set -eu
SELF="$0"
# 若通过符号链接启动（例如 ~/.local/bin/facesworld -> 便携目录/facesworld），解析到真实位置
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"
exec "$DIR/FacesWorld" "$@"
EOF
chmod 0755 "$OUT_DIR/facesworld"

# 桌面入口：Exec 指向便携目录的绝对路径不可移植，因此先写相对可执行名；
# install-desktop.sh 会按实际安装位置重写 Exec 与 Icon。
cat > "$OUT_DIR/cc.gn0.facesworld.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Version=1.0
Name=Face's World
Name[zh_CN]=Face's World 维基
Comment=Face's World 维基与编辑器
Comment[zh_CN]=Face's World 维基与代码编辑器桌面端
Exec=facesworld %u
Icon=cc.gn0.facesworld
Terminal=false
Categories=Network;Office;TextEditor;
StartupWMClass=FacesWorld
StartupNotify=true
MimeType=text/html;text/css;application/javascript;
EOF
chmod 0644 "$OUT_DIR/cc.gn0.facesworld.desktop"

# 可选的用户级桌面集成：只写 ~/.local/share/applications 与 ~/.local/share/icons，不需要 root。
cat > "$OUT_DIR/install-desktop.sh" <<'EOF'
#!/bin/sh
# 为当前用户安装桌面菜单项（可选）。不复制程序，不写系统目录，不修改开机自启。
# 卸载：rm -f ~/.local/share/applications/cc.gn0.facesworld.desktop，并删除下面 icons 目录里的同名图标。
set -eu
SELF="$0"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
APPS="$DATA/applications"
ICONS="$DATA/icons/hicolor"
mkdir -p "$APPS" "$ICONS"
# 按 Desktop Entry 规范转义 Exec 路径（含空格 / $ / % 等）
EXEC=$(printf '%s' "$DIR/facesworld" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g' -e 's/%/%%/g')
sed -e "s|^Exec=facesworld %u$|Exec=\"$EXEC\" %u|" -e "s|^Icon=cc.gn0.facesworld$|Icon=$DIR/cc.gn0.facesworld.svg|" \
  "$DIR/cc.gn0.facesworld.desktop" > "$APPS/cc.gn0.facesworld.desktop"
cp -R "$DIR/icons/hicolor/." "$ICONS/"
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS" >/dev/null 2>&1 || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f "$ICONS" >/dev/null 2>&1 || true
echo "已安装桌面菜单项：$APPS/cc.gn0.facesworld.desktop"
echo "程序仍在便携目录：$DIR/FacesWorld"
EOF
chmod 0755 "$OUT_DIR/install-desktop.sh"

# 便携包内说明（随版本生成，保证版本号与包一致）
cat > "$OUT_DIR/README.md" <<EOF
# Face's World $VERSION（Linux $ARCH 便携包）

维基与编辑器桌面端。可执行文件已内嵌完整编辑器前端（Monaco、语言 Worker、图标字体），运行时不需要联网解压。

## 运行

\`\`\`sh
./facesworld                  # 默认打开 https://facesworld.gn0.cc
./facesworld https://预览地址   # 指定站点地址（与 Windows / macOS 相同）
\`\`\`

可选桌面菜单项：\`./install-desktop.sh\`（只写当前用户的 \`~/.local/share/applications\` 与图标目录）。
卸载：删除本目录；用户数据在下面的目录里，不会被自动删除。

## 运行依赖

- GTK 3.24+、WebKitGTK 4.1（\`libwebkit2gtk-4.1-0\`）、libsoup 3、GDK-Pixbuf、GLib、X11 运行库（XWayland 下也可运行）
- x86_64 或 aarch64，glibc 2.35+（Ubuntu 22.04+、Debian 12+、Fedora 36+、Arch 等）
- 不依赖系统 OpenSSL：HTTPS 使用 rustls + 内置 WebPKI 根证书

Ubuntu / Debian 安装运行库：

\`\`\`sh
sudo apt install libgtk-3-0 libwebkit2gtk-4.1-0 libgdk-pixbuf-2.0-0
\`\`\`

## 快捷键

| 按键 | 作用 |
|---|---|
| Ctrl+E | 在维基与编辑器之间切换 |
| Ctrl+R | 刷新当前视图 |
| Ctrl+Home | 回到首页 |
| F11 | 切换全屏 |
| Ctrl+Shift+Q | 退出（有未保存改动会先确认） |
| Ctrl+S / Ctrl+Shift+P 等 | 编辑器自身的命令（与 Windows / macOS 相同） |

菜单栏还提供 文件 / 编辑 / 视图 / 站点 菜单（站点菜单可直达沙盒站、下载站、职员站等）。

## 用户数据位置

| 内容 | 路径 |
|---|---|
| 窗口状态、应用设置 | \`\${XDG_DATA_HOME:-~/.local/share}/FacesWorld/\` |
| 用户安装的资源包 | \`~/.local/share/FacesWorld/resourcepacks/\`（也可放便携目录的 \`resourcepacks/\`） |
| 资源包解压缓存 | \`~/.local/share/FacesWorld/packs/\` |
| 诊断日志（4 × 512 KB 滚动） | \`\${XDG_STATE_HOME:-~/.local/state}/FacesWorld/logs/app.log\` |
| 登录态 / 站点数据 | \`~/.local/share/FacesWorld/webkit/\` 与 \`webkit-editor/\`（WebKitGTK 管理） |
| 开机自启（设置开启时） | \`\${XDG_CONFIG_HOME:-~/.config}/autostart/cc.gn0.facesworld.autostart.desktop\` |

设置环境变量 \`FACESWORLD_STATE_DIR\` 可把状态目录（窗口状态、应用设置、资源包、WebView 数据）改到别处（例如 U 盘的 \`data\` 目录）；
资源包解压缓存始终在 \`\${XDG_DATA_HOME:-~/.local/share}/FacesWorld/packs/\`，与安装位置无关。
EOF

# 打包：tar 保留可执行位、符号链接与目录结构；不包含用户数据
rm -f "$TARBALL"
( cd "$OUT_ROOT" && tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$TARBALL" "$PKG" )

echo "Built: $OUT_DIR/FacesWorld"
echo "Package: $TARBALL"

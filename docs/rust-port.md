# Rust 桌面外壳（仓库根 crate）：Windows + macOS + Linux

Rust 外壳现支持三个平台，共用同一份编辑器产物（`editor/src/dist`）与站点契约：

| 平台 | 宿主实现 | WebView 引擎 | 状态 |
|---|---|---|---|
| Windows | `src/win.rs` + `host.rs` / `menu.rs` / `titlebar.rs` | WebView2（`windows` + `webview2-com`） | 与原行为一致 |
| macOS（11+） | `src/mac.rs` | WKWebView（`wry` + `tao` + `objc2-app-kit`） | 首版，已配置 macOS CI 构建 |
| Linux（x64；arm64 仅类型检查） | `src/linux.rs` | WebKitGTK 4.1（`wry` + `tao` + `gtk` + `webkit2gtk`） | v1.1.1 并入，GitHub Actions `build-linux` 在 Ubuntu 24.04 真实构建；未在带桌面的实机人工验证 |

共享模块：`server.rs`（本地回环服务与反向代理）、`packs.rs`（资源包）、
`bridge.rs`（注入脚本与消息解析）、`theme.rs`（主题推导）、`log.rs`（滚动日志）、
`autostart.rs`（开机自启）、`update.rs`（自动更新与更新通道）。

> 历史说明：仓库最初叫 `facesworld-exe`（Windows 专用），现已更名为 `facesworld-pc`
> 并包含 macOS 版。桌面外壳先后有 C#（WinForms + WebView2）与 Rust 两套实现；
> **自 v1.1.0 起 C# 实现已移除**，仓库根目录的 Rust crate 是唯一实现，C# 源码只保留在
> Git 历史与旧版 Release（v1.0.0–v1.0.8）中。

## 为什么要重写 / 重写了什么

原 C# 外壳（`src/`，17 个文件约 5165 行，已于 v1.1.0 移除）做的事情几乎全部是 **Win32 + WebView2
的宿主编排**：窗口、自绘标题栏、两个 WebView2 实例、本地回环 HTTP 服务与反向代理、
资源包加载与解压、会话/主题/标题同步、下载拦截、关窗确认、日志。

Rust 版把同样这些逻辑用 `windows` + `webview2-com` 绑定直接实现，**编辑器前端与站点
完全没动**——Monaco 与整个编辑体验仍然跑在 WebView2 里，所以"重写"换来的不是前端
渲染加速，而是：更小的运行时依赖、无 GC、更直接的内存/线程控制，以及一份更紧凑的
宿主实现（当前约 8300 行 Rust，含注释、测试与 `update.rs`）。

## 功能对照（与已移除的 C# 版的历史对照）

下表保留的是两套实现并存时期的对照，供查阅；C# 一列现在只对应旧版 Release。

| 能力 | C# 版（旧，已移除） | Rust 版（现行） |
|---|---|---|
| 无边框窗口、最小化/最大化/关闭 | WinForms 无边框 + 自绘 | `WM_NCCALCSIZE` + 自绘标题栏（GDI） |
| 拖动、边缘缩放 | `WM_NCHITTEST` / `ReleaseCapture` | `host.rs` 同名逻辑 |
| DWM 圆角、深色属性 | `DwmSetWindowAttribute` | 相同 |
| 双视图（维基 / 编辑器） | 两个 `WebView2` 控件 | 两个 `ICoreWebView2Controller`，独立用户数据目录 |
| `Ctrl+E` / `Ctrl+R` / `Ctrl+Home` / `F11` | 窗体 `KeyDown` | `AcceleratorKeyPressed` + `WM_KEYDOWN` + `WM_SETFOCUS` |
| 自绘标题栏（标题、站点胶囊、账户、窗口按钮） | `AppTitleBar.cs` | `titlebar.rs`（同一套布局/配色算法） |
| 跟随主题的站点菜单 / 右键菜单 | `ThemedMenuRenderer`（ToolStrip） | `menu.rs`（owner-draw 菜单，`WM_DRAWITEM`/`WM_MEASUREITEM`） |
| 本地回环服务（随机端口，只绑 127.0.0.1） | `HttpListener` | `std::net::TcpListener` 手写 HTTP/1.1 |
| 内嵌编辑器资源（不落盘） | `EmbeddedResource` | `build.rs` 生成 `include_bytes!` 表 |
| 反向代理 `/api/*`（Cookie 由代理持有） | `HttpClient` + `CookieContainer` | `reqwest::blocking` + 自管 Cookie jar |
| 访问令牌（`X-FW-Token` / `?__fw_token`，固定时间比较） | `CryptographicOperations.FixedTimeEquals` | `constant_time_eq` |
| CORS 预检、Origin 回显、`Set-Cookie` 去 Domain | `EditorServer.cs` | `server.rs` 对齐 |
| 资源包：目录 / zip、宽松清单、内容指纹、zip-slip 防护 | `ResourcePacks.cs` | `packs.rs`（含去注释/尾逗号/大小写别名的宽松 JSON） |
| 资源包下载拦截（仅本站 + 用户确认，默认否） | `PackDownloads.cs` | `add_DownloadStarting` + `MessageBoxW` |
| 会话 Cookie 同步（WebView2 → 代理） | `CookieManager.GetCookiesAsync` | `CookieManager.GetCookies` 回调 |
| 主题 / 标题 / 账户 / 头像同步 | `ThemeProbeScript` + `MutationObserver` | 同一套注入脚本（`bridge.rs`） |
| 编辑器 ↔ 宿主消息（主题、登录、登出） | `WebMessageReceived` | 相同 |
| 站点登录复用 `fw.openAuth` / 登出 | `ShellForm.Session.cs` | 相同（一次性 authchange 监听 + 10 分钟兜底） |
| 关窗前未保存改动确认（默认否） | `CheckDirtyBeforeCloseAsync` | 相同（读取 `__fwHostState.dirtyCount`） |
| 窗口状态记忆（`window.json`） | `ShellForm.WindowState.cs` | 相同字段（`X/Y/Width/Height/Maximized/EditorMode`） |
| 日志滚动（4 × 512 KB） | `Log.cs` | `log.rs`（同一路径与格式） |
| 外部链接白名单（仅 http/https） | `OpenExternal` | `host::open_external` |
| 自动更新（GitHub Release 检查、通道过滤、下载校验、安装） | 无 | `update.rs` + 两平台宿主接入（v1.1.0 新增） |
| 应用设置本地接口 `/__settings.json`（更新通道、最小化到托盘、开机自启） | 无 | `server.rs` + `update.rs`（v1.1.0 新增） |
| macOS 支持（WKWebView、原生标题栏/菜单栏/对话框） | 无（WinForms 仅 Windows） | `mac.rs`（v1.1.0-alpha 起） |
| `fw:saved` 消息（保存后继续暂缓的更新） | 不处理 | `bridge.rs` + 两平台宿主（v1.1.0 新增） |
| 最小化到托盘（关闭按钮隐藏窗口、托盘菜单显示 / 退出） | 无 | `win.rs`（`Shell_NotifyIconW`）/ `mac.rs`（`NSStatusBar` 菜单栏状态项），v1.1.0 新增 |
| 开机自启 | 无 | `autostart.rs`（Windows `HKCU\...\Run` 的 `FacesWorld` 值 / macOS `~/Library/LaunchAgents/cc.gn0.facesworld.autostart.plist`），v1.1.0 新增 |
| 单实例保护 | 无 | `win.rs`（`CreateMutexW` + `FindWindowW`）/ `mac.rs`（`flock` + `NSRunningApplication`），v1.1.0-alpha 新增 |
| 手动检查更新 / 当前版本 / 上次更新 / 打开日志目录 | 无 | `update.rs`（`check_update`、`UpdateCheck`、`last-install.json`）+ `server.rs`（`/__update/check`、`/__update/open-log`）+ 站点设置页，v1.1.0-alpha 新增 |
| Linux 宿主（WebKitGTK + GTK3：双视图、菜单栏、原生对话框、托盘状态图标、XDG 数据/状态目录） | 无 | `linux.rs`，v1.1.1 新增 |
| Linux 开机自启（XDG Autostart desktop 项） | 无 | `autostart.rs`（`linux_autostart_path` / `linux_desktop_entry` / `apply`），v1.1.1 新增 |
| Linux 单实例（`flock` + `SIGUSR1` 激活已运行实例） | 无 | `linux.rs`（`acquire_single_instance` / `activate_running_instance` / `install_activate_signal_handler`），v1.1.1 新增 |
| Linux 自动更新（`<version>-linux-x64.tar.gz`，POSIX sh 脚本原子替换可执行文件） | 无 | `update.rs`（`Platform::LinuxX64` / `LinuxArm64`、`launch_linux_updater` / `linux_update_script`），v1.1.1 新增 |

## 目录结构

```
facesworld-pc/                （仓库根就是 Rust crate 根）
├── Cargo.toml / Cargo.lock
├── build.rs            生成内嵌资源表；GNU 目标下复制 WebView2Loader.dll
├── src/
│   ├── main.rs         入口：按平台分派到 win::run() / mac::run()
│   ├── win.rs          Windows 宿主：窗口过程、App 状态、WebView2 生命周期、同步与关窗
│   ├── mac.rs          macOS 宿主：tao 事件循环、wry/WKWebView、原生菜单与对话框、同步与关窗
│   ├── linux.rs        Linux 宿主：tao 事件循环、wry/WebKitGTK、GTK 菜单栏/托盘/对话框、同步与关窗
│   ├── host.rs         Win32 辅助：DPI、DWM、拖动、缩放热区、外部链接
│   ├── titlebar.rs     自绘标题栏（GDI 绘制 + 命中测试）
│   ├── menu.rs         跟随主题的 owner-draw 弹出菜单
│   ├── server.rs       本地 HTTP 服务 + 反向代理 + /__settings.json
│   ├── packs.rs        资源包扫描、解压、校验、内容指纹
│   ├── bridge.rs       注入脚本常量、消息解析、URL 判定、文件名工具
│   ├── update.rs       自动更新：版本比较、更新通道、下载与 SHA-256 校验、安装
│   ├── theme.rs        颜色解析与 UiTheme 推导
│   ├── log.rs          滚动日志（各平台路径不同）
│   ├── autostart.rs    开机自启（Windows Run 值 / macOS LaunchAgent / Linux XDG Autostart）
│   ├── appicon.ico     窗口/任务栏图标（由 editor/build-icons.mjs 生成）
│   └── icons/hicolor/  Linux 桌面图标 PNG 阶梯（16–512）
├── Info.plist          macOS 应用包元信息（CFBundleIdentifier: cc.gn0.facesworld）
├── scripts/
│   ├── bundle-macos.sh 在 macOS 上组装 Face's World.app 并 ad-hoc 签名、打 zip
│   ├── build-macos.sh  一键：构建编辑器 → 构建 Rust → 打包
│   ├── bundle-linux.sh 在 Linux 上组装便携目录（FacesWorld、启动脚本、桌面入口、图标）并打 tar.gz
│   └── build-linux.sh  一键：构建编辑器 → 构建 Rust → 打包
├── installer/
│   ├── FacesWorld.iss  Inno Setup 安装脚本（Rust 版单变体）
│   └── build.ps1       Windows 安装包构建脚本：编辑器生产构建 → cargo release → ISCC
├── editor/             编辑器前端（esbuild 构建到 editor/src/dist，被 build.rs 内嵌）
├── tests/              宿主契约（rust-contracts / host-contracts / script-section）
├── target/             构建产物（已 gitignore）
└── dist/               安装包与 macOS zip 输出（已 gitignore）
```

仓库根还有 `.github/workflows/build-macos.yml`：在 GitHub 的 macOS runner 上
真实编译 Apple Silicon 与 Intel 两个目标、跑单元测试与契约测试，并上传 zip 产物。
`.github/workflows/build-linux.yml` 在 `ubuntu-24.04` 上安装 GTK3 / WebKitGTK 4.1 开发包，真实链接 x64 可执行文件、
跑单元测试与宿主/编辑器契约测试并上传 tar.gz artifact；同时以 `aarch64-unknown-linux-gnu` 目标做 `cargo check` 交叉类型检查。

## 构建与运行

前置：Rust 工具链（stable）。Windows 上推荐 MSVC 工具链（需 VS Build Tools 的
C++ 工作负载，`webview2-com` 在 MSVC 下静态链接加载器，产物是单文件）。

```powershell
# 1. 先构建编辑器
cd E:\GitHub\facesworld-pc\editor
npm install
npm run build

# 2. 在仓库根构建 Rust 外壳（Cargo.toml 在根目录）
cd E:\GitHub\facesworld-pc
cargo build --release
# 产物：target\release\FacesWorld.exe（Windows 子系统，无控制台窗口）

# 3. 可选：指定站点地址（预览部署）
.\target\release\FacesWorld.exe https://abc123.facesworld.pages.dev

# 4. 运行单元测试（在仓库根）
cargo test

# 5. 可选：打 Windows 安装包（先做编辑器生产构建，再 cargo release，再 ISCC）
powershell -ExecutionPolicy Bypass -File installer\build.ps1
# 产物：dist\FacesWorld-<版本>-windows-x64-rust.exe
```

### macOS 构建

前置：macOS 11+、Xcode Command Line Tools（`xcode-select --install`）、Rust stable、Node.js 20+。

```bash
# 1. 构建编辑器（生产产物；与 Windows 共用同一份 dist）
cd editor && npm ci && npm run build

# 2. 构建并打包（在仓库根目录；默认当前机器架构）
bash scripts/build-macos.sh
# 指定架构：bash scripts/build-macos.sh --arch x64

# 产物：
#   dist/macos/Face's World.app
#   dist/macos/<version>-macos-<arm64|x64>.zip
```

也可以只编译：在仓库根 `cargo build --release --target aarch64-apple-darwin`。
没有 Apple 签名证书时脚本使用 ad-hoc 签名；未公证的包首次打开会被 Gatekeeper
拦下，需要右键「打开」或在「系统设置 → 隐私与安全性」里放行，或者执行
`xattr -dr com.apple.quarantine "/Applications/Face's World.app"`。

macOS 版的数据位置（与 Windows 的 `%LOCALAPPDATA%\FacesWorld\` 对应）：

| 内容 | 路径 |
|---|---|
| 窗口状态 | `~/Library/Application Support/FacesWorld/window.json` |
| 资源包（用户安装） | `~/Library/Application Support/FacesWorld/resourcepacks/` |
| 资源包解压缓存 | `~/Library/Application Support/FacesWorld/packs/` |
| 诊断日志（4 × 512 KB 滚动） | `~/Library/Logs/FacesWorld/app.log` |
| 登录态 / 站点数据 | WKWebView 默认数据存储（`~/Library/WebKit/cc.gn0.facesworld` 等系统管理） |

#### macOS 与 Windows 的实现差异（首版）

- **标题栏**：使用系统原生标题栏与窗口按钮（红黄绿），不自绘标题栏；站点切换在
  菜单栏「站点」里提供。**维基视图没有账户入口**（见下方「账户头像」）。
- **菜单栏**：原生 NSMenu——应用（隐藏 ⌘H / 退出 ⌘Q）、编辑（撤销/重做/剪切/
  复制/粘贴/全选，经 responder 链作用于 WKWebView 输入框与编辑器）、视图（刷新 ⌘R、
  回到首页 ⌘Home、打开编辑器/回到维基 ⌘E、切换全屏 F11）、站点。
- **快捷键**：⌘E / ⌘R / ⌘Home / F11 由菜单 key equivalents 统一分发（避免与 WKWebView
  键盘事件重复触发），退出前同样检查编辑器未保存改动。
- **右键菜单**：使用 WKWebView 默认菜单（系统提供复制/粘贴/检查元素等），不再自绘。
- **账户头像**：不抓取头像到标题栏（原生标题栏不显示账户区）；站点右上角账户区仍
  按注入样式隐藏。**因此维基视图上看不到当前账号，也没有「登录 · 注册」按钮**——
  登录/注册只能从编辑器的状态栏账号卡片（发 `fw:open-site-auth`，宿主切到维基并调
  `fw.openAuth`）或站点里需要登录的操作触发；退出登录只能在编辑器里发起。这是
  首版已知缺口，后续需要给原生标题栏或菜单栏补一个账户入口。
- **对话框**：资源包安装确认与未保存退出确认使用 `NSAlert`，默认按钮均为「取消」。
- **下载**：`wry` 的 download started/completed 回调拦截本站 `.zip` / `.fwpack`，
  用户确认后改写到 `resourcepacks/`，完成后重新扫描并通知编辑器 `__fwReloadPacks`。
- **日志时间**：macOS 为 UTC ISO-8601（`...Z`），Windows 保持本地时间格式。
- **WebView2 兼容层**：`bridge.rs` 的 `MAC_HOST_SHIM_SCRIPT` 在 WKWebView 里提供
  `window.chrome.webview.postMessage`，转发到 wry 的 `window.ipc.postMessage`；
  编辑器前端与站点脚本无需改动。
### 本机使用的 GNU 工具链

开发这台机器没有 Visual Studio Build Tools（缺 `link.exe` 与 Windows SDK），因此
本次是用 **`stable-x86_64-pc-windows-gnu`** 工具链构建的（依赖 MinGW 的 gcc 作为链接器，
本机 `D:\msys64\mingw64\bin\gcc.exe` 可用）：

```powershell
rustup toolchain install stable-x86_64-pc-windows-gnu --profile minimal
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu'
cargo build --release
```

GNU 目标下 `webview2-com` 动态加载 `WebView2Loader.dll`，`build.rs` 会自动从 cargo
注册表把对应架构的加载器复制到 `target\<profile>\` 与 `target\<profile>\deps\`。
分发时把 `FacesWorld.exe`、`WebView2Loader.dll` 与空的 `resourcepacks\` 目录放在一起即可。
（MSVC 目标下加载器静态链接，无需附带 DLL。）

### 从 VS Code / 命令行指定工具链

仓库里没有 `rust-toolchain.toml`：两种工具链都能用，按上面的方式用环境变量选择即可，
避免把某台机器的工具链写死进仓库。

## 已知行为与限制（Rust 外壳）

- **用户数据位置**：`%LOCALAPPDATA%\FacesWorld\` 下的 `window.json`、`logs\app.log`、
  `packs\` 缓存、`app-settings.json`（`updateChannel` 更新通道、`minimizeToTray` 最小化到托盘、`autoStart` 开机自启）；WebView2 数据目录分别为 `WebView2`（维基）与
  `WebView2Editor`（编辑器）。这些路径沿用自旧 C# 版，从 C# 稳定版迁过来可复用窗口状态、
  登录态与日志位置。
- 编辑器视图与维基视图各自一个用户数据目录；第二个视图（编辑器）是**按需创建**的
  （首次切到编辑器时），之后隐藏/显示切换。
- 右键菜单、站点下拉菜单用 owner-draw 原生菜单实现，配色跟随 `UiTheme`；旧 C# 版用
  ToolStrip 自绘（`ThemedMenuRenderer`，纯色填充，无渐变），两者配色同源，但菜单项间距/圆角
  等细节不逐像素一致。
- 站点菜单的分隔与顺序：主站/沙盒/下载/职员/其他、页面搜索/用户搜索、打开编辑器或回到维基。
- 代理的 Cookie jar 是 Rust 侧自管的简单 name=value 列表（按站点域过滤），不实现完整的
  RFC 6265 匹配（不区分 Path / 非 host-only Cookie）；对本站 `sid` 等 host-only Cookie 足够。
- **macOS 已知缺口**：系统原生标题栏没有账户入口，而网页右上角账户区被注入样式隐藏，
  所以维基视图看不到当前账号、也没有「登录 · 注册」按钮；登录/退出只能从编辑器的状态栏
  账号卡片或站点里需要登录的操作触发。右键菜单为 WKWebView 默认菜单，站点/视图菜单是
  原生 NSMenu，不跟随站点主题色。详见「macOS 与 Windows 的实现差异」。
- **自动更新**：启动约 20 秒后后台检查 GitHub Releases；无新版本静默，有新版本按更新通道
  （正式版 / 测试版，默认正式版；存 `app-settings.json`）下载、校验大小与 SHA-256
  后安装；编辑器有未保存改动时暂缓，保存后经 `fw:saved` 继续安装。C# 版从未有过这条链路。
- **应用设置（v1.1.0 新增）**：站点「设置 → 应用设置」仅桌面应用内且版本 ≥ `1.1.0-alpha` 时显示，
  通过本地 `/__settings.json`（需令牌）读写 `app-settings.json`：
  - `updateChannel`：更新通道 `stable`（默认，正式版）/ `beta`（测试版），下次更新检测生效；旧版的 `major` / `minor` 已废弃（读到会回落到 `stable`）；
  - `minimizeToTray`：关闭按钮隐藏窗口到托盘（macOS 为菜单栏）而不是退出，托盘菜单可「显示」或「退出」；
    托盘「退出」同样走未保存改动确认。设置关闭时移除托盘图标、关闭按钮恢复原行为；
  - `autoStart`：开机自启，Windows 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的
    `FacesWorld` 值（路径含空格加引号），macOS 写 `~/Library/LaunchAgents/cc.gn0.facesworld.autostart.plist`
    （`RunAtLoad`），关闭时删除。启动时按设置重新同步一次。
  - `POST /__settings.json` 支持部分更新（只传要改的字段），非法类型返回 400 且不落盘，未知字段忽略；
    宿主保存后经 UI 线程回调立即切换托盘图标与自启项。
  - 限制：Windows 托盘交互未做自动化界面实测；macOS 菜单栏状态项与 LaunchAgent 未经实机验证（仅类型检查与单元测试）。
- **应用内可感知性（v1.1.0-alpha 新增）**：
  - 设置页「当前版本 / 检查更新」：显示当前版本号；「检查更新」按钮 `POST /__update/check` → 宿主在后台线程调用
    `update::check_update(state_dir)`（与自动更新同一套逻辑，但返回 `Result<Option<ReadyUpdate>, String>`，失败给出用户可读原因），
    结果写回 `UpdateCheck { state, current, latest, error, checked_at }`；站点轮询 `GET /__settings.json` 的 `update` 字段得到
    `checking` / `up_to_date` / `update_available` / `failed`。自动更新仍保持静默，只有手动检查才展示失败原因。
  - 更新后验证：启动时 `note_pending_marker` 读取 `update-pending.json`，把 from / to / asset / installedAt 写入
    `last-install.json`；`GET /__settings.json` 的 `lastInstall` 返回它，设置页显示「上次更新：from → to（时间）」。
  - 「打开日志目录」：`POST /__update/open-log` → 宿主用 `ShellExecuteW`（Windows）/ `NSWorkspace.openURL`（macOS）打开 `log::log_dir()`。
  - 手动检查的本地接口：`GET /__update/check` 读状态；`POST /__update/open-log`；都要求令牌，未注册回调时 501。
- **单实例保护（v1.1.0-alpha 新增）**：在创建窗口 / 启动本地服务之前检查。
  Windows 用命名互斥体 `Local\FacesWorld.SingleInstance`（`CreateMutexW` + `ERROR_ALREADY_EXISTS`），已有实例时
  `FindWindowW("FacesWorldShell")` 找到主窗口，`AllowSetForegroundWindow(pid)` + `ShowWindow(SW_SHOW/SW_RESTORE)` + `SetForegroundWindow`；
  macOS 用 `~/Library/Application Support/FacesWorld/FacesWorld.lock` 的独占 `flock(LOCK_EX|LOCK_NB)`，已被占用时按 bundle id
  `cc.gn0.facesworld` 找到已运行实例并 `activateWithOptions(ActivateAllWindows|ActivateIgnoringOtherApps)`。第二个实例随即退出。
  互斥体 / 锁随进程退出自动释放，更新安装时旧进程退出 → 安装器重启新进程不受影响。
- **托盘提示与恢复（v1.1.0-alpha 新增）**：首次因「最小化到托盘」隐藏窗口时给一次提示（Windows `NIF_INFO` 气泡，macOS
  `requestUserAttention` 让 Dock 跳动）；托盘菜单含「显示 Face's World / 退出」；macOS 窗口隐藏后点击 Dock 图标（`Event::Reopen`）恢复窗口。
- **Linux 版（v1.1.1 并入）**：`src/linux.rs` 以 `tao` + `wry`（WebKitGTK 4.1）+ GTK3 实现三平台共享之外的宿主层：
  - 两个 WebKitGTK WebView（维基 / 编辑器，独立数据目录 `webkit/`、`webkit-editor/`），编辑器按需创建；
    注入脚本与消息处理复用 `bridge.rs`，`window.chrome.webview.postMessage` 经 `MAC_HOST_SHIM_SCRIPT` + wry IPC 转发；
  - GTK 菜单栏（文件 / 编辑 / 视图 / 站点，站点项来自 `site_menu_items`）、GTK `MessageDialog` 安装/关窗确认（默认取消）、
    `GtkStatusIcon` 托盘（首次隐藏给一次提示；没有托盘宿主时退回普通最小化）；
  - 数据目录：`${XDG_DATA_HOME:-~/.local/share}/FacesWorld/`（可用 `FACESWORLD_STATE_DIR` 覆盖）；日志：
    `${XDG_STATE_HOME:-~/.local/state}/FacesWorld/logs/app.log`；`XDG_*` 仅绝对路径有效；
  - 开机自启：`${XDG_CONFIG_HOME:-~/.config}/autostart/cc.gn0.facesworld.autostart.desktop`（`Exec` 按 Desktop Entry 规范转义）；
  - 单实例：state 目录下 `FacesWorld.lock` 的 `flock(LOCK_EX|LOCK_NB)`；第二实例读 pid、核对 `/proc/<pid>/comm` 后发 `SIGUSR1`，
    已有实例经 200ms 的 glib 定时器检查原子标志后从托盘/最小化恢复并聚焦；
  - 自动更新：平台资产 `<version>-linux-x64.tar.gz` / `<version>-linux-arm64.tar.gz`，下载校验 SHA-256 后写独立 POSIX sh 脚本：
    等旧进程退出 → `tar -xzf` → 找包内 `FacesWorld` → 备份旧文件 → 同目录 `cp` + `mv` 原子替换 → 启动新版本，
    1 秒内退出则恢复旧版本；只替换可执行文件，不碰用户数据；
  - 打开外部链接 / 日志目录：`xdg-open`（外部链接回落 `gio open`），只接受 http/https、不经过 shell。- **`1.0.8-alpha` 已更名为 `1.1.0-alpha`**（v1.1.0 的测试版，预发布标签）：标签、GitHub Release 及其
  三个资产文件名同步更名（资产字节未变）；crate / `package.json` / 安装脚本 / 文档均使用 `1.1.0-alpha`。
  注意：该 Release 的资产是更名前从 `db67028` 构建的，二进制内嵌版本串仍为构建时的 `1.0.8-alpha` / `1.0.8`。
- 当前环境无法解析 `facesworld.gn0.cc`（DNS 失败），因此线上站点的完整联调未在
  本机完成；改用命令行传入本地测试站点验证了页面加载、注入样式、标题/主题/账户
  同步、会话同步、代理转发、资源包加载与编辑器视图。

## 验证记录

在本机（GNU 工具链）实际验证过（以下为移植当时 v1.1.0-alpha 的记录；加入自动更新、
应用设置（更新通道 / 最小化到托盘 / 开机自启）以及单实例保护 / 手动检查更新 / 托盘提示后，Rust 单元测试为 54 项通过、
1 项联网测试默认忽略，见 `docs/releases/v1.1.0.md`）：

- `cargo test`：32 个单元测试通过（颜色解析与主题推导、桥接脚本与 URL 判定、
  资源包目录/zip 加载、宽松清单、内容指纹、zip-slip 防护、MIME、令牌比较、
  `Set-Cookie` 去 Domain、内嵌资源表完整性等）。
- 实际启动 `FacesWorld.exe`：
  - 本地服务在随机回环端口启动；`/__editor/`、`app.js`、Worker 均返回正确 MIME；
    目录穿越返回 404；无令牌访问 `/__packs.json`、`/api/*` 返回 403；带令牌的清单、
    代理 GET/POST、`OPTIONS` 预检（回显 Origin、`Allow-Credentials: true`）正常。
  - 用本地测试站点加载维基视图：注入样式隐藏了网页右上角账户区；标题、账户名
    「测试用户」同步到自绘标题栏；切换浅色主题后标题栏跟随变为浅色。
  - `Ctrl+E` 首次切到编辑器：Monaco 编辑器完整渲染、深色主题正确、标题栏显示
    「编辑器」；再次 `Ctrl+E` 可切回维基。
  - 安装 `examples/sample-mono` 后：清单返回 `id/name/rev/...`，编辑器页面实际注入了
    `sample-mono` 的 `app.css` 与 `app.js`（带 `__fw_token` 与 `__rev`）。
  - 关窗流程：正常关闭时保存 `window.json` 并退出；临时让脏计数返回 2 时弹出
    「退出 Face's World」确认框（「还有 2 个文件没有保存到云端。确定要退出吗？
    未保存的改动会丢失。」），点「否」应用继续运行，点「是」才退出并记录
    `EditorMode: true`。临时钩子已在验证后移除。
  - 编辑器内点击「新建草稿」触发了 `fw:open-site-auth` 消息：宿主收到并切到维基视图、
    日志记录「请站点弹出登录框（login）」。
- （历史记录）移植当时原 C# 版未改动，`npm test` 的宿主契约测试针对 `src/*.cs` 通过；
  v1.1.0 起 C# 源码已移除，这些契约改为针对根目录 `src/*.rs`。

## macOS 验证记录（本次移植）

开发机是 Windows，无法链接或运行 macOS 二进制，因此 macOS 侧验证分两层：

- **Windows 本机**（GNU 工具链）：
  - `cargo +stable-x86_64-pc-windows-gnu test`：32 个单元测试全部通过（宿主拆分后共享模块行为不变；
    加入更新模块后为 48 项通过、1 项 ignored）。
  - `cargo +stable-x86_64-pc-windows-gnu check`：Windows 目标编译通过（仅剩无害的 dead_code 提示）。
  - `cargo +stable-x86_64-pc-windows-gnu check --target aarch64-apple-darwin`：macOS 宿主代码
    **类型检查通过**（需 `DOCS_RS=1` 绕过 `objc2-exception-helper` 的 Objective-C 编译步骤，
    该 crate 仅在链接阶段需要；本机无 Apple SDK/链接器，不能产出二进制）。
  - `node --test tests/rust-contracts.mjs`：14 项契约测试通过（含新增的 macOS 宿主契约；
    加入更新与设置接口后为 16 项；再加入单实例保护 / 手动检查更新 / 托盘提示 / 日志目录契约后为 19 项；合并 Linux 宿主后为 22 项（新增 Linux 宿主 / 安全边界 / 单实例与自启更新 3 项）；Rust 单元测试为 58 项通过、1 项 ignored）。
- **GitHub Actions（macos-latest）**：`.github/workflows/build-macos.yml` 在真实 macOS 上执行
  `cargo test --locked`、`node --test tests/rust-contracts.mjs`、`bundle-macos.sh`（真实链接
  arm64 与 x64 两个二进制、ad-hoc 签名、zip 打包），并上传 artifact。
  运行 [50733074379](https://github.com/A-weixiao/facesworld-pc/actions/runs/50733074379)
  （提交 `3220f8d`）**两个架构均成功**，产物已核验：
  - `1.1.0-alpha-macos-arm64.zip`：内含 `Face's World.app`，可执行文件为 Mach-O arm64
    （cputype `0x0100000C`），约 9.5 MB，含 `_CodeSignature/CodeResources` 与
    `Info.plist`（`CFBundleShortVersionString=1.0.8`，`CFBundleIdentifier=cc.gn0.facesworld`）。
  - `1.1.0-alpha-macos-x64.zip`：Mach-O x86_64（cputype `0x01000007`），约 9.7 MB。
  - 两个二进制里都能找到内嵌的 `/__editor/` 路由标记，说明编辑器产物已被 `include_bytes!` 打入。
  - 这两个包已随 GitHub Release [`v1.1.0-alpha`](https://github.com/A-weixiao/facesworld-pc/releases/tag/v1.1.0-alpha)
    发布，与 Windows 预览安装包 `FacesWorld-1.1.0-alpha-windows-x64-rust.exe` 一起，三者共用同一版本号
    `1.1.0-alpha`（标签指向 `db67028`，与 Windows、macOS 共用同一源码提交；该 Release 由 `v1.0.8-alpha` 更名而来）。

未在 macOS 实机上人工验证的项目：界面交互（点击、快捷键、全屏）、WKWebView 注入与主题同步、
下载拦截确认、Gatekeeper 放行流程。这些需要在 macOS 上运行 `.app` 后确认。

# Rust 桌面外壳（`rust/`）：Windows + macOS

Rust 外壳现支持两个平台，共用同一份编辑器产物（`editor/src/dist`）与站点契约：

| 平台 | 宿主实现 | WebView 引擎 | 状态 |
|---|---|---|---|
| Windows | `src/win.rs` + `host.rs` / `menu.rs` / `titlebar.rs` | WebView2（`windows` + `webview2-com`） | 与原行为一致 |
| macOS（11+） | `src/mac.rs` | WKWebView（`wry` + `tao` + `objc2-app-kit`） | 首版，已配置 macOS CI 构建 |

共享模块：`server.rs`（本地回环服务与反向代理）、`packs.rs`（资源包）、
`bridge.rs`（注入脚本与消息解析）、`theme.rs`（主题推导）、`log.rs`（滚动日志）。

> 历史说明：仓库最初叫 `facesworld-exe`（Windows 专用），现已更名为 `facesworld-pc`
> 并包含 macOS 版。C# 版（`src/`）仍保留为 Windows 参考实现。

## 为什么要重写 / 重写了什么

原 C# 外壳（`src/`，17 个文件约 4500 行）做的事情几乎全部是 **Win32 + WebView2
的宿主编排**：窗口、自绘标题栏、两个 WebView2 实例、本地回环 HTTP 服务与反向代理、
资源包加载与解压、会话/主题/标题同步、下载拦截、关窗确认、日志。

Rust 版把同样这些逻辑用 `windows` + `webview2-com` 绑定直接实现，**编辑器前端与站点
完全没动**——Monaco 与整个编辑体验仍然跑在 WebView2 里，所以"重写"换来的不是前端
渲染加速，而是：更小的运行时依赖、无 GC、更直接的内存/线程控制，以及一份更紧凑的
宿主实现（约 5300 行 Rust，含注释与测试）。

## 功能对照

| 能力 | C# 版 | Rust 版 |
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
| 资源包下载拦截（仅本站 + 用户确认，默认否） | `PackDownloads.cs` | `WebView2_4::add_DownloadStarting` + `MessageBoxW` |
| 会话 Cookie 同步（WebView2 → 代理） | `CookieManager.GetCookiesAsync` | `CookieManager.GetCookies` 回调 |
| 主题 / 标题 / 账户 / 头像同步 | `ThemeProbeScript` + `MutationObserver` | 同一套注入脚本（`bridge.rs`） |
| 编辑器 ↔ 宿主消息（主题、登录、登出） | `WebMessageReceived` | 相同 |
| 站点登录复用 `fw.openAuth` / 登出 | `ShellForm.Session.cs` | 相同（一次性 authchange 监听 + 10 分钟兜底） |
| 关窗前未保存改动确认（默认否） | `CheckDirtyBeforeCloseAsync` | 相同（读取 `__fwHostState.dirtyCount`） |
| 窗口状态记忆（`window.json`） | `ShellForm.WindowState.cs` | 相同字段（`X/Y/Width/Height/Maximized/EditorMode`） |
| 日志滚动（4 × 512 KB） | `Log.cs` | `log.rs`（同一路径与格式） |
| 外部链接白名单（仅 http/https） | `OpenExternal` | `host::open_external` |

## 目录结构

```
rust/
├── Cargo.toml / Cargo.lock
├── build.rs            生成内嵌资源表；GNU 目标下复制 WebView2Loader.dll
├── src/
│   ├── main.rs         入口：按平台分派到 win::run() / mac::run()
│   ├── win.rs          Windows 宿主：窗口过程、App 状态、WebView2 生命周期、同步与关窗
│   ├── mac.rs          macOS 宿主：tao 事件循环、wry/WKWebView、原生菜单与对话框、同步与关窗
│   ├── host.rs         Win32 辅助：DPI、DWM、拖动、缩放热区、外部链接
│   ├── titlebar.rs     自绘标题栏（GDI 绘制 + 命中测试）
│   ├── menu.rs         跟随主题的 owner-draw 弹出菜单
│   ├── server.rs       本地 HTTP 服务 + 反向代理
│   ├── packs.rs        资源包扫描、解压、校验、内容指纹
│   ├── bridge.rs       注入脚本常量、消息解析、URL 判定、文件名工具
│   ├── theme.rs        颜色解析与 UiTheme 推导
│   ├── log.rs          滚动日志
│   └── appicon.ico     窗口/任务栏图标（与 C# 版同源）
├── Info.plist          macOS 应用包元信息（CFBundleIdentifier: cc.gn0.facesworld）
├── scripts/
│   ├── bundle-macos.sh 在 macOS 上组装 Face's World.app 并 ad-hoc 签名、打 zip
│   └── build-macos.sh  一键：构建编辑器 → 构建 Rust → 打包
└── target/             构建产物（已 gitignore）
```

仓库根还有 `.github/workflows/build-macos.yml`：在 GitHub 的 macOS runner 上
真实编译 Apple Silicon 与 Intel 两个目标、跑单元测试与契约测试，并上传 zip 产物。

## 构建与运行

前置：Rust 工具链（stable）。Windows 上推荐 MSVC 工具链（需 VS Build Tools 的
C++ 工作负载，`webview2-com` 在 MSVC 下静态链接加载器，产物是单文件）。

```powershell
# 1. 先构建编辑器（与 C# 版共用同一份 dist）
cd E:\GitHub\facesworld-pc\editor
npm install
npm run build

# 2. 构建 Rust 外壳
cd E:\GitHub\facesworld-pc\rust
cargo build --release
# 产物：target\release\FacesWorld.exe（Windows 子系统，无控制台窗口）

# 3. 可选：指定站点地址（预览部署）
.\target\release\FacesWorld.exe https://abc123.facesworld.pages.dev

# 4. 运行单元测试
cargo test
```

### macOS 构建

前置：macOS 11+、Xcode Command Line Tools（`xcode-select --install`）、Rust stable、Node.js 20+。

```bash
# 1. 构建编辑器（生产产物；与 Windows 共用同一份 dist）
cd editor && npm ci && npm run build

# 2. 构建并打包（在仓库根目录；默认当前机器架构）
bash rust/scripts/build-macos.sh
# 指定架构：bash rust/scripts/build-macos.sh --arch x64

# 产物：
#   rust/dist/macos/Face's World.app
#   rust/dist/macos/<version>-macos-<arm64|x64>.zip
```

也可以只编译：`cd rust && cargo build --release --target aarch64-apple-darwin`。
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

- **标题栏**：使用系统原生标题栏与窗口按钮（红黄绿），不自绘标题栏；站点菜单、
  账户入口仍由网页内元素提供，另在菜单栏「站点」里提供同样的站点切换。
- **菜单栏**：原生 NSMenu——应用（隐藏 ⌘H / 退出 ⌘Q）、编辑（撤销/重做/剪切/
  复制/粘贴/全选，经 responder 链作用于 WKWebView 输入框与编辑器）、视图（刷新 ⌘R、
  回到首页 ⌘Home、打开编辑器/回到维基 ⌘E、切换全屏 F11）、站点。
- **快捷键**：⌘E / ⌘R / ⌘Home / F11 由菜单 key equivalents 统一分发（避免与 WKWebView
  键盘事件重复触发），退出前同样检查编辑器未保存改动。
- **右键菜单**：使用 WKWebView 默认菜单（系统提供复制/粘贴/检查元素等），不再自绘。
- **账户头像**：不抓取头像到标题栏（原生标题栏不显示账户区）；站点右上角账户区仍
  按注入样式隐藏，登录/注册仍复用站点自己的弹框。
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

## 与 C# 版的差异（已知）

- **Rust 版不读取/写入 C# 版的 WebView2 用户数据目录以外的状态**：两者共用
  `%LOCALAPPDATA%\FacesWorld\` 下的 `window.json`、`logs\app.log`、`packs\` 缓存，
  因此窗口状态与日志是共享的；WebView2 数据目录分别为 `WebView2`（维基）与
  `WebView2Editor`（编辑器），与 C# 版同名，可互相复用登录态。
- 编辑器视图与维基视图各自一个用户数据目录，与 C# 版一致；Rust 版中第二个视图
  是**按需创建**的（首次切到编辑器时），之后隐藏/显示切换。
- 右键菜单、站点下拉菜单用 owner-draw 原生菜单实现，配色跟随 `UiTheme`；
  C# 版的 ToolStrip 渐变细节不逐像素复刻。
- 站点菜单的分隔与顺序与 C# 版一致（主站/沙盒/下载/职员/其他、页面搜索/用户搜索、
  打开编辑器或回到维基）。
- 代理的 Cookie jar 是 Rust 侧自管的简单 name=value 列表（按站点域过滤），
  不实现完整的 RFC 6265 匹配；对本站 `sid` 等 host-only Cookie 足够。
- 当前环境无法解析 `facesworld.gn0.cc`（DNS 失败），因此线上站点的完整联调未在
  本机完成；改用命令行传入本地测试站点验证了页面加载、注入样式、标题/主题/账户
  同步、会话同步、代理转发、资源包加载与编辑器视图。

## 验证记录

在本机（GNU 工具链）实际验证过：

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
- 原 C# 版未改动：`src/`、`editor/` 与既有测试保持原样，`npm test` 的宿主契约测试
  仍然针对 `src/*.cs` 通过（Rust 版是新增目录，不影响原测试）。

## macOS 验证记录（本次移植）

开发机是 Windows，无法链接或运行 macOS 二进制，因此 macOS 侧验证分两层：

- **Windows 本机**（GNU 工具链）：
  - `cargo +stable-x86_64-pc-windows-gnu test`：32 个单元测试全部通过（宿主拆分后共享模块行为不变）。
  - `cargo +stable-x86_64-pc-windows-gnu check`：Windows 目标编译通过（仅剩无害的 dead_code 提示）。
  - `cargo +stable-x86_64-pc-windows-gnu check --target aarch64-apple-darwin`：macOS 宿主代码
    **类型检查通过**（需 `DOCS_RS=1` 绕过 `objc2-exception-helper` 的 Objective-C 编译步骤，
    该 crate 仅在链接阶段需要；本机无 Apple SDK/链接器，不能产出二进制）。
  - `node --test tests/rust-contracts.mjs`：14 项契约测试通过（含新增的 macOS 宿主契约）。
- **GitHub Actions（macos-latest）**：`.github/workflows/build-macos.yml` 在真实 macOS 上执行
  `cargo test --locked`、`node --test tests/rust-contracts.mjs`、`bundle-macos.sh`（真实链接
  arm64 与 x64 两个二进制、ad-hoc 签名、zip 打包），并上传 artifact。
  运行 [50733074379](https://github.com/A-weixiao/facesworld-pc/actions/runs/50733074379)
  （提交 `3220f8d`）**两个架构均成功**，产物已核验：
  - `1.0.8-alpha-macos-arm64.zip`：内含 `Face's World.app`，可执行文件为 Mach-O arm64
    （cputype `0x0100000C`），约 9.5 MB，含 `_CodeSignature/CodeResources` 与
    `Info.plist`（`CFBundleShortVersionString=1.0.8`，`CFBundleIdentifier=cc.gn0.facesworld`）。
  - `1.0.8-alpha-macos-x64.zip`：Mach-O x86_64（cputype `0x01000007`），约 9.7 MB。
  - 两个二进制里都能找到内嵌的 `/__editor/` 路由标记，说明编辑器产物已被 `include_bytes!` 打入。
  - 这两个包已随 GitHub Release [`v1.0.8-alpha`](https://github.com/A-weixiao/facesworld-pc/releases/tag/v1.0.8-alpha)
    发布，与 Windows 预览安装包 `FacesWorld-1.0.8-alpha-windows-x64-rust.exe` 一起，三者共用同一版本号
    `1.0.8-alpha`（标签指向 `db67028`，与 Windows、macOS 共用同一源码提交）。

未在 macOS 实机上人工验证的项目：界面交互（点击、快捷键、全屏）、WKWebView 注入与主题同步、
下载拦截确认、Gatekeeper 放行流程。这些需要在 macOS 上运行 `.app` 后确认。

# Face's World 桌面版（Windows + macOS + Linux）

把 Face's World 维基装进一个独立窗口，并附带一个真正能用的编辑器。

> 仓库已从 `facesworld-exe` 更名为 **`facesworld-pc`**（GitHub 旧地址会自动重定向）。
> 桌面外壳已统一为 **Rust 实现（仓库根 crate）**：Windows 用 WebView2，macOS 用 WKWebView，Linux 用 WebKitGTK，
> 三个平台共用同一份编辑器与本地服务。原先的 C# 实现已随 v1.1.0 移除（仍可在 Git 历史与
> 旧版 Release 里找到）。详见 [docs/rust-port.md](docs/rust-port.md)。
>
> **v1.1.1 起 Linux 版（`src/linux.rs`，WebKitGTK + GTK3）并入本仓库**，与 Windows / macOS 同版本发布；详见下文「Linux 版（Rust 外壳，WebKitGTK）」。

---

## 它是什么

一个桌面程序，内嵌系统 WebView。Windows 上使用 Edge 浏览器内核（WebView2，`src/win.rs`），
macOS（11+）上使用 WKWebView（`src/mac.rs`），Linux 上使用 WebKitGTK（`src/linux.rs`）。窗口里有两个视图：

| 视图 | 内容 |
|---|---|
| **维基** | 实时加载 `https://facesworld.gn0.cc`，站点更新后下次打开就是新版 |
| **编辑器** | 随程序分发的完整代码编辑器，用于编辑云端草稿 |

`Ctrl + E`（macOS 上为 `⌘E`，Linux 同为 `Ctrl+E`）在两个视图之间切换。程序会记住你上次停在哪个视图。

---

## 为什么编辑器是桌面应用，不是网页

站点是静态托管 + 边缘函数，没有一个能长时间驻留的进程。而一个够用的
编辑器需要：

- **本地窗口与键盘**：F11、Ctrl+W、多标签、独立滚动区
- **稳定的编辑内核**：语法高亮、括号配对、折叠、实时校验
- **不被浏览器打断**：没有地址栏、没有扩展、没有"要不要保存密码"

这些在网页里全都做不到，硬做出来的结果就是反复塌陷的滚动区、
加载失败的样式表、和一堆无法定位的空白。之前那套内嵌 CodeMirror 编辑器
就是这么被弃用的（它的历史留在 `facesworld/js/page-actions/source.js` 的
注释里）。

**所以站点侧只保留一个介绍页 `/editor.html`**：在浏览器里打开编辑入口时，
页面会说明编辑器需要下载桌面应用，并给出下载入口与当前想编辑的文件路径。

---

## 目录结构

```
facesworld-pc/
├── README.md
├── docs/
│   └── resourcepacks.md        资源包格式说明（发布目录之外）
├── examples/
│   └── sample-mono/            可运行的样例包（发布目录之外）
│       ├── pack.json
│       ├── site.css            注入维基页面
│       └── app.css / app.js    注入编辑器
├── editor/                     ★ 编辑器前端（独立构建）
│   ├── build.mjs               构建脚本（esbuild）
│   ├── package.json
│   ├── run-selfcheck.mjs       编辑器离线自测（57 项）
│   ├── check-worker-rpc.mjs    Monaco Worker 自测
│   ├── check-lock-scope.mjs    骨架锁定边界用例
│   ├── check-undo.mjs          拦截后的撤销行为
│   ├── check-app-sync.mjs      与 Rust 外壳的会话 / 主题契约
│   ├── check-security.mjs      Rust 外壳的安全契约（令牌、外链、下载确认、关窗）
│   ├── check-mutation.mjs      安全契约的变异测试（临时改坏 Rust 源码，验证自检能拦住）
│   ├── check-site-auth.mjs     登录复用站点的契约（注入脚本实测）
│   ├── check-packs*.mjs        资源包自测（逻辑 / zip / 面板 / 真实外壳）
│   ├── check-landing.mjs       站点落地页自测
│   ├── check-site.mjs          站点导流改动自测
│   └── src/
│       ├── web/                源码（分层见下）
│       │   ├── app.js          入口：只负责启动
│       │   ├── services.js     服务容器装配
│       │   ├── core/           事件、可释放对象、依赖注入
│       │   ├── platform/       命令、快捷键、通知、存储
│       │   ├── services/       账号、文档、主题、资源包、工作台、宿主桥
│       │   ├── workbench/      视图与装配
│       │   ├── monaco-setup.js Monaco 接入 + 骨架锁行
│       │   ├── skeleton.js     标记解析、区段提取、保存载荷（纯函数）
│       │   ├── api.js          API 客户端
│       │   ├── ui.js           提示条与对话框
│       │   ├── index.html
│       │   └── ui.css
│       └── dist/               ★ 构建产物，由根目录 build.rs 内嵌进可执行文件
├── Cargo.toml / Cargo.lock     ★ Rust 桌面外壳（仓库根 crate，Windows + macOS + Linux）
├── build.rs                    生成内嵌资源表；Windows GNU 目标下复制 WebView2Loader.dll（Linux / macOS 不需要）
├── Info.plist                  macOS 应用包元信息
├── src/                        Rust 源码
│   ├── main.rs                 入口：按平台分派到 win::run() / mac::run() / linux::run()
│   ├── win.rs                  Windows 宿主：窗口、WebView2、同步、关窗、更新
│   ├── mac.rs                  macOS 宿主：tao/wry、原生菜单与对话框、更新
│   ├── linux.rs                Linux 宿主：tao/wry（WebKitGTK）、GTK 菜单/托盘/对话框、更新
│   ├── host.rs / titlebar.rs / menu.rs   Windows 窗口辅助、自绘标题栏、主题菜单
│   ├── server.rs               本地回环服务 + 反向代理 + /__settings.json
│   ├── packs.rs                资源包扫描、解压、校验、内容指纹
│   ├── bridge.rs               注入脚本、消息解析、URL 判定
│   ├── update.rs               自动更新：版本比较、更新通道、下载校验、安装
│   ├── theme.rs / log.rs       颜色解析与主题推导、滚动日志
│   ├── appicon.ico             窗口/任务栏图标（由 editor/build-icons.mjs 生成）
│   └── icons/hicolor/          Linux 桌面图标 PNG 阶梯（16–512，同一脚本生成）
├── scripts/
│   ├── build-macos.sh          一键构建 macOS .app 与 zip
│   ├── bundle-macos.sh         组装 Face's World.app、ad-hoc 签名、打 zip
│   ├── build-linux.sh          一键构建 Linux 便携版与 tar.gz
│   └── bundle-linux.sh         组装 Linux 便携目录、启动脚本、桌面入口并打 tar.gz
├── installer/
│   ├── FacesWorld.iss          Inno Setup 安装脚本（Rust 版单变体）
│   └── build.ps1               Windows 安装包构建脚本
├── tests/                      宿主契约测试（rust-contracts / host-contracts / script-section）
├── target/                     ★ cargo 构建产物（已 gitignore）
└── dist/                       ★ 安装包与 macOS zip 输出（已 gitignore）
```

站点侧新增两个文件（在 `facesworld` 仓库）：

```
js/host-detect.js      判断"是否被桌面应用打开"
js/resourcepacks.js    据此加载本地资源包
editor.html            浏览器里打开时的导流页
```

---

## 编辑器怎么工作

### 代码分层

编辑器前端参照 VS Code 的 `base / platform / workbench` 三层拆开，依赖方向
严格单向：

```
workbench/  视图与装配    标签栏、侧栏、状态栏、预览、命令面板
    ↓
services/   业务服务      账号、文档、主题、资源包、工作台状态、宿主桥
    ↓
platform/   平台能力      命令、快捷键、通知、存储
    ↓
core/       基础设施      事件、可释放对象、依赖注入容器
```

反向依赖一律用事件解开。比如「登录成功」不是一个函数调用，而是
`AuthService` 广播 `onDidChangeUser`，状态栏、侧栏、欢迎页各自订阅。

为什么这么拆：改造前是一个 1819 行的 `app.js`，18 个函数共享同一份全局
状态，每个改状态的地方都得自己记得调 `renderXxx()`——漏一处就是「改了
但界面没刷新」。现在状态只有服务能改，改完自动广播，界面不存在漏刷的可能。

三个直接可见的收益：

| 能力 | 改造前 | 改造后 |
|---|---|---|
| 命令面板（`Ctrl+Shift+P`） | 没有 | 22 条命令可搜索，显示各自快捷键 |
| 新增一个操作 | 改快捷键表 + 若干按钮的 onclick | 注册一条命令 |
| 资源包追加快捷键 | 做不到（要改源码） | 可以（`keybindings.register`） |

### 快捷键

| 快捷键 | 作用 |
|---|---|
| `Ctrl+Shift+P` / `F1` | 命令面板 |
| `Ctrl+S` | 保存 |
| `Ctrl+W` | 关闭当前标签 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 下一个 / 上一个标签 |
| `Ctrl+O` | 资源管理器 |
| `Ctrl+Alt+C` | 组件库 |
| `Ctrl+P` | 预览当前页面 |
| `Ctrl+Shift+T` | 临时切换深浅色（仅本次会话） |
| `Shift+Alt+F` | 格式化文档 |

### 组件库

左侧活动栏第四个图标（`Ctrl+Alt+C`）打开组件库：二十九个可直接插入正文的
HTML 片段，按「文本 / 结构 / 引用与强调 / 媒体 / 评级卡 / 代码」分组，
顶部的筛选框按名称过滤。

点一条，片段插到光标处，**片段里的占位文字会被选中**——直接打字就替换掉它，
不用先删除再输入。分隔线、内联表情这类没有占位内容的东西，光标落在片段之后。

三件事值得说明：

- **数据在 `workbench/components.js`**，视图只负责按 `group` 渲染。加组件
  改那一个文件，不碰界面代码。
- **片段里的类都是 `css/common.css` 里真实存在的**。站点用类名驱动样式，
  写错一个类名插进去就是一段没样式的裸文字。比如章节标题是 `<h2>`
  （`.region-content h2`），不是早期那个已经被删掉的 `.h3-title`。
- **只读标签里列表仍然显示，只是点不动**。整片空白会让人以为"组件库坏了"。

插入走的是 `editor.insert()`，它做两件兜底：

1. 用 `executeEdits` 而不是 `setValue`，所以 `Ctrl+Z` 能撤回
2. 光标若停在骨架行（`<!-- EDIT_START -->` 那类）上，插入点自动挪到该行之后
   ——否则第二道锁行防线会整篇回滚，用户看到的是"点了没反应"

### 页面骨架与区段

每个页面/草稿是一份完整 HTML，用四个标记划出两个可改区段：

```html
<!-- STYLE_START -->  …  <!-- STYLE_END -->     页面级 CSS
<!-- EDIT_START  -->  …  <!-- EDIT_END  -->     正文
```

标记以外（`<head>`、侧栏、页脚）由站点模板定义，改动会破坏页面结构。

编辑器对此做两道防线：

1. **按键层拦截**：光标落在骨架行上时，会改内容的按键直接被吞掉
2. **落地层回滚**：任何改动落地后比对行号，碰到骨架行就整篇回滚

第二道是必要的——粘贴、拖拽、输入法上屏、多光标编辑都绕得过按键拦截。

Monaco 本身没有"某个范围只读"的能力（那是 CodeMirror 的特性），所以只能
用拦截 + 回滚实现，而不是声明式的 `readOnly` 区域。

### 保存只提交区段

保存时**只提交 `style` 与 `editable` 两个区段**，绝不整篇覆盖。

这不只是前端习惯——`/api/page/content` 服务端对带标记的文件直接拒绝
`content` 整篇写入。两边都守住这条，页面骨架就没有被抹掉的可能。

### 为什么编辑器能登录

编辑器页面由本地回环服务（`127.0.0.1:<随机端口>`，`src/server.rs`）提供，但它的所有
`/api/*` 请求都由该服务**反向代理到线上站点**，会话 Cookie 由 Rust 侧自管的 Cookie jar
持有（`reqwest::blocking`）。

这样做的原因：

- 站点会话是 `HttpOnly` + `Secure` + `SameSite=Lax`，跨源拿不到
- Monaco 的 Web Worker 在 `file://` 下会被拒绝，必须有个 http 源
- 自定义资源协议还要额外处理 MIME 与 CSP

本地服务只绑回环地址，不监听 `0.0.0.0`——既不触发防火墙弹窗，也不会把
编辑器暴露到局域网。

代理同时负责把 `Origin` 改写成站点源，否则站点的 CSRF 校验会拒绝写操作。

### 登录 / 注册复用站点的界面

**编辑器不自带登录注册框**。点登录时，编辑器只发一句"我要登录"给宿主，
宿主切回维基视图、调用站点的 `window.fw.openAuth()`，用户看到的就是网站
上那个一模一样的登录框。登录成功后站点派发 `authchange`，宿主把会话同步
给本地代理，再切回编辑器——回来时已经登录好了。

```
编辑器（127.0.0.1）          宿主（Rust）             站点（gn0.cc）
   │                            │                          │
   ├─ fw:open-site-auth ───────►│                          │
   │                            ├─ 切到维基视图             │
   │                            ├─ fw.openAuth('login') ───►│
   │                            │                          │ 用户填表
   │                            │◄──── authchange ─────────┤
   │                            ├─ 同步 Cookie              │
   │◄── 切回 + 重新读会话 ──────┤                          │
```

为什么不自己写一套：编辑器与站点不同源，`js/account.js` 无法 import，
DOM / CSS / CSP 也不通用。曾经就是这么做的，代价是两套认证逻辑各自演进——
站点那边有邮箱登录、协议勾选、邮箱可用性实时校验、Turnstile，编辑器里
只有最基础的用户名 + 密码，还多出一套视觉。现在只维护站点那一份。

退出登录同理：会话 Cookie 归站点所有，编辑器手里只是宿主注入的副本，
自己在本地删掉没有意义。所以退出也回站点执行 `/api/account/logout`。

一个副作用：活动栏底部原先那个 `◑` 按钮（已登录时退出、未登录时登录，
没有文字说明）已经删掉了——一个图标两种语义是"莫名多出来的退出按钮"的
来源。账号操作现在统一在状态栏右侧的账号卡片上（未登录显示「登录」，
已登录显示头像 + 用户名），退出登录收进命令面板 `Ctrl+Shift+P`。

---

## 资源包

用户可以装扩展来改站点外观、给编辑器加功能。资源包是放在 `resourcepacks/` 里的 zip（或解压好的目录），根目录有 `pack.json`：

```json
{
  "id": "my-pack",
  "name": "我的资源包",
  "version": "1.0.0",
  "author": "你的名字",
  "description": "一句话说明",
  "site": { "css": ["style.css"], "js": [] },
  "app":  { "css": [], "js": ["enhance.js"] }
}
```

`site` 组的文件注入维基页面，`app` 组注入编辑器。完整格式见
[`docs/resourcepacks.md`](docs/resourcepacks.md)。

`resourcepacks/` 出厂时是**空目录**——里面只有用户自己装的东西。示例包放在
[`examples/sample-mono/`](examples/sample-mono/)，需要时手动复制进去即可。

### 三个环节

| 环节 | 做什么 |
|---|---|
| **下载** | 下载中心的 zip 被应用接管，直接落到 `resourcepacks/`，不弹另存为 |
| **启动** | 扫描目录：解压 zip、校验清单、登记错误。**不执行任何包代码** |
| **运行** | 维基页面与编辑器各自按清单加载 CSS/JS —— 包代码在这里才真正跑起来 |

第三行是关键：宿主侧没有 DOM，包内容只能在浏览器环境里执行。所以启动时做的是
"登记"，执行交给 WebView2 里的页面。详见下一节。

### 站点怎么知道"这是应用"

维基视图加载的是线上域名，站点本身无从得知访问来自应用。所以应用打开维基时会在地址上带 `?__fw_host=<端口>`：

```
https://facesworld.gn0.cc/?__fw_host=53211
```

站点脚本 `js/host-detect.js` 读出端口后，向 `http://127.0.0.1:<端口>/__packs.json`
验证一次（校验响应里的 `host: "app"`），确认后才加载资源包。

**普通浏览器没有这个参数**，加载器直接返回，不发任何请求——所以资源包不会影响任何网页访客。

端口是系统随机分配的，所以不能写死；`sessionStorage` 记住它，让应用内的站内跳转也能带上。

### 安全边界

本地服务会以当前登录用户的身份转发 `/api/*`，所以它必须有鉴权：

- **访问令牌**：每次启动随机生成，只通过 URL 参数发给应用自己打开的页面。
  `/api/*`、`/__packs.json`、`/__packs/*` 都要求令牌；`/__editor/*`（纯 UI 资源）
  不要求。无令牌或错令牌一律 403。
- **CORS**：跨源响应头按 Origin 回显，但真正的授权是令牌——有合法 Origin
  没令牌照样拒绝。
- **解压防护**：逐条校验目标路径必须落在包目录内，`../../x` 这类越界条目
  不会被写出。
- **清单不再 `ACAO: *`**：原来任意网页都能读到"用户装了哪些包"。
- 单个包出错（坏 zip、坏 JSON、缺文件）不影响其他包，也不会让应用起不来。
- **包里的 JS 与站点自身脚本同权限**，所以只能装可信来源的包。

### 诊断

失败路径不再是无声的。日志写在：

```
%LOCALAPPDATA%\FacesWorld\logs\app.log      （滚动，最多 4 个文件 × 512 KB）
```

Release 构建同样会写——原来这些位置用的是 `Debug.WriteLine`，在
`-c Release` 下被编译器整体删除，用户只会看到"点了没反应"。

日志不含用户数据（不写文件内容、不写令牌）。

### 为什么解压而不是就地读 zip

zip 里的 CSS 常带 `url(./bg.png)` 相对路径，浏览器必须能按相对路径取到同目录文件。
解压到 `%LOCALAPPDATA%\FacesWorld\packs\<名字>-<内容哈希>\` 后直接按路径服务即可；
用内容哈希做目录名，包更新后旧目录自然失效。

---

## 窗口

用**自绘标题栏**替代系统标题栏，界面与站点是同一套配色：

```
┌──────────────────────────────────────────────────────────┐
│ 页面名称  站点▾                    [头像 用户名] ─ □ ✕  │
└──────────────────────────────────────────────────────────┘
```

- **标题**来自网页的 `document.title`，SPA 切页时自动更新
- **「站点」** 下拉：主站 / 沙盒 / 下载 / 职员 / 其他，以及搜索与编辑器切换
- **账户区**：已登录显示头像 + 用户名，点它进个人主页；未登录显示「登录」
- **窗口按钮**自绘：最小化 / 最大化 / 关闭，悬停有反馈，关闭键变红

### 为什么不用系统标题栏

站点的配色有深色、浅色、以及**用户自定义颜色主题**三种。系统标题栏只能
跟随 Windows 主题，跟站点对不上，看起来像两个程序拼在一起。

代价要自己补：拖动、边缘缩放、最大化、默认的窗口阴影与圆角。这些在
`src/host.rs` / `src/win.rs` 里用 `WM_NCHITTEST` 与 DWM 接口实现。

### 配色怎么跟随自定义主题

标题栏是 GDI 自绘的原生控件（`src/titlebar.rs`），画不出 CSS 的层叠效果，所以只能**读网页算好的色值**：

1. 页面加载完成后，从 `getComputedStyle` 读 `--bg-nav` / `--text-primary` 等变量
2. 网页里装一个 `MutationObserver`，主题切换时 `postMessage` 通知宿主
3. 宿主（Rust）重新读一次变量，注入给标题栏

自定义颜色主题是用户往 `documentElement` 写 CSS 变量，所以第 2 步的观察器
监听 `style` 与 `data-theme` 属性就能捕获。

> 色值解析同时认 `#rrggbb` 与 `rgb(...)` 两种。站点 CSS 变量本身是十六进制，
> 只认 `rgb()` 会导致每次都命中回退值——表现就是"切了浅色，标题栏还是黑的"。

### 应用内的版面修正

站点的 `.left-sidebar` 是 `position: fixed; top: 0`，按**视口**定位。在浏览器里
视口就是网页，没问题；在应用里视口上方还有标题栏，于是：

- 侧栏顶部会被标题栏压住 → 注入样式把标题栏高度补进它的 `padding-top`
- 侧栏贴左且脱离文档流，会盖住居中的正文 → 给 `.wiki-wrapper` 加左边距

这些修正**只注入到应用内的页面**，浏览器访客不受影响。同理，网页右上角的
账户区在应用里被隐藏（标题栏已有入口，且那块会被窗口按钮压住）。

---

## 构建

### 1. 先构建编辑器

```powershell
cd E:\GitHub\facesworld-pc\editor
npm install
npm run build
```

产出 `src/dist/`（约 6.8 MB）：`app.js`（含 Monaco）、`app.css`（Monaco 内核样式）、
`ui.css`、三个 Worker、图标字体。

> **`npm run build` 与 `npm run build:selfcheck` 产出不同的 `dist/`。**
>
> | 命令 | `__FW_DEV_HOOKS__` | 用途 |
> |---|---|---|
> | `npm run build` | `false` | **生产构建**，发布用 |
> | `npm run build:selfcheck` | `true` | 自测用，会把 `__fwWorkbench` 等调试句柄挂到 window 上 |
>
> 后者跑完不会自动还原。打完自测包之后直接 `cargo build --release`，就会把带调试
> 钩子的编辑器打进发布版。**发布前务必重跑一次 `npm run build`。**
>
> 这条不是理论风险：`tests/host-contracts.mjs` 里那条"dev 钩子不该泄漏进
> 生产产物"的断言，就是因为这件事曾经发生过才加的。该测试检测到 dev 构建时
> 会跳过并提示，而不是失败——但它跳过意味着**那次没有验证生产产物**，
> 发布前应先跑生产构建让它真正执行。

### 2. 再构建 Rust 外壳

仓库根就是 Rust crate 根（`Cargo.toml`、`build.rs`、`src/` 都在根目录）：

```powershell
cd E:\GitHub\facesworld-pc
cargo build --release
```

`editor/src/dist/**` 会由 `build.rs` 生成内嵌资源表、作为**内嵌资源**打进
`target\release\FacesWorld.exe`，所以分发时不需要附带任何编辑器文件——但**顺序不能反**：
`dist/` 不存在时构建会给出警告，打出来的包里编辑器打不开。

GNU 工具链（`stable-x86_64-pc-windows-gnu`）下 `build.rs` 还会把 `WebView2Loader.dll`
复制到 `target\release\`，分发时与 `FacesWorld.exe` 放在一起；MSVC 工具链静态链接加载器，
产物是单文件。Windows 上推荐 MSVC，本机开发环境用的是 GNU 工具链。

### 分发

- **Windows 安装包**：`powershell -ExecutionPolicy Bypass -File installer\build.ps1`
  会先做编辑器生产构建、再 `cargo build --release`，最后用 Inno Setup 打出
  `dist\FacesWorld-<版本>-windows-x64-rust.exe`（约 4.3 MB）。安装后目录里带
  `FacesWorld.exe`、`WebView2Loader.dll` 与空的 `resourcepacks\` 目录。
- **macOS**：`bash scripts/build-macos.sh` 产出 `dist/macos/Face's World.app` 与
  `dist/macos/<version>-macos-<arch>.zip`（见下节）。
- **Linux**：`bash scripts/build-linux.sh` 产出 `dist/linux/FacesWorld-linux-x64/` 便携目录与
  `dist/linux/<version>-linux-x64.tar.gz`（见下节）。

### macOS 版（Rust 外壳，WKWebView）

macOS 版与 Windows 的 Rust 外壳共用编辑器产物与本地服务，宿主层改用
`tao` + `wry`（WKWebView）+ `objc2-app-kit`：

```bash
# 需要 macOS 11+、Xcode Command Line Tools、Rust stable、Node.js 20+
cd editor && npm ci && npm run build
cd .. && bash scripts/build-macos.sh               # 默认当前架构（Apple Silicon → arm64）
# 或指定 Intel：bash scripts/build-macos.sh --arch x64
```

产物在 `dist/macos/`：`Face's World.app` 与 `<version>-macos-<arch>.zip`。
脚本做 ad-hoc 签名（无 Developer ID 与公证），首次打开需右键「打开」或在
「系统设置 → 隐私与安全性」里放行。

也可以由 GitHub Actions 构建：`.github/workflows/build-macos.yml` 在 `macos-latest` 上
真实编译 arm64 与 x64 两个目标、跑单元测试与契约测试，并上传 zip artifact。

**预编译包**：GitHub Release [`v1.1.1`](https://github.com/A-weixiao/facesworld-pc/releases/tag/v1.1.1)
提供 Windows、macOS 与 Linux 的 Rust 正式版（v1.1.0 的修订版，三平台共用同一版本号与同一源码提交）；

| 平台 | 资产 |
|---|---|
| Windows x64 | `FacesWorld-1.1.1-windows-x64-rust.exe`（Inno Setup 安装包） |
| macOS Apple Silicon | `1.1.1-macos-arm64.zip` |
| macOS Intel | `1.1.1-macos-x64.zip` |
| Linux x64 | `1.1.1-linux-x64.tar.gz`（便携 tar.gz，含启动脚本、桌面入口与图标） |

> 说明：`v1.1.0` 是首个正式版（Windows + macOS）；`v1.1.1` 新增 Linux x64 版并修复若干细节。旧标签 `v1.1.0-alpha`（更名前为 v1.0.8-alpha）保留为历史测试版。

macOS 版的数据目录：

- 窗口状态：`~/Library/Application Support/FacesWorld/window.json`
- 资源包：`~/Library/Application Support/FacesWorld/resourcepacks/`
- 日志：`~/Library/Logs/FacesWorld/app.log`

### Linux 版（Rust 外壳，WebKitGTK）

Linux 版与 Windows / macOS 共用同一份编辑器产物（`editor/src/dist`）、本地回环服务与资源包实现，
宿主层改用 `tao` + `wry`（WebKitGTK 4.1）+ GTK3，源码在 `src/linux.rs`。

#### 构建

前置：Ubuntu 22.04+ / Debian 12+ / Fedora 36+ 等现代发行版（glibc 2.35+）、Rust stable（1.92+）、Node.js 20+，
以及 GTK3 / WebKitGTK 4.1 开发包：

```bash
sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev libgdk-pixbuf-2.0-dev libssl-dev file

# 1. 构建编辑器（生产产物；与 Windows / macOS 共用同一份 dist）
cd editor && npm ci && npm run build

# 2. 在仓库根构建并打包（默认当前机器架构）
cd .. && bash scripts/build-linux.sh
# 指定架构：bash scripts/build-linux.sh --arch arm64（需在 arm64 机器上，或自行配置交叉编译环境）

# 产物：
#   dist/linux/FacesWorld-linux-x64/FacesWorld             可执行文件（内嵌编辑器，~12 MB）
#   dist/linux/FacesWorld-linux-x64/                       便携目录（启动脚本、桌面入口、图标、说明）
#   dist/linux/1.1.1-linux-x64.tar.gz                      分发包
```

也可以只编译：在仓库根 `cargo build --release`（产物 `target/release/FacesWorld`），再 `bash scripts/bundle-linux.sh --skip-build` 组装。
Linux 上 Cargo 使用 `rustls` + 内置 WebPKI 根证书，**运行时不依赖 OpenSSL**，也不需要 WebView2Loader 之类的 DLL。

GitHub Actions：`.github/workflows/build-linux.yml` 在 `ubuntu-24.04` 上安装依赖、跑 Rust 单元测试与宿主/编辑器契约测试，
真实链接 x64 可执行文件并上传 tar.gz artifact；同时用 `aarch64-unknown-linux-gnu` 目标做 `cargo check` 交叉类型检查。

#### 运行与依赖

```bash
./FacesWorld                                  # 直接运行可执行文件
./facesworld                                  # 或用启动脚本（解析符号链接后 exec）
./facesworld https://abc123.facesworld.pages.dev   # 指定站点地址（与 Windows / macOS 相同）
./install-desktop.sh                          # 可选：为当前用户安装桌面菜单项（只写 ~/.local/share/applications 与图标）
```

运行依赖（多数桌面发行版已自带）：GTK 3.24+、WebKitGTK 4.1（`libwebkit2gtk-4.1-0`）、libsoup 3、GDK-Pixbuf、GLib、X11 运行库
（XWayland 下可用；纯 Wayland 会话需要 XWayland）。Debian / Ubuntu 对应包：
`sudo apt install libgtk-3-0 libwebkit2gtk-4.1-0 libgdk-pixbuf-2.0-0`。

#### Linux 版的功能与平台差异

- **两个视图**：维基与编辑器各自一个 WebKitGTK `WebView`，共享同一个窗口；编辑器按需创建，`Ctrl+E` 切换，
  `Ctrl+R` 刷新，`Ctrl+Home` 回首页，`F11` 全屏，`Ctrl+Shift+Q` 退出（Linux 的 `Ctrl+Q` 常被终端/桌面占用，故用带 Shift 的组合）。
- **菜单栏**：GTK `MenuBar` 提供 文件 / 编辑 / 视图 / 站点。站点菜单与 Windows / macOS 同源（主站、沙盒站、下载站、职员站、其他站点、
  页面搜索、用户搜索、切换编辑器）。编辑菜单的撤销/重做/剪切/复制/粘贴/全选经 WebKitGTK 编辑命令作用于当前视图；
  `Ctrl+Z/C/V/X/A` 不被菜单截获，由 WebKitGTK 原生交给页面，保证 Monaco 自己的撤销栈与剪贴板逻辑正常工作。
- **原生对话框**：安装资源包确认与未保存退出确认使用 GTK `MessageDialog`，按钮顺序为「取消」「安装/退出」，**默认按钮与回车都是取消**。
- **资源包下载拦截**：仅本站的 `.zip` / `.fwpack` 会被接管；用户确认后改写到每用户数据目录的 `resourcepacks/`，
  完成后重新扫描并通知编辑器 `__fwReloadPacks`；站外压缩包按浏览器默认行为下载。在便携目录的 `resourcepacks/` 放包也会在启动时扫描。
- **会话与主题同步**：维基 WebView 的 Cookie（含无 Domain 的 host-only Cookie，如 `sid`）同步给本地代理，登出清空代理会话；
  主题、标题、账户信息按同一套注入脚本探测，主题推给编辑器并去重；编辑器索取主题、请求站点登录/注册、站点登出、`fw:saved` 都经 wry IPC 路由到宿主。
- **窗口与托盘**：使用系统原生标题栏与窗口按钮（不自绘标题栏、不在标题栏画头像；与 macOS 首版相同的已知差异：维基视图的账户入口在网页自身或编辑器状态栏）。
  开启「最小化到托盘」后关闭按钮隐藏窗口到托盘（`GtkStatusIcon`，需要 X11 系统托盘区或兼容 StatusNotifier 的桌面环境）；
  没有可用托盘宿主时退回为普通最小化，避免窗口「消失」；托盘菜单提供「显示 Face's World / 退出 Face's World」，退出同样先确认未保存改动。
- **开机自启**：开启后在 `${XDG_CONFIG_HOME:-~/.config}/autostart/cc.gn0.facesworld.autostart.desktop` 写入标准 XDG Autostart 桌面项
  （`Exec` 按 Desktop Entry 规范转义路径中的空格、`$`、`%` 等），关闭时删除自己的文件，不动其它自启项。
- **单实例保护**：`${XDG_DATA_HOME:-~/.local/share}/FacesWorld/FacesWorld.lock` 上 `flock(LOCK_EX|LOCK_NB)`；第二实例核对 `/proc/<pid>/comm` 后向已有实例发 `SIGUSR1`，
  已有实例从托盘/最小化恢复并聚焦，第二实例直接退出，不启动本地服务。
- **自动更新**：平台资产为 `<version>-linux-x64.tar.gz` / `<version>-linux-arm64.tar.gz`（Release 需带 SHA-256 digest）。
  下载并校验后由独立 POSIX `sh` 脚本等待旧进程退出 → `tar -xzf` 解压到临时目录 → 找到包内 `FacesWorld` → 备份旧文件 →
  同目录 `cp` + `mv` 原子替换 → 启动新版本；若新版本 1 秒内退出则恢复旧版本并重启。只替换可执行文件，**用户数据目录完全不动**。
- **诊断日志**：`${XDG_STATE_HOME:-~/.local/state}/FacesWorld/logs/app.log`（4 × 512 KB 滚动，UTC 时间戳）；「打开日志目录」用 `xdg-open`。
- **外部链接**：仅放行 `http://` / `https://`，经 `xdg-open`（回落 `gio open`）以单个参数打开，不经过 shell。

Linux 数据位置（XDG Base Directory）：

| 内容 | 路径 |
|---|---|
| 窗口状态、应用设置 | `${XDG_DATA_HOME:-~/.local/share}/FacesWorld/`（`window.json`、`app-settings.json`） |
| 用户资源包 / 解压缓存 | 同上 `resourcepacks/` 与 `packs/` |
| WebView 数据 | 同上 `webkit/`（维基）与 `webkit-editor/`（编辑器） |
| 诊断日志 / 更新日志 | `${XDG_STATE_HOME:-~/.local/state}/FacesWorld/logs/app.log` 与 `update.log` |
| 开机自启 | `${XDG_CONFIG_HOME:-~/.config}/autostart/cc.gn0.facesworld.autostart.desktop` |

设置环境变量 `FACESWORLD_STATE_DIR` 可把状态目录（窗口状态、应用设置、资源包、WebView 数据）改到别处，便于便携运行或测试。
`XDG_*` 变量按规范只有绝对路径才生效。

#### Linux 版的验证状态

Linux 版在开发机（Windows）上只能做交叉类型检查，真实链接与运行由 GitHub Actions `build-linux` 工作流在 `ubuntu-24.04` 上完成：

- 本机：`editor` 生产构建；`cargo test --offline` 58 项通过、1 项联网测试忽略（含 Linux 自启路径 / desktop 项转义、Linux 更新脚本与资产选择测试）；
  宿主契约 `rust-contracts` 22 项、`script-section` + `host-contracts` 15 项通过；`check-security` / `check-app-sync` / `check-site-auth` / `check-mutation` 通过；
  `cargo check --target x86_64-unknown-linux-gnu`（`DOCS_RS=1` 跳过 pkg-config）对 `src/linux.rs` 与共享模块**类型检查通过**，不产出 Linux 二进制。
- GitHub Actions：`build-linux` 在 Ubuntu 24.04 上安装 GTK3 / WebKitGTK 4.1 开发包，真实编译、跑测试并打包 `1.1.1-linux-x64.tar.gz` 作为 artifact；v1.1.1 发布时 run [51875035028](https://github.com/A-weixiao/facesworld-pc/actions/runs/51875035028) 两个 job 均通过（x64 真实链接并上传 tar.gz；arm64 交叉 `cargo check` 通过，仅类型检查不产出 arm64 包）。
- **未做人工界面实测**：WebKitGTK 下的视图切换、注入同步、登录复用、下载拦截、托盘与自启、更新替换重启都只经过类型检查 / 单元测试 / 契约测试，
  尚未在带桌面的 Linux 上运行验证；首次实机运行请留意日志。
### v1.1.0 / v1.1.1 发行说明

**v1.1.1 已发布**（v1.1.0 的修订版，当前版本号 `1.1.1`）：新增 **Linux x64 版**（WebKitGTK + GTK3，便携 tar.gz，与 Windows / macOS 同版本发布），并把 Linux 宿主、XDG 数据/状态目录、XDG Autostart、GTK 托盘/对话框与 Linux 自动更新脚本并入本仓库；同时修复若干细节。发行说明见 [docs/releases/v1.1.1.md](docs/releases/v1.1.1.md)。

v1.1.0 是 Rust 线的首个正式版（2026-12-25 发布），主题是**自动更新与更新设置**（版本号位 B = 1）：首次提供自动更新与
「应用设置」（更新设置：正式版 / 测试版；最小化到托盘；开机自启），macOS 支持随此版正式交付，Rust 外壳转正（Windows + macOS）；完整说明见 [docs/releases/v1.1.0.md](docs/releases/v1.1.0.md)。
版本号语义为 **应用.版本号.修订号**：`1.1.1` 是 `1.1.0` 的修订号更新（当前版本号的修订）；`1.(x+1).0` 是新的主题更新，其内容**不需要**包含 `1.x.y` 的修订内容。
按标准语义（SemVer 预发布规则）：测试版（预发布）期间引入并保留到正式版的变更，属于该正式版的更新内容，必须写入正式版发行说明。

与 Windows 版的首版差异：macOS 使用系统原生标题栏与菜单栏（不自绘标题栏、无标题栏头像；
维基视图因账户区被隐藏而看不到当前账号，也没有「登录 · 注册」按钮，登录/退出需从编辑器
的状态栏账号卡片发起）、右键菜单为 WKWebView 默认菜单、日志时间为 UTC。快捷键为 `⌘E` 切换视图、`⌘R` 刷新、
`⌘Home` 回首页、`F11` 全屏、`⌘Q` 退出；资源包安装确认与未保存退出确认使用原生
`NSAlert`，默认按钮均为「取消」。Linux 的差异见上文「Linux 版的功能与平台差异」。完整说明见 [docs/rust-port.md](docs/rust-port.md)。
### 改站点地址

默认地址是 `https://facesworld.gn0.cc`，定义在 `src/win.rs` 与 `src/mac.rs` 顶部的
`HOME_URL`：

```rust
const HOME_URL: &str = "https://facesworld.gn0.cc";
```

也支持命令行临时指定（测预览部署）：

```powershell
FacesWorld.exe https://abc123.facesworld.pages.dev
```

编辑器里的 API 请求会跟着走同一个地址。

---

## 快捷键

### 程序级

> 下表为 Windows 版；macOS 版对应 `⌘E` / `⌘R` / `⌘Home` / `F11` / `⌘Q`。

| 按键 | 作用 |
|---|---|
| `Ctrl + E` | 维基 ↔ 编辑器 |
| `F11` | 全屏 / 退出全屏 |
| `Ctrl + Home` | 回到站点首页 |
| `Ctrl + R` | 刷新当前视图 |

### 编辑器

见上文「[编辑器的快捷键](#快捷键-1)」。编辑器内的按键全部通过
`platform/keybinding.js` 的注册表声明，同一张表也驱动命令面板右侧的
快捷键提示——所以那张表与代码永远一致，不会像手写文档这样过期。

---

## 样式统一

程序主动去掉了所有"这是个浏览器"的痕迹：

| 项目 | 设置 |
|---|---|
| 默认右键菜单 | **关闭**（原本有「检查元素」「另存为」「打印」「查看源代码」） |
| 自建右键菜单 | 深色，配色对齐站点（`#1a1a1a` 底 / `#c0c0c0` 字） |
| 左下角链接预览条 | 关闭 |
| DevTools（F12） | 维基视图关闭；编辑器视图保留（应用未正式分发，先留着排查问题） |
| 自动填充 / 密码保存弹窗 | 关闭（这两个会弹出浏览器样式的提示） |
| 触屏横滑返回 | 关闭（容易误触） |

编辑器界面配色直接取自站点 `css/common.css` 的 `:root` / `[data-theme="light"]`，
不另起一套色板，两边看起来是同一件东西。

---

## 窗口状态记忆

关掉时的窗口大小、位置、是否最大化、停在哪个视图，下次打开自动恢复：

```
%LOCALAPPDATA%\FacesWorld\window.json
```

拔掉外接显示器后再打开也不会跑到屏幕外（会检查坐标是否落在某块屏幕内，
不在就居中）。

浏览器数据也在这里：`%LOCALAPPDATA%\FacesWorld\WebView2`（维基）与
`WebView2Editor`（编辑器）。两者分开，互不影响登录态之外的缓存。

---

## 硬性要求

**必须装 WebView2 运行时。**

Windows 11 自带；Windows 10 多数也自带（Edge 的组件）。没装时程序会弹提示并给出下载链接。
Rust 外壳是原生可执行文件，**不再需要 .NET 运行时**（旧 C# 稳定版 v1.0.0–v1.0.8 才需要）。
macOS 11+ 使用系统自带的 WKWebView，无额外运行时依赖。

---

## 自测

全部离线运行、不碰生产数据：

```powershell
cd E:\GitHub\facesworld-pc\editor

npm run test          # 核心五套

npm run test:editor   # 编辑器本体（57 项）：UI、骨架锁行、区段保存、历史、
                      #   主题、命令面板、命令/快捷键注册表、事件驱动的状态同步、
                      #   认证是否已复用站点、组件库（分组/插入/只读/撤销）
npm run test:workers  # Monaco Worker（5 项）：格式化、语言服务
npm run test:landing  # 站点落地页（10 项）
npm run test:site     # 站点导流改动（7 项）
npm run test:auth     # 登录复用站点的契约（28 项）：注入脚本实测 + 双向消息路由
```

资源包相关（需要先 `cargo build --release`，脚本会自己拉起 `target\release\FacesWorld.exe`）：

```powershell
npm run test:packs        # 真实外壳链路（7 项）：应用 → 站点 → 注入
npm run test:packs:logic  # 加载器纯逻辑（11 项），需应用已在运行
npm run test:packs:zip    # zip 加载与恶意包（12 项），需应用已在运行
npm run test:packs:panel  # 资源包面板 UI（9 项），需应用已在运行
```

锁定与撤销的回归：

```powershell
node check-lock-scope.mjs   # 6 项：行尾可换行、行内不可改、标记不可删
node check-undo.mjs         # 3 项：回滚本身可撤销但不弹跳
node check-site-fixes.mjs   # 12 项：站点侧鉴权/编号/邮箱修复
node check-titlebar.mjs     # 8 项：标题栏版面、账户区隐藏、主题跟随（需 CDP 端口）
```

`test:editor` 与 `test:workers` 需要先用 `npm run build:selfcheck` 构建
（会把调试句柄挂到 `window.__editorTest`，正式构建不挂）。

脚本用系统 Edge 而不是 Playwright 自带 Chromium——应用运行在 WebView2 里，
WebView2 就是 Edge 的内核，同内核验证才有意义。

### 宿主层测试（仓库根目录）

```powershell
cd E:\GitHub\facesworld-pc
npm test              # 下面两套一起跑
npm run test:host     # 宿主契约：script-section + host-contracts（Rust 外壳 + 编辑器产物）
npm run test:editor   # 转发到 editor/ 的 npm test（编辑器全套）
npm run test:rust     # Rust 宿主契约（rust-contracts，含 macOS 宿主与更新模块）
npm run test:cargo    # cargo test --locked（Rust 单元测试）
```

`test:host` 里的 `host-contracts.mjs` 有一条**依赖 `dist/` 产物性质**的断言：

- `dist/` 不存在 → 跳过
- `dist/` 是 `build:selfcheck` 产物（含 `__fwWorkbench`）→ 跳过，并提示怎么跑生产构建
- `dist/` 是生产构建 → 真正断言 `__fwHostState` 存在、dev 钩子未泄漏

也就是说，**想让这条断言真正生效，得先跑一次 `npm run build`**。
平时开发跑 `build:selfcheck` 时它跳过是正常的；发布前请务必用生产构建跑一遍。

---

## 当前状态

- ✅ 维基视图（实时加载线上站点，窗口状态记忆）
- ✅ 编辑器视图（Monaco 内核，多标签，深浅色，断网可用）
- ✅ 骨架锁行（按键拦截 + 落地回滚双防线）
- ✅ 只提交区段的保存路径（前后端一致）
- ✅ 草稿 / 页面列表、历史版本只读快照、本地预览
- ✅ 本地回环服务 + API 反向代理（会话、CSRF、冲突处理）
- ✅ 站点侧 `/editor.html` 导流页与「打开编辑器」入口
- ✅ 资源包：zip 安装、站点注入、编辑器注入、面板管理、下载自动落盘
- ✅ 本地服务令牌鉴权（堵住本机任意进程借代理操作用户账号）
- ✅ Release 构建有可查日志
- ✅ Windows 安装程序（Inno Setup，`installer/build.ps1` 产出）；macOS 为 ad-hoc 签名的 .app/.zip（未公证）；Linux 为便携 tar.gz（`scripts/build-linux.sh` / `scripts/bundle-linux.sh` 产出，v1.1.1 起）
- ⬜ 自定义 URL 协议（`facesworld://edit?path=`）—— 可选增强，未实现：让网页 / 书签 / 外部程序通过链接唤起桌面应用并打开指定页面或文件；需要 Windows 注册表（`HKCU\Software\Classes\facesworld`）与 macOS `Info.plist` 的 `CFBundleURLTypes`，加单实例转发与参数校验
- ⬜ 资源包的签名与来源校验 —— 属于**站点侧**的改动（与站点 503 的原因之一「完善与 PC 端应用的融合」相关），由站点发放与校验，不属于桌面应用能力，暂不在客户端处理
- ✅ 托盘最小化 / 开机自启（应用设置，v1.1.0-alpha 起可用，见下）
- ✅ 单实例保护：已有实例在运行时再次启动只激活已有窗口并退出（Windows 命名互斥体 `Local\FacesWorld.SingleInstance` + `FindWindowW("FacesWorldShell")`；macOS `flock` 锁文件 + `NSRunningApplication` 激活；Linux `flock` + `SIGUSR1` 恢复已运行窗口），避免两个实例争用设置 / 窗口状态 / 日志 / WebView 数据目录
- ✅ 应用内可感知性：设置页显示**当前版本**、提供**手动「检查更新」**（失败原因与结果可见，自动更新仍静默）、显示**上次更新**（`last-install.json`）与**打开日志目录**入口；首次最小化到托盘给一次性提示（Windows 托盘气泡 / macOS Dock 跳动），托盘菜单含「显示 / 退出」，macOS 点 Dock 图标（`Reopen`）恢复隐藏窗口
- 📱 手机 APK：独立仓库 **facesworld-android** 已存在，目前还只是一个单纯的浏览器；计划等 PC v1.1.0 完工、网站 UI 全面美化后再继续做
- ✅ macOS 版（Rust 外壳 / WKWebView）：arm64 与 x64 构建脚本、GitHub Actions 工作流；⚠️ 尚未在实机上人工验证界面交互
- ✅ Linux 版（Rust 外壳 / WebKitGTK + GTK3，v1.1.1 起）：x64 便携 tar.gz、GitHub Actions `build-linux`；arm64 仅类型检查；⚠️ 尚未在带桌面的实机上人工验证界面交互

## Rust 桌面外壳（仓库根 crate）：Windows + macOS + Linux

桌面端现在只有一套实现：仓库根的 Rust crate（`Cargo.toml` / `build.rs` / `src/`）。
原 C# 实现（`src/*.cs`）已移除，仅保留在 Git 历史与旧版 Release 中。

- **Windows**：`src/win.rs` 直接调用 `windows` / `webview2-com` 实现 Win32 + WebView2 宿主；
  通过 `ICoreWebView2Controller::add_AcceleratorKeyPressed` 处理 Ctrl+E / Ctrl+R / Ctrl+Home / F11，
  **WebView2 聚焦时程序级快捷键同样生效**。
- **macOS（11+）**：`src/mac.rs` 使用 `tao` + `wry`（WKWebView）+ `objc2-app-kit`，
  原生标题栏与菜单栏，快捷键为 ⌘E / ⌘R / ⌘Home / F11 / ⌘Q，详见下文「macOS 版」。
- **Linux**：`src/linux.rs` 使用 `tao` + `wry`（WebKitGTK 4.1）+ GTK3，原生标题栏、GTK 菜单栏 / 托盘 / 对话框，
  快捷键为 Ctrl+E / Ctrl+R / Ctrl+Home / F11 / Ctrl+Shift+Q，详见下文「Linux 版」。
- 三个平台共用 `server.rs` / `packs.rs` / `bridge.rs` / `theme.rs` / `log.rs` / `update.rs` / `autostart.rs`，
  并内嵌同一份 `editor/src/dist` 产物，站点与编辑器前端无需任何改动。
- 自动更新：启动后延迟检查 GitHub Releases，无新版本静默、有新版本自动下载校验并安装；
  更新通道（正式版 / 测试版，默认正式版）在站点「设置 → 应用设置 → 更新设置」里选，存本机
  `app-settings.json`。版本号 `A.B.C` 的语义是 **应用.版本号.修订号**：`B` 是版本号（一次有主题的大更新），
  `C` 是修订号（当前版本号的修订）；正式版通道只接收正式版（修订号与版本号更新都收，当前为预发布时同号正式版也收），
  测试版通道接收更新的预发布版。
- 应用设置（站点「设置 → 应用设置」，仅桌面应用内、版本 ≥ `1.1.0-alpha` 时显示）：更新设置（正式版 / 测试版）、**最小化到托盘**（关闭窗口时隐藏到系统托盘 / macOS 菜单栏，后台继续运行；托盘菜单可显示与退出）、**开机自启**（登录系统后自动启动）。三项都存在本机 `app-settings.json`，后两项由宿主立即生效：Windows 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的 `FacesWorld` 值；macOS 写 `~/Library/LaunchAgents/cc.gn0.facesworld.autostart.plist`。站点通过本地 `/__settings.json` 读写（需令牌）。
- 应用内可感知性（v1.1.0-alpha 起）：设置页「当前版本」行显示 `v1.1.0-alpha` 等版本号与更新状态，**「检查更新」**按钮触发一次手动检查（`POST /__update/check`，立即返回 `checking`，设置页轮询 `GET /__settings.json` 的 `update` 字段得到 `up_to_date` / `update_available` / `failed` 及失败原因）；自动更新本身仍保持静默，只有手动检查才展示失败或无更新结果。发现新版本并下载校验通过后仍走统一安装流程（有未保存改动时暂缓，保存后再装）。**上次更新**由启动时读取 `update-pending.json` 写入 `last-install.json`（含 from / to / installedAt），设置页在 `idle` 时显示「上次更新：from → to（时间）」。**「打开日志目录」**按钮调用 `POST /__update/open-log`，由宿主用系统文件管理器打开日志目录（Windows `ShellExecuteW` / macOS `NSWorkspace`）。
- 单实例保护：启动时在创建窗口 / 本地服务之前检查——Windows 用命名互斥体 `Local\FacesWorld.SingleInstance`，`ERROR_ALREADY_EXISTS` 时 `FindWindowW("FacesWorldShell")` 找到已有主窗口并 `ShowWindow(SW_SHOW/SW_RESTORE)` + `SetForegroundWindow`；macOS 用 `~/Library/Application Support/FacesWorld/FacesWorld.lock` 的独占 `flock(LOCK_EX|LOCK_NB)`，已被占用时按 bundle id `cc.gn0.facesworld` 找到已运行实例并 `activateWithOptions`。第二个实例随即退出，不会启动本地服务或写状态文件。
- 托盘：Windows 左键单击/双击托盘图标恢复窗口、右键菜单「显示 Face's World / 退出」；macOS 点击菜单栏图标弹出「显示 Face's World / 退出」菜单；两者「退出」都走未保存改动确认。首次因最小化到托盘而隐藏窗口时给一次提示（Windows `NIF_INFO` 气泡，macOS 请求用户注意 / Dock 跳动）。macOS 窗口隐藏后点击 Dock 图标（`Event::Reopen`）也会恢复窗口。

- 设计说明、功能清单、与已移除 C# 版的历史对照、构建方式（MSVC / GNU 工具链、macOS）见 [docs/rust-port.md](docs/rust-port.md)
- Windows 快速开始：先 `cd editor && npm run build`，再在仓库根 `cargo build --release`，
  产物在 `target/release/FacesWorld.exe`（GNU 目标下同目录还需 `WebView2Loader.dll`）
- macOS 快速开始：`bash scripts/build-macos.sh`，产物在 `dist/macos/`
- Linux 快速开始：`bash scripts/build-linux.sh`，产物在 `dist/linux/`（见上文「Linux 版」）
- 单元测试：在仓库根 `cargo test`；宿主契约：`npm run test:rust`（含 macOS / Linux 宿主与更新模块契约）

---

## 已知限制

- **macOS 维基视图看不到当前账号**：原生标题栏没有账户入口，网页右上角账户区又被注入样式隐藏；
  登录/退出只能从编辑器的状态栏账号卡片发起。
- **macOS 尚未在实机上人工验证**：包括菜单栏状态项（托盘最小化）、开机自启的 LaunchAgent 写入、
  自动更新替换 `.app` 等流程；目前验证到 `aarch64-apple-darwin` 类型检查与单元测试。
- **托盘最小化 / 开机自启的 Windows 交互**未做自动化界面实测（只做了编译、单元测试与命令生成测试）；
  如系统安全软件或组策略禁用 Run 键 / LaunchAgents 写入，设置会记录日志但不影响应用使用。
- **单实例保护 / 手动检查更新 / 托盘气泡 / 打开日志目录**的界面交互未做自动化 UI 实测（仅编译、Rust 单元测试与宿主契约测试）；
  macOS 的 `flock` 单实例、`NSRunningApplication` 激活、`NSWorkspace` 打开日志与 `Reopen` 恢复仅通过 `aarch64-apple-darwin` 类型检查，未在实机验证。
- **Linux 版未在带桌面的实机人工验证**：WebKitGTK 下的视图切换、注入同步、登录复用、下载拦截、`GtkStatusIcon` 托盘与 XDG Autostart、`SIGUSR1` 单实例激活、自动更新替换重启
  只经过本机交叉类型检查、单元测试 / 契约测试与 GitHub Actions Ubuntu 构建；`GtkStatusIcon` 依赖 X11 托盘区（没有托盘宿主时退回普通最小化），
  纯 Wayland 会话需要 XWayland。Linux arm64 仅做 `cargo check` 交叉类型检查，未产出 arm64 包。

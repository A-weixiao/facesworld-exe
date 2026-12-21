# Face's World 桌面版（Windows + macOS）

把 Face's World 维基装进一个独立窗口，并附带一个真正能用的编辑器。

> 仓库已从 `facesworld-exe` 更名为 **`facesworld-pc`**（GitHub 旧地址会自动重定向）。
> Windows 版保留原 C# 与 Rust 实现；macOS 版由 Rust 外壳（`rust/`，WKWebView）提供，
> 详见 [docs/rust-port.md](docs/rust-port.md)。

---

## 它是什么

一个桌面程序，内嵌系统 WebView。Windows 上使用 Edge 浏览器内核（WebView2），
macOS（11+）上使用 WKWebView（`rust/src/mac.rs`）。窗口里有两个视图：

| 视图 | 内容 |
|---|---|
| **维基** | 实时加载 `https://facesworld.gn0.cc`，站点更新后下次打开就是新版 |
| **编辑器** | 随程序分发的完整代码编辑器，用于编辑云端草稿 |

`Ctrl + E`（macOS 上为 `⌘E`）在两个视图之间切换。程序会记住你上次停在哪个视图。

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
│   ├── check-app-sync.mjs      与 C# 外壳的会话 / 主题契约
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
│       └── dist/               ★ 构建产物，被 C# 项目内嵌
└── src/
    ├── FacesWorld.csproj
    ├── Program.cs              主程序：窗口、双视图、右键菜单、快捷键
    ├── EditorServer.cs         内嵌资源服务 + 资源包路由 + /api 反向代理
    ├── ResourcePacks.cs        资源包扫描、解压、校验、读取
    ├── PackDownloads.cs        下载拦截：zip 自动落到 resourcepacks
    ├── app.ico
    └── out/                    ★ 发布产物，整个目录打包分发
        └── resourcepacks/      空目录，用户扩展放在这里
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

编辑器页面由本地回环服务（`127.0.0.1:<随机端口>`）提供，但它的所有
`/api/*` 请求都由该服务**反向代理到线上站点**，会话 Cookie 由 C# 端
`HttpClient` 的 `CookieContainer` 持有。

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
编辑器（127.0.0.1）          宿主 C#                  站点（gn0.cc）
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

第三行是关键：C# 侧没有 DOM，包内容只能在浏览器环境里执行。所以启动时做的是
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
`Program.cs` 里用 `WM_NCHITTEST` 与 DWM 接口实现。

### 配色怎么跟随自定义主题

标题栏是 WinForms 控件，画不出 CSS 的层叠效果，所以只能**读网页算好的色值**：

1. 页面加载完成后，从 `getComputedStyle` 读 `--bg-nav` / `--text-primary` 等变量
2. 网页里装一个 `MutationObserver`，主题切换时 `postMessage` 通知宿主
3. C# 侧重新读一次变量，注入给标题栏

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
> 后者跑完不会自动还原。打完自测包之后直接 `dotnet publish`，就会把带调试
> 钩子的编辑器打进发布版。**发布前务必重跑一次 `npm run build`。**
>
> 这条不是理论风险：`tests/host-contracts.mjs` 里那条"dev 钩子不该泄漏进
> 生产产物"的断言，就是因为这件事曾经发生过才加的。该测试检测到 dev 构建时
> 会跳过并提示，而不是失败——但它跳过意味着**那次没有验证生产产物**，
> 发布前应先跑生产构建让它真正执行。

### 2. 再构建程序

```powershell
cd E:\GitHub\facesworld-pc\src
dotnet publish -c Release -r win-x64 --self-contained false -o out
```

`editor/src/dist/**` 会作为**内嵌资源**打进 `FacesWorld.dll`，所以分发时不需要
附带任何编辑器文件——但**顺序不能反**：`dist/` 不存在时构建会给出警告，
打出来的包里编辑器打不开。

### 分发

整个 `src\out\` 目录打包成 zip（约 **9.5 MB**）发给用户，解压后双击
`FacesWorld.exe`。目录里的 `resourcepacks\` 是给用户的扩展目录，**必须一起带上**
（少了它资源包无处可放，但不影响程序启动）。

### macOS 版（Rust 外壳，WKWebView）

macOS 版与 Windows 的 Rust 外壳共用编辑器产物与本地服务，宿主层改用
`tao` + `wry`（WKWebView）+ `objc2-app-kit`：

```bash
# 需要 macOS 11+、Xcode Command Line Tools、Rust stable、Node.js 20+
cd editor && npm ci && npm run build
cd .. && bash rust/scripts/build-macos.sh          # 默认当前架构（Apple Silicon → arm64）
# 或指定 Intel：bash rust/scripts/build-macos.sh --arch x64
```

产物在 `rust/dist/macos/`：`Face's World.app` 与 `<version>-macos-<arch>.zip`。
脚本做 ad-hoc 签名（无 Developer ID 与公证），首次打开需右键「打开」或在
「系统设置 → 隐私与安全性」里放行。

也可以由 GitHub Actions 构建：`.github/workflows/build-macos.yml` 在 `macos-latest` 上
真实编译 arm64 与 x64 两个目标、跑单元测试与契约测试，并上传 zip artifact。

**预编译包**：GitHub Release [`v1.0.8-alpha`](https://github.com/A-weixiao/facesworld-pc/releases/tag/v1.0.8-alpha)
同时提供 Windows 与 macOS 的 Rust 预览版，共用同一版本号与同一源码提交：

| 平台 | 资产 |
|---|---|
| Windows x64 | `FacesWorld-1.0.8-alpha-windows-x64-rust.exe`（Inno Setup 安装包） |
| macOS Apple Silicon | `1.0.8-alpha-macos-arm64.zip` |
| macOS Intel | `1.0.8-alpha-macos-x64.zip` |

macOS 版的数据目录：

- 窗口状态：`~/Library/Application Support/FacesWorld/window.json`
- 资源包：`~/Library/Application Support/FacesWorld/resourcepacks/`
- 日志：`~/Library/Logs/FacesWorld/app.log`

与 Windows 版的首版差异：使用系统原生标题栏与菜单栏（不自绘标题栏、无标题栏头像）、
右键菜单为 WKWebView 默认菜单、日志时间为 UTC。快捷键为 `⌘E` 切换视图、`⌘R` 刷新、
`⌘Home` 回首页、`F11` 全屏、`⌘Q` 退出；资源包安装确认与未保存退出确认使用原生
`NSAlert`，默认按钮均为「取消」。完整说明见 [docs/rust-port.md](docs/rust-port.md)。
### 改站点地址

编辑 `src\Program.cs` 顶部：

```csharp
private const string HomeUrl = "https://facesworld.gn0.cc";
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

**必须装 .NET 8 运行时**（框架依赖发布，不打包运行时）。

要免掉这个依赖，把 csproj 改成：

```xml
<SelfContained>true</SelfContained>
```

体积会从约 9 MB 涨到约 90 MB。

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

资源包相关（需要先 `dotnet publish`，脚本会自己拉起应用）：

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
npm run test:host     # 15 项：C# 侧脚本区段与宿主契约
npm run test:editor   # 转发到 editor/ 的 npm test（编辑器全套）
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
- ⬜ 安装程序（Setup.exe / .dmg）—— Windows 目前是绿色版；macOS 为 ad-hoc 签名的 .app/.zip（未公证）
- ⬜ 自定义 URL 协议（`facesworld://edit?path=`）—— 需要安装程序写注册表
- ⬜ 资源包的签名与来源校验 —— 目前只能靠用户自己判断可信度
- ⬜ 托盘最小化 / 开机自启
- ⬜ 手机 APK（需要 Android SDK 或 Capacitor，是另一条路）
- ✅ macOS 版（Rust 外壳 / WKWebView）：arm64 与 x64 构建脚本、GitHub Actions 工作流；⚠️ 尚未在实机上人工验证界面交互

## Rust 外壳（`rust/`）：Windows + macOS

`rust/` 是用 Rust 实现的双平台桌面外壳，与 C# 版（`src/`，Windows 参考实现）并存：

- **Windows**：`src/win.rs` 直接调用 `windows` / `webview2-com` 实现 Win32 + WebView2 宿主；
  通过 `ICoreWebView2Controller::add_AcceleratorKeyPressed` 处理 Ctrl+E / Ctrl+R / Ctrl+Home / F11，
  **WebView2 聚焦时程序级快捷键同样生效**（补上了 C# 版「已知限制」里的那一条）。
- **macOS（11+）**：`src/mac.rs` 使用 `tao` + `wry`（WKWebView）+ `objc2-app-kit`，
  原生标题栏与菜单栏，快捷键为 ⌘E / ⌘R / ⌘Home / F11 / ⌘Q，详见下文「macOS 版」。
- 两个平台共用 `server.rs` / `packs.rs` / `bridge.rs` / `theme.rs` / `log.rs`，并内嵌同一份
  `editor/src/dist` 产物，站点与编辑器前端无需任何改动。

- 设计对照、功能清单、与 C# 版的差异、构建方式（MSVC / GNU 工具链、macOS）见 [docs/rust-port.md](docs/rust-port.md)
- Windows 快速开始：先 `cd editor && npm run build`，再 `cd rust && cargo build --release`，
  产物在 `rust/target/release/FacesWorld.exe`（GNU 目标下同目录还需 `WebView2Loader.dll`）
- macOS 快速开始：`bash rust/scripts/build-macos.sh`，产物在 `rust/dist/macos/`
- 单元测试：`cd rust && cargo test`；宿主契约：`npm run test:rust`（含 macOS 宿主契约）

---

## 已知限制

以下都在代码注释里标了原因，列在这里方便一眼看到：

- **骨架锁定只锁四类行**：`<!DOCTYPE>`、`<html>`/`</html>`、四个标记行。
  `<head>` 里改 title、改侧栏、改页脚**不会被拦**，保存时这些改动会被丢弃
  （只提交 `style`/`editable` 区段）。这是当前行为，不是 bug——但容易误解，
  所以明确写在这里。
- **程序级快捷键（F11 / Ctrl+E / Ctrl+Home）在 WebView2 聚焦时不生效**：
  WinForms 的 `KeyDown` 收不到子窗口的按键。编辑器内部的快捷键不受影响。
- **关于旧解压目录**：绿色版发布包解压后的目录没有 `.git`，不是开发仓库；开发仓库是 Git 管理的 `facesworld-pc`（GitHub: A-weixiao/facesworld-pc）。

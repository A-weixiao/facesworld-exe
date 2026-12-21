// Rust 外壳（rust/）的宿主契约检查
//
// 与 tests/host-contracts.mjs（针对 C# 源码）平行：这里断言 Rust 重写版保留了
// 编辑器前端依赖的那些宿主行为，防止在后续改动中被意外丢掉。
//
// 用法：node --test tests/rust-contracts.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RUST = path.join(ROOT, 'rust', 'src');

function read(name) {
  return fs.readFileSync(path.join(RUST, name), 'utf8');
}
// 入口按平台拆分：main.rs 只做分派，Windows 宿主在 win.rs，macOS 宿主在 mac.rs。
const main = read('main.rs');
const win = read('win.rs');
const mac = read('mac.rs');
const bridge = read('bridge.rs');
const server = read('server.rs');
const packs = read('packs.rs');
const host = read('host.rs');
const titlebar = read('titlebar.rs');
const all = [main, win, mac, bridge, server, packs, host, titlebar].join('\n');
// Windows 宿主（原来的 main.rs）保持原有契约；macOS 宿主（mac.rs）有自己的一套。
const winMain = win;

test('Rust 外壳存在且是可构建的 cargo 工程', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'rust', 'Cargo.toml')));
  assert.ok(fs.existsSync(path.join(ROOT, 'rust', 'build.rs')));
  const cargo = fs.readFileSync(path.join(ROOT, 'rust', 'Cargo.toml'), 'utf8');
  assert.match(cargo, /name = "FacesWorld"/);
  assert.match(cargo, /webview2-com/);
});

test('内嵌编辑器资源由 build.rs 生成（不落盘）', () => {
  const build = fs.readFileSync(path.join(ROOT, 'rust', 'build.rs'), 'utf8');
  assert.match(build, /include_bytes!/);
  assert.match(build, /editor.*src.*dist/);
  assert.match(build, /WebView2Loader\.dll/);
});

test('关窗前读取编辑器未保存改动：只认 __fwHostState，读不到有明确处理', () => {
  assert.match(bridge, /window\.__fwHostState/);
  assert.match(bridge, /DIRTY_COUNT_SCRIPT/);
  assert.match(bridge, /'unknown'/);
  assert.match(winMain, /DIRTY_COUNT_SCRIPT/);
  assert.match(winMain, /无法读取编辑器未保存状态/);
  // 默认按钮为「否」
  assert.match(winMain, /MB_YESNO \| MB_ICONWARNING \| MB_DEFBUTTON2/);
});

test('编辑器会话令牌走 sessionStorage 注入，不进 URL', () => {
  assert.match(bridge, /fw:editorToken/);
  assert.match(bridge, /fw:hostToken/);
  assert.match(bridge, /fw:hostPort/);
  assert.match(winMain, /AddScriptToExecuteOnDocumentCreated/);
  // 编辑器地址只拼端口，不带令牌
  assert.match(winMain, /http:\/\/127\.0\.0\.1:\{\}\/__editor\//);
});

test('本地服务只绑回环，随机端口，令牌固定时间比较', () => {
  assert.match(server, /TcpListener::bind\("127\.0\.0\.1:0"\)/);
  assert.match(server, /constant_time_eq/);
  assert.match(server, /缺少或无效的访问令牌/);
  assert.match(server, /X-FW-Token/);
  assert.match(server, /__fw_token/);
});

test('代理：不把本地令牌转发给上游，Origin 改写成站点源，Set-Cookie 去 Domain', () => {
  assert.match(server, /"x-fw-token"/);
  assert.match(server, /builder\.header\("Origin", self\.site_origin\.as_str\(\)\)/);
  assert.match(server, /fn strip_domain/);
  assert.match(server, /strip_domain\(c\)/);
});

test('会话 Cookie 同步：SetSessionCookies 先清空再写入，登出清空代理会话', () => {
  assert.match(server, /pub fn set_session_cookies/);
  assert.match(server, /jar\.clear\(\)/);
  assert.match(server, /pub fn clear_session_cookies/);
  assert.match(winMain, /fn site_logout[\s\S]{0,600}clear_session_cookies\(\)/);
  assert.match(winMain, /CookieManager/);
});

test('资源包：仅本站 + 用户确认（默认否）才落进 resourcepacks', () => {
  assert.match(winMain, /is_site_url\(&uri, &site_host\)/);
  assert.match(winMain, /confirm_install_pack/);
  assert.match(winMain, /MB_YESNO \| MB_ICONWARNING \| MB_DEFBUTTON2/);
  assert.match(winMain, /unique_pack_path/);
  assert.match(packs, /压缩包内含非法路径/);
});

test('主题/标题/账户同步脚本与 C# 版保持同一套契约', () => {
  assert.match(bridge, /THEME_PROBE_SCRIPT/);
  assert.match(bridge, /--bg-nav/);
  assert.match(bridge, /--text-primary/);
  assert.match(bridge, /THEME_WATCHER_SCRIPT/);
  assert.match(bridge, /fw:probe/);
  assert.match(bridge, /fw:account/);
  assert.match(bridge, /fw:site-auth-done/);
  assert.match(bridge, /fw:need-theme/);
  assert.match(bridge, /fw:open-site-auth/);
  assert.match(bridge, /fw:site-logout/);
  assert.match(winMain, /__fwApplyHostTheme/);
});

test('窗口：无边框、自绘标题栏、缩放热区、DWM 圆角、外部链接白名单', () => {
  assert.match(winMain, /WS_POPUP \| WS_THICKFRAME/);
  assert.match(host, /WM_NCLBUTTONDOWN/);
  assert.match(host, /HTCAPTION/);
  assert.match(host, /DWMWA_WINDOW_CORNER_PREFERENCE/);
  assert.match(host, /DWMWA_USE_IMMERSIVE_DARK_MODE/);
  assert.match(host, /starts_with\("http:\/\/"\) \|\| lower\.starts_with\("https:\/\/"\)/);
  assert.match(titlebar, /TITLEBAR_HEIGHT: i32 = 40/);
});

test('程序级快捷键：Ctrl+E / Ctrl+R / Ctrl+Home / F11', () => {
  assert.match(winMain, /fn handle_shortcut/);
  assert.match(winMain, /VK_F11/);
  assert.match(winMain, /VK_CONTROL/);
  assert.match(winMain, /VK_HOME/);
  assert.match(winMain, /VK_E/);
  assert.match(winMain, /add_AcceleratorKeyPressed/);
});

test('所有面向用户的诊断文案都在，日志路径与 C# 版一致', () => {
  const log = read('log.rs');
  assert.match(log, /"FacesWorld"\)\.join\("logs"\)/);
  assert.match(log, /"app\.log"/);
  assert.match(winMain, /标题栏账户同步/);
  assert.match(winMain, /已登记资源包/);
  assert.match(winMain, /推送主题到编辑器/);
  assert.match(all, /已同步 \{\} 个会话 Cookie 给编辑器代理/);
});

// ============================================================
// macOS 宿主契约（mac.rs + 共享模块的跨平台部分）
// ============================================================

test('macOS 宿主：两个 WKWebView、注入令牌、主题/会话同步、关窗确认、快捷键', () => {
  // 两个 webview：维基与编辑器都通过 build_as_child 挂在同一个窗口上
  assert.match(mac, /build_as_child/);
  assert.match(mac, /\/__editor\//);
  assert.match(mac, /editor_bootstrap_script/);
  assert.match(mac, /wiki_bootstrap_script/);
  // 注入 WebView2 兼容层，编辑器前端的 window.chrome.webview 不改也能用
  assert.match(bridge, /MAC_HOST_SHIM_SCRIPT/);
  assert.match(bridge, /window\.ipc\.postMessage/);
  assert.match(mac, /MAC_HOST_SHIM_SCRIPT/);
  // 主题探测与推送
  assert.match(mac, /THEME_PROBE_SCRIPT/);
  assert.match(mac, /__fwApplyHostTheme/);
  assert.match(mac, /THEME_WATCHER_SCRIPT/);
  assert.match(mac, /ACCOUNT_WATCHER_SCRIPT/);
  // 会话 Cookie 同步（wry cookies -> server.set_session_cookies）
  assert.match(mac, /\.cookies\(\)/);
  assert.match(mac, /set_session_cookies/);
  assert.match(mac, /clear_session_cookies/);
  // 关窗前读取 __fwHostState.dirtyCount，默认按钮为取消
  assert.match(mac, /DIRTY_COUNT_SCRIPT/);
  assert.match(mac, /__fwHostState/);
  assert.match(mac, /NSAlertSecondButtonReturn/);
  // 资源包下载：仅本站、用户确认后才写入 resourcepacks
  assert.match(mac, /with_download_started_handler/);
  assert.match(mac, /is_site_url\(&uri, &dl_site\)/);
  assert.match(mac, /confirm_install_pack/);
  assert.match(mac, /unique_pack_path/);
  assert.match(mac, /with_download_completed_handler/);
  assert.match(mac, /__fwReloadPacks/);
  // 快捷键：⌘E / ⌘R / ⌘Home / F11
  // ⌘R / ⌘E / ⌘Home / F11 通过菜单项的 key equivalents 分发到 on_menu_command，
  // 避免与 WKWebView 的键盘事件重复触发；F11 另在键盘事件里兜底。
  assert.match(mac, /super_key\(\)/);
  assert.match(mac, /Key::F11/);
  assert.match(mac, /fn on_menu_command/);
  assert.match(mac, /sel!\(fwMenuCommand:\)/);
  assert.match(mac, /"打开编辑器 \/ 回到维基", Some\(sel!\(fwMenuCommand:\)\), "e"/);
  assert.match(mac, /"刷新", Some\(sel!\(fwMenuCommand:\)\), "r"/);
  assert.match(mac, /\\u\{F729\}/);
  assert.match(mac, /\\u\{F70E\}/);
  // 外部链接白名单
  assert.match(mac, /starts_with\("http:\/\/"\) \|\| lower\.starts_with\("https:\/\/"\)/);
  // 窗口状态记忆
  assert.match(mac, /window\.json/);
  assert.match(mac, /SavedWindow/);
});

test('macOS 共享模块：日志/数据目录不依赖 Windows API', () => {
  // log.rs 不再无条件 import windows
  const log = read('log.rs');
  assert.match(log, /cfg\(windows\)/);
  assert.match(log, /Library/);
  assert.match(log, /Logs/);
  // packs.rs local_app_data 区分平台
  assert.match(packs, /Application Support/);
  assert.match(packs, /cfg\(target_os = "macos"\)/);
  // bridge.rs 时间戳跨平台
  assert.match(bridge, /#\[cfg\(windows\)\]\r?\nfn timestamp_compact/);
  assert.match(bridge, /fn timestamp_compact\(\) -> String/);
  // 依赖按平台拆分
  const cargo = fs.readFileSync(path.join(ROOT, 'rust', 'Cargo.toml'), 'utf8');
  assert.match(cargo, /target\.'cfg\(target_os = "macos"\)'\.dependencies/);
  assert.match(cargo, /wry = \{ version = "0\.58"/);
  assert.match(cargo, /tao = \{ version = "0\.38"/);
  assert.match(cargo, /target\.'cfg\(target_os = "windows"\)'\.dependencies/);
});
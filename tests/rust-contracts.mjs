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
const main = read('main.rs');
const bridge = read('bridge.rs');
const server = read('server.rs');
const packs = read('packs.rs');
const host = read('host.rs');
const titlebar = read('titlebar.rs');
const all = [main, bridge, server, packs, host, titlebar].join('\n');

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
  assert.match(main, /DIRTY_COUNT_SCRIPT/);
  assert.match(main, /无法读取编辑器未保存状态/);
  // 默认按钮为「否」
  assert.match(main, /MB_YESNO \| MB_ICONWARNING \| MB_DEFBUTTON2/);
});

test('编辑器会话令牌走 sessionStorage 注入，不进 URL', () => {
  assert.match(bridge, /fw:editorToken/);
  assert.match(bridge, /fw:hostToken/);
  assert.match(bridge, /fw:hostPort/);
  assert.match(main, /AddScriptToExecuteOnDocumentCreated/);
  // 编辑器地址只拼端口，不带令牌
  assert.match(main, /http:\/\/127\.0\.0\.1:\{\}\/__editor\//);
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
  assert.match(main, /fn site_logout[\s\S]{0,600}clear_session_cookies\(\)/);
  assert.match(main, /CookieManager/);
});

test('资源包：仅本站 + 用户确认（默认否）才落进 resourcepacks', () => {
  assert.match(main, /is_site_url\(&uri, &site_host\)/);
  assert.match(main, /confirm_install_pack/);
  assert.match(main, /MB_YESNO \| MB_ICONWARNING \| MB_DEFBUTTON2/);
  assert.match(main, /unique_pack_path/);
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
  assert.match(main, /__fwApplyHostTheme/);
});

test('窗口：无边框、自绘标题栏、缩放热区、DWM 圆角、外部链接白名单', () => {
  assert.match(main, /WS_POPUP \| WS_THICKFRAME/);
  assert.match(host, /WM_NCLBUTTONDOWN/);
  assert.match(host, /HTCAPTION/);
  assert.match(host, /DWMWA_WINDOW_CORNER_PREFERENCE/);
  assert.match(host, /DWMWA_USE_IMMERSIVE_DARK_MODE/);
  assert.match(host, /starts_with\("http:\/\/"\) \|\| lower\.starts_with\("https:\/\/"\)/);
  assert.match(titlebar, /TITLEBAR_HEIGHT: i32 = 40/);
});

test('程序级快捷键：Ctrl+E / Ctrl+R / Ctrl+Home / F11', () => {
  assert.match(main, /fn handle_shortcut/);
  assert.match(main, /VK_F11/);
  assert.match(main, /VK_CONTROL/);
  assert.match(main, /VK_HOME/);
  assert.match(main, /VK_E/);
  assert.match(main, /add_AcceleratorKeyPressed/);
});

test('所有面向用户的诊断文案都在，日志路径与 C# 版一致', () => {
  const log = read('log.rs');
  assert.match(log, /"FacesWorld"\)\.join\("logs"\)/);
  assert.match(log, /"app\.log"/);
  assert.match(main, /标题栏账户同步/);
  assert.match(main, /已登记资源包/);
  assert.match(main, /推送主题到编辑器/);
  assert.match(all, /已同步 \{\} 个会话 Cookie 给编辑器代理/);
});

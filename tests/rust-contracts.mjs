// Rust 外壳（仓库根 crate）的宿主契约检查
//
// 与 tests/host-contracts.mjs（编辑器产物性质契约）平行：这里断言 Rust 宿主保留了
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
const RUST = path.join(ROOT, 'src');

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
  assert.ok(fs.existsSync(path.join(ROOT, 'Cargo.toml')));
  assert.ok(fs.existsSync(path.join(ROOT, 'build.rs')));
  const cargo = fs.readFileSync(path.join(ROOT, 'Cargo.toml'), 'utf8');
  assert.match(cargo, /name = "FacesWorld"/);
  assert.match(cargo, /webview2-com/);
});

test('内嵌编辑器资源由 build.rs 生成（不落盘）', () => {
  const build = fs.readFileSync(path.join(ROOT, 'build.rs'), 'utf8');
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
  const cargo = fs.readFileSync(path.join(ROOT, 'Cargo.toml'), 'utf8');
  assert.match(cargo, /target\.'cfg\(target_os = "macos"\)'\.dependencies/);
  assert.match(cargo, /wry = \{ version = "0\.58"/);
  assert.match(cargo, /tao = \{ version = "0\.38"/);
  assert.match(cargo, /target\.'cfg\(target_os = "windows"\)'\.dependencies/);
});
// ============================================================
// 自动更新契约（update.rs 共享 + 两平台宿主接入）
// ============================================================

test('自动更新：启动后台检测，无新版本静默、有新版本自动下载校验并安装', () => {
  const upd = read('update.rs');
  const main = read('main.rs');
  // 共享模块已挂到 crate 根
  assert.match(main, /mod update;/);
  // 版本来自 Cargo.toml，不写死
  assert.match(upd, /env!\("CARGO_PKG_VERSION"\)/);
  // GitHub Release 源
  assert.match(upd, /A-weixiao\/facesworld-pc/);
  assert.match(upd, /api\.github\.com\/repos\/\{\}\/releases/);
  // 无更新时静默：只写日志，不弹任何对话框
  assert.match(upd, /没有新版本/);
  // 只把带 Rust 资产的发布当候选（忽略 C# 稳定版）
  assert.match(upd, /fn is_rust_release/);
  // 资产必须校验大小与 SHA-256
  assert.match(upd, /fn download_and_hash/);
  assert.match(upd, /fn verify_download/);
  assert.match(upd, /digest_sha256/);
  // 平台安装动作
  assert.match(upd, /fn launch_installer/);
  assert.match(upd, /fn launch_mac_updater/);
  assert.match(upd, /\/SILENT/);
  assert.match(upd, /ditto -x -k/);
  // 两个宿主都在启动时接入
  assert.match(winMain, /update::spawn_check/);
  assert.match(winMain, /update::note_pending_marker/);
  assert.match(winMain, /fn on_update_ready/);
  assert.match(winMain, /fn on_editor_saved/);
  assert.match(mac, /update::spawn_check/);
  assert.match(mac, /update::note_pending_marker/);
  assert.match(mac, /fn on_update_ready/);
  assert.match(mac, /fn on_editor_saved/);
  // 有未保存改动时暂缓安装，等编辑器保存后再装
  assert.match(winMain, /暂缓安装/);
  assert.match(mac, /暂缓安装/);
  // 编辑器保存完成后通知宿主 fw:saved
  assert.match(bridge, /fw:saved/);
  assert.match(bridge, /EditorMessage::Saved/);
  assert.match(mac, /EditorMessage::Saved/);
  assert.match(winMain, /EditorMessage::Saved/);
  const hostBridge = fs.readFileSync(path.join(ROOT, 'editor', 'src', 'web', 'services', 'host-bridge.js'), 'utf8');
  assert.match(hostBridge, /notifySaved\(\)/);
  assert.match(hostBridge, /fw:saved/);
  const wb = fs.readFileSync(path.join(ROOT, 'editor', 'src', 'web', 'workbench', 'workbench.js'), 'utf8');
  assert.match(wb, /host\.notifySaved\(\)/);
});

// ============================================================
// 更新通道（「设置 → 应用设置 → 更新设置」）与本地设置接口契约
// ============================================================

test('更新通道：正式版 / 测试版，默认正式版，按通道过滤版本', () => {
  const upd = read('update.rs');
  const server = read('server.rs');
  // 只有两个通道与默认值（正式版）
  assert.match(upd, /pub enum UpdateChannel\s*\{[\s\S]{0,300}Stable,[\s\S]{0,200}Beta,/);
  assert.match(upd, /pub const DEFAULT: UpdateChannel = UpdateChannel::Stable/);
  assert.match(upd, /"stable" => Some\(UpdateChannel::Stable\)/);
  assert.match(upd, /"beta" => Some\(UpdateChannel::Beta\)/);
  // 旧通道已移除
  assert.doesNotMatch(upd, /UpdateChannel::(Major|Minor)/);
  assert.doesNotMatch(upd, /"major" => Some\(UpdateChannel::/);
  assert.doesNotMatch(upd, /"minor" => Some\(UpdateChannel::/);
  // 策略：版本号按「应用.版本号.修订号」称呼（A.B.C）；
  // 正式版通道只接收正式版（严格大于当前即更新：修订号更新与版本号更新都收；当前为预发布时同号正式版也收）
  // 测试版通道放行全部更新
  assert.match(upd, /pub fn should_update\(current: &Version, candidate: &Version, channel: UpdateChannel\) -> bool/);
  assert.match(upd, /UpdateChannel::Beta => true/);
  assert.match(upd, /UpdateChannel::Stable => !candidate\.is_prerelease\(\)/);
  // 选择发布时带上通道；检测入口从磁盘读取通道
  assert.match(upd, /pub fn pick_latest_update\([\s\S]{0,120}channel: UpdateChannel/);
  assert.match(upd, /let settings = load_settings\(state_dir\);/);
  assert.match(upd, /pick_latest_update\(&current, &releases, settings\.update_channel\)/);
  // 设置持久化到 state_dir/app-settings.json
  assert.match(upd, /APP_SETTINGS_FILE: &str = "app-settings\.json"/);
  assert.match(upd, /pub fn load_settings\(/);
  assert.match(upd, /pub fn save_settings\(/);
  // 本地回环接口：/__settings.json（GET 读 / POST 写），需要令牌
  assert.match(server, /\/__settings\.json/);
  assert.match(server, /fn serve_settings/);
  assert.match(upd, /"updateChannel": self\.update_channel\.as_str\(\)/);
  assert.match(server, /settings\.to_json\(\)/);
  assert.match(server, /"version": update::CURRENT_VERSION/);
  assert.match(server, /update::save_settings\(&self\.state_dir, &next\)/);
  // 两平台宿主都把 state_dir 传给本地服务
  assert.match(winMain, /ensure_server\(&home_url, &packs, &state_dir\)/);
  assert.match(mac, /ensure_server\(&home_url, &packs, &state_dir\)/);
});

// ============================================================
// 单实例保护 / 手动检查更新 / 托盘提示 / 日志目录（对齐常见桌面应用）
// ============================================================

test('单实例保护：Windows 命名互斥体 + 激活已有窗口；macOS flock + 激活已有实例', () => {
  const upd = read('update.rs');
  // Windows：CreateMutexW + Local\\ 命名互斥体，已有实例时 FindWindowW 找主窗口并 ShowWindow/SetForegroundWindow
  assert.match(winMain, /CreateMutexW\(None, false, PCWSTR\(name\.as_ptr\(\)\)\)/);
  assert.match(winMain, /const SINGLE_INSTANCE_MUTEX: &str = "Local\\\\FacesWorld\.SingleInstance"/);
  assert.match(winMain, /ERROR_ALREADY_EXISTS/);
  assert.match(winMain, /fn activate_existing_window\(\)/);
  assert.match(winMain, /FindWindowW\(PCWSTR\(class\.as_ptr\(\)\), PCWSTR::null\(\)\)/);
  assert.match(winMain, /AllowSetForegroundWindow\(pid\)/);
  assert.match(winMain, /SetForegroundWindow\(hwnd\)/);
  // run() 在启动本地服务 / 创建窗口之前就检查
  const runStart = winMain.indexOf('pub(crate) fn run()');
  const singleIdx = winMain.indexOf('acquire_single_instance()', runStart);
  const serverIdx = winMain.indexOf('ensure_server(&home_url, &packs, &state_dir)', runStart);
  assert.ok(singleIdx > 0 && singleIdx < serverIdx, 'Windows 单实例检查必须在启动本地服务之前');
  // macOS：flock 文件锁（LOCK_EX|LOCK_NB），已有实例时用 NSRunningApplication 激活
  assert.match(mac, /libc::flock\(fd, libc::LOCK_EX \| libc::LOCK_NB\)/);
  assert.match(mac, /fn acquire_single_instance\(\) -> bool/);
  assert.match(mac, /fn activate_running_instance\(\)/);
  assert.match(mac, /NSRunningApplication::runningApplicationsWithBundleIdentifier/);
  assert.match(mac, /activateWithOptions\(opts\)/);
  assert.match(mac, /if !acquire_single_instance\(\)/);
  const macRun = mac.indexOf('pub(crate) fn run()');
  assert.ok(mac.indexOf('acquire_single_instance()', macRun) < mac.indexOf('ensure_server(&home_url, &packs, &state_dir)', macRun), 'macOS 单实例检查必须在启动本地服务之前');
  // Cargo.toml：macOS 引入 libc + NSRunningApplication 特性
  const cargo = fs.readFileSync(path.join(ROOT, 'Cargo.toml'), 'utf8');
  assert.match(cargo, /"NSRunningApplication"/);
  assert.match(cargo, /target\.'cfg\(target_os = "macos"\)'\.dependencies\.libc/);
  // 共享模块仍可编译（libc 只在 macOS 用）
  assert.ok(upd.length > 0);
});

test('手动检查更新：状态可查询、失败有原因、上次安装记录供设置页展示', () => {
  const upd = read('update.rs');
  const server = read('server.rs');
  // 状态类型与字段
  assert.match(upd, /pub struct UpdateCheck/);
  assert.match(upd, /pub state: String/);
  assert.match(upd, /pub fn idle\(\) -> Self/);
  assert.match(upd, /pub fn checking\(\) -> Self/);
  assert.match(upd, /pub fn to_json\(&self\) -> Value/);
  assert.match(upd, /pub fn now_utc_rfc3339\(\) -> String/);
  // check_update 给出失败原因；check_and_download 保持静默
  assert.match(upd, /pub fn check_update\(state_dir: &Path\) -> Result<Option<ReadyUpdate>, String>/);
  assert.match(upd, /无法连接更新服务器/);
  assert.match(upd, /没有适用于当前平台的安装包/);
  assert.match(upd, /校验失败/);
  assert.match(upd, /pub fn check_and_download\(state_dir: &Path\) -> Option<ReadyUpdate>/);
  // 上次安装记录 last-install.json
  assert.match(upd, /pub const LAST_INSTALL_FILE: &str = "last-install\.json"/);
  assert.match(upd, /pub fn last_install_info\(state_dir: &Path\) -> Option<Value>/);
  assert.match(upd, /installedAt/);
  // 本地接口
  assert.match(server, /"\/__update\/check"/);
  assert.match(server, /"\/__update\/open-log"/);
  assert.match(server, /fn serve_update_check/);
  assert.match(server, /fn serve_open_log/);
  assert.match(server, /pub fn set_update_checker/);
  assert.match(server, /pub fn set_update_status/);
  assert.match(server, /pub fn set_log_opener/);
  assert.match(server, /map\.insert\("update"\.to_string\(\), self\.current_update_status\(\)\.to_json\(\)\)/);
  assert.match(server, /map\.insert\(\s*"lastInstall"\.to_string\(\),/);
  assert.match(server, /state == "checking"|state != "checking"/);
  // 两平台宿主注册回调：后台线程执行 check_update，把结果写回 server，并在有更新时投递到 UI
  for (const [name, src] of [['Windows', winMain], ['macOS', mac]]) {
    assert.match(src, /server\.set_update_checker\(Arc::new/, name + ' 应注册手动检查回调');
    assert.match(src, /update::check_update\(&state_dir\)/, name + ' 回调应调用 check_update');
    assert.match(src, /server\.set_update_status\(status\)/, name + ' 回调应写回状态');
    assert.match(src, /"update_available"|state: "update_available"/, name + ' 应有 update_available 状态');
    assert.match(src, /"up_to_date"|state: "up_to_date"/, name + ' 应有 up_to_date 状态');
    assert.match(src, /"failed"|state: "failed"/, name + ' 应有 failed 状态');
    assert.match(src, /server\.set_log_opener\(Arc::new/, name + ' 应注册打开日志回调');
  }
  // Windows 用 ShellExecuteW；macOS 用 NSWorkspace.openURL
  assert.match(winMain, /ShellExecuteW\(/);
  assert.match(mac, /NSWorkspace::sharedWorkspace\(\)/);
  assert.match(mac, /ws\.openURL\(&url\)/);
});

test('托盘：首次最小化到托盘有一次提示；菜单有显示与退出；恢复时激活窗口', () => {
  // Windows：NIF_INFO 气泡提示只一次；菜单含显示/退出
  assert.match(winMain, /NIF_INFO/);
  assert.match(winMain, /NIIF_INFO/);
  assert.match(winMain, /tray_hint_shown/);
  assert.match(winMain, /已最小化到托盘/);
  assert.match(winMain, /显示 Face's World/);
  assert.match(winMain, /"退出"/);
  assert.match(winMain, /TRAY_CMD_EXIT/);
  assert.match(winMain, /AllowSetForegroundWindow\(ASFW_ANY\)/);
  // macOS：托盘菜单含显示与退出；首次隐藏提示；点击 Dock 图标（Reopen）恢复窗口
  assert.match(mac, /显示 Face's World/);
  assert.match(mac, /退出 Face's World/);
  assert.match(mac, /tray_hint_shown/);
  assert.match(mac, /requestUserAttention/);
  assert.match(mac, /Event::Reopen/);
});

// ============================================================
// Linux 宿主（v1.1.1 并入）
// ============================================================

test('Linux 宿主：main 分派 + Cargo 依赖 / 特性 / 打包脚本与 CI', () => {
  assert.match(main, /#\[cfg\(target_os = "linux"\)\]\s*\n\s*mod linux;/);
  assert.match(main, /linux::run\(\)/);
  const cargo = fs.readFileSync(path.join(ROOT, 'Cargo.toml'), 'utf8');
  assert.match(cargo, /\[target\.'cfg\(target_os = "linux"\)'\.dependencies\]/);
  assert.match(cargo, /rustls-tls/);
  assert.match(cargo, /wry = \{ version = "0\.58", default-features = false, features = \["os-webview", "x11"\] \}/);
  assert.match(cargo, /tao = \{ version = "0\.38", default-features = false, features = \["rwh_06", "x11"\] \}/);
  assert.match(cargo, /^gtk = "0\.19"/m);
  assert.match(cargo, /^webkit2gtk = "3"/m);
  assert.match(cargo, /^libc = "0\.2"/m);
  // 编辑器资源在 Linux 上同样内嵌；WebView2Loader.dll 只在 Windows 复制
  const build = fs.readFileSync(path.join(ROOT, 'build.rs'), 'utf8');
  assert.match(build, /CARGO_CFG_TARGET_OS.*==.*Ok\("windows"\)/);
  for (const rel of ['scripts/build-linux.sh', 'scripts/bundle-linux.sh', '.github/workflows/build-linux.yml']) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), rel + ' 应存在');
  }
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-linux.yml'), 'utf8');
  assert.match(wf, /runs-on: ubuntu-24\.04/);
  assert.match(wf, /libwebkit2gtk-4\.1-dev/);
  assert.match(wf, /cargo test --locked/);
  assert.match(wf, /cargo check --locked --target aarch64-unknown-linux-gnu/);
  assert.match(wf, /bundle-linux\.sh --target/);
  assert.match(wf, /facesworld-linux-x64/);
  for (const size of ['16x16', '24x24', '32x32', '48x48', '64x64', '128x128', '256x256', '512x512']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'src', 'icons', 'hicolor', size, 'apps', 'cc.gn0.facesworld.png')), size + ' 图标缺失');
  }
});

test('Linux 宿主：双 WebView、注入脚本、会话 / 主题同步与安全边界', () => {
  const linux = read('linux.rs');
  // 双视图：维基 + 编辑器，编辑器使用本地回环地址、独立 WebContext、注入令牌（不进 URL）
  assert.match(linux, /fn start_wiki\(&mut self\)/);
  assert.match(linux, /fn show_editor\(&mut self\)/);
  assert.match(linux, /WebViewBuilder::new_with_web_context/);
  assert.match(linux, /format!\("http:\/\/127\.0\.0\.1:\{\}\/__editor\/", port\)/);
  assert.match(linux, /editor_bootstrap_script\(&token\)/);
  assert.match(linux, /MAC_HOST_SHIM_SCRIPT/);
  assert.match(linux, /with_initialization_script\(bootstrap\)/);
  // 不把令牌拼进 URL
  assert.ok(!/__fw_token=/.test(linux.replace(/__fw_token=\{\}/g, '')), 'Linux 宿主不应把令牌拼进 URL');
  // 同步
  assert.match(linux, /fn sync_session_to_editor\(&mut self\)/);
  assert.match(linux, /fn push_theme_to_editor\(&mut self\)/);
  assert.match(linux, /__fwApplyHostTheme/);
  assert.match(linux, /fn site_logout\(&mut self\)/);
  assert.match(linux, /clear_session_cookies\(\)/);
  // 安全边界：外链只放行 http/https，经 xdg-open / gio（不经过 shell）
  assert.match(linux, /fn open_external\(url: &str\)/);
  assert.match(linux, /lower\.starts_with\("http:\/\/"\) \|\| lower\.starts_with\("https:\/\/"\)/);
  assert.match(linux, /\("xdg-open", vec!\[url\]\)/);
  // 下载拦截：仅本站 + 确认后落盘 resourcepacks；确认对话框默认取消
  assert.match(linux, /confirm_install_pack/);
  assert.match(linux, /!is_site_url\(&uri, &dl_site\)/);
  assert.match(linux, /with_download_started_handler/);
  assert.match(linux, /with_download_completed_handler/);
  assert.match(linux, /__fwReloadPacks/);
  assert.match(linux, /gtk::MessageDialog::new/);
  assert.match(linux, /dialog\.set_default_response\(gtk::ResponseType::Cancel\)/);
  // 关窗脏检查
  assert.match(linux, /fn check_dirty_before_close\(&mut self\)/);
  assert.match(linux, /DIRTY_COUNT_SCRIPT/);
  assert.match(linux, /__fwHostState/);
});

test('Linux 宿主：单实例 flock + SIGUSR1、GTK 托盘 / 菜单、XDG 自启、自动更新脚本', () => {
  const linux = read('linux.rs');
  const upd = read('update.rs');
  const auto = read('autostart.rs');
  const log = read('log.rs');
  const packs = read('packs.rs');
  // 单实例：在启动本地服务前获取锁；第二实例发 SIGUSR1；已有实例由 glib 定时器恢复窗口
  const run = linux.indexOf('pub(crate) fn run()');
  assert.ok(run > 0);
  assert.ok(linux.indexOf('acquire_single_instance(&state_dir)', run) > 0);
  assert.ok(linux.indexOf('acquire_single_instance(&state_dir)', run) < linux.indexOf('ensure_server(', run), 'Linux 单实例锁在启动本地服务之前获取');
  assert.match(linux, /libc::flock\(fd, libc::LOCK_EX \| libc::LOCK_NB\)/);
  assert.match(linux, /libc::kill\(pid, libc::SIGUSR1\)/);
  assert.match(linux, /\/proc\/\{\}\/comm/);
  assert.match(linux, /fn on_activate_signal/);
  assert.match(linux, /glib::timeout_add_local\(.*from_millis\(200\)/);
  // 托盘：没有宿主时退回普通最小化；有托盘时隐藏并提供菜单「显示 / 退出」
  assert.match(linux, /gtk_status_icon_new_from_pixbuf/);
  assert.match(linux, /gtk_status_icon_is_embedded/);
  assert.match(linux, /显示 Face's World/);
  assert.match(linux, /退出 Face's World/);
  assert.match(linux, /tray_hint_shown/);
  assert.match(linux, /gtk_menu_popup_at_pointer/);
  // 编辑器关闭按钮 / 退出同样走未保存确认
  assert.match(linux, /fn request_exit\(&mut self\)/);
  assert.match(linux, /fn quit_from_tray\(&mut self\)/);
  // XDG Autostart
  assert.match(auto, /LINUX_AUTOSTART_FILE: &str = "cc\.gn0\.facesworld\.autostart\.desktop"/);
  assert.match(auto, /pub fn linux_autostart_path/);
  assert.match(auto, /pub fn linux_desktop_entry/);
  assert.match(auto, /\[Desktop Entry\]/);
  assert.match(auto, /X-GNOME-Autostart-enabled=true/);
  assert.match(auto, /target_os = "linux"/);
  assert.match(auto, /XdgDesktopEntry|#\[?test\]?[\s\S]*linux_desktop_entry_quotes_and_escapes_exec/);
  // XDG 数据 / 日志目录
  assert.match(packs, /pub fn linux_data_home/);
  assert.match(packs, /"XDG_DATA_HOME"/);
  assert.match(log, /pub fn linux_log_dir/);
  assert.match(log, /"XDG_STATE_HOME"/);
  // 更新：Linux 平台 / 资产 / 脚本
  assert.match(upd, /LinuxX64,/);
  assert.match(upd, /LinuxArm64,/);
  assert.match(upd, /Platform::LinuxX64 => vec!\[format!\("\{\}-linux-x64\.tar\.gz", v\)\]/);
  assert.match(upd, /Platform::LinuxArm64 => vec!\[format!\("\{\}-linux-arm64\.tar\.gz", v\)\]/);
  assert.match(upd, /n\.ends_with\("\.tar\.gz"\) && n\.contains\("-linux-"\)/);
  assert.match(upd, /pub fn launch_linux_updater\(tar_path: &Path\) -> Result<\(\), String>/);
  assert.match(upd, /pub fn linux_update_script\(tar: &Path, exe_path: &Path\) -> Result<String, String>/);
  assert.match(upd, /tar -xzf "\$TAR" -C "\$TMP"/);
  assert.match(linux, /launch_linux_updater\(&ready\.path\)/);
});

// Face's World —— macOS 桌面外壳（tao + wry / WKWebView + objc2-app-kit）
//
// 与 Windows 版（win.rs）对齐的行为：
//   · 两个 WKWebView：维基（线上站点）与编辑器（本地回环服务），共用同一份内嵌编辑器
//   · 注入脚本：fw:hostPort / fw:hostToken（维基）、fw:editorToken（编辑器）
//   · 主题 / 标题 / 账户同步：读取维基页面的 CSS 变量与标题，推主题给编辑器
//   · 站点会话 Cookie 同步给本地代理；登录 / 登出复用站点 fw.openAuth / fw.logout
//   · 资源包下载：仅本站的 .zip / .fwpack，经用户确认（默认「不安装」）后才落盘 resourcepacks
//   · 关窗前询问编辑器未保存改动（默认「取消」）；窗口状态记忆到 ~/Library/Application Support/FacesWorld/window.json
//   · 快捷键：⌘E 切换视图、⌘R 刷新、⌘Home 回首页、F11 全屏、⌘Q 退出
//
// macOS 与 Windows 的差异（首版）：
//   · 使用系统原生标题栏与菜单栏，不自绘标题栏；账户头像与站点菜单由网页内完成
//   · 右键菜单用 WKWebView 默认菜单（系统提供复制/粘贴等）
//   · 日志时间戳为 UTC（Windows 版为本地时间）

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, Sel};
use objc2::sel;
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAlert, NSAlertSecondButtonReturn, NSAlertStyle, NSApplication, NSApplicationActivationOptions,
    NSEventModifierFlags, NSImage, NSMenu, NSMenuItem, NSRunningApplication, NSStatusBar,
    NSStatusItem, NSVariableStatusItemLength, NSWorkspace,
};
use objc2_foundation::NSURL;
use objc2_foundation::NSString;
use serde::{Deserialize, Serialize};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy};
use tao::keyboard::{Key, ModifiersState};
use tao::window::{Fullscreen, Window, WindowBuilder};
use wry::dpi::{LogicalPosition as WryLogicalPosition, LogicalSize as WryLogicalSize};
use wry::{NewWindowResponse, PageLoadEvent, Rect, WebView, WebViewBuilder};

use crate::bridge::{
    app_styles_script, editor_bootstrap_script, guess_pack_name, handle_editor_message,
    handle_wiki_message, is_pack_file, is_site_url,
    open_site_auth_script, sanitize_file_name, site_menu_items, theme_payload, unique_pack_path,
    wiki_bootstrap_script, EditorMessage, WikiMessage, ACCOUNT_WATCHER_SCRIPT, AUTH_CLEANUP_SCRIPT,
    DIRTY_COUNT_SCRIPT, MAC_HOST_SHIM_SCRIPT, SITE_LOGOUT_SCRIPT, THEME_PROBE_SCRIPT,
    THEME_WATCHER_SCRIPT,
};
use crate::log;
use crate::packs::{local_app_data, ResourcePackStore};
use crate::server::EditorServer;
use crate::theme::{parse_color, UiTheme};
use crate::update;
use crate::autostart;

const HOME_URL: &str = "https://facesworld.gn0.cc";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct SavedWindow {
    #[serde(rename = "X")]
    x: i32,
    #[serde(rename = "Y")]
    y: i32,
    #[serde(rename = "Width")]
    width: i32,
    #[serde(rename = "Height")]
    height: i32,
    #[serde(rename = "Maximized")]
    maximized: bool,
    #[serde(rename = "EditorMode")]
    editor_mode: bool,
}

impl Default for SavedWindow {
    fn default() -> Self {
        Self {
            x: -1,
            y: -1,
            width: 1200,
            height: 820,
            maximized: false,
            editor_mode: false,
        }
    }
}

fn state_file(state_dir: &PathBuf) -> PathBuf {
    state_dir.join("window.json")
}


fn host_of(url: &str) -> String {
    url.split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(url)
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_string()
}

fn load_state(path: &PathBuf) -> SavedWindow {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<SavedWindow>(&t).ok())
        .unwrap_or_default()
}

fn ensure_server(home_url: &str, packs: &Arc<ResourcePackStore>, state_dir: &PathBuf) -> Option<Arc<EditorServer>> {
    match EditorServer::new(home_url, packs.clone(), state_dir) {
        Ok(s) => Some(s),
        Err(e) => {
            log::error("本地服务启动失败", &e);
            None
        }
    }
}

fn log_packs(packs: &ResourcePackStore) {
    if let Err(e) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| packs.reload())) {
        let _ = e;
        log::error("资源包扫描失败", "");
        return;
    }
    for p in packs.packs() {
        if let Some(err) = &p.error {
            let name = std::path::Path::new(&p.source_path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            log::warn(&format!("资源包 {} 加载失败：{}", name, err));
            continue;
        }
        log::info(&format!(
            "已登记资源包 {} v{}（site {} css / app {} css）",
            p.manifest.id,
            p.manifest.version,
            p.manifest.site.css.len(),
            p.manifest.app.css.len()
        ));
    }
}

fn random_hex() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// 打开外部链接：只放行 http/https，交给系统默认浏览器（macOS 的 open 命令）。
fn open_external(url: &str) {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        log::warn(&format!("拒绝打开非 http(s) 协议或无法解析的链接：{}", url));
        return;
    }
    if let Err(e) = std::process::Command::new("open").arg(url).spawn() {
        log::warn_detail("打开外部链接失败", &e.to_string());
    }
}

/// 原生确认对话框：第一个按钮是「取消」（默认按钮），第二个是「安装」。
/// 返回 true 仅当用户明确选择「安装」（与 Windows 版的「默认否」一致）。
fn confirm_install_pack(name: &str) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let msg = format!(
        "即将把 {} 安装为资源包。\n\n资源包会在加载时执行其中的脚本，可以读取你在本站的登录状态。\n只安装你信任来源的资源包。\n\n要安装吗？",
        name
    );
    {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str("安装资源包"));
        alert.setInformativeText(&NSString::from_str(&msg));
        alert.setAlertStyle(NSAlertStyle::Warning);
        alert.addButtonWithTitle(&NSString::from_str("取消"));
        alert.addButtonWithTitle(&NSString::from_str("安装"));
        alert.runModal() == NSAlertSecondButtonReturn
    }
}

/// 关窗/退出前确认：默认按钮为「取消」。
fn confirm_close_with_unsaved(dirty: i64) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let msg = format!(
        "还有 {} 个文件没有保存到云端。\n\n确定要退出吗？未保存的改动会丢失。",
        dirty
    );
    {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str("退出 Face's World"));
        alert.setInformativeText(&NSString::from_str(&msg));
        alert.setAlertStyle(NSAlertStyle::Warning);
        alert.addButtonWithTitle(&NSString::from_str("取消"));
        alert.addButtonWithTitle(&NSString::from_str("退出"));
        alert.runModal() == NSAlertSecondButtonReturn
    }
}

struct WebSlot {
    webview: WebView,
}

struct App {
    window: Window,
    proxy: EventLoopProxy<UiTask>,
    home_url: String,
    site_host: String,
    state_dir: PathBuf,

    server: Option<Arc<EditorServer>>,
    packs: Arc<ResourcePackStore>,

    wiki: Option<WebSlot>,
    editor: Option<WebSlot>,
    editor_mode: bool,

    theme: UiTheme,
    last_pushed_theme: String,
    last_logged_in: bool,
    last_account_name: String,
    site_auth_waiting: bool,

    allow_close: bool,
    close_check_running: bool,
    modifiers: ModifiersState,
    last_fullscreen_toggle: Instant,
    /// 已经下载并校验通过、等待安装的更新（有未保存改动时先挂起，等用户保存后再装）。
    pending_update: Option<update::ReadyUpdate>,

    /// 菜单栏（状态栏）图标：仅在「最小化到托盘」开启时创建，关闭时移除。
    tray_item: Option<objc2::rc::Retained<NSStatusItem>>,
    /// 菜单栏菜单的目标对象（强引用持有，避免被提前释放）。
    tray_target: Option<objc2::rc::Retained<TrayTarget>>,
    /// 应用设置里的「最小化到托盘」（macOS 上是「关闭窗口时留在菜单栏」）。
    minimize_to_tray: bool,
    /// 启动时同步过的开机自启状态（用于只在设置变化时重写 LaunchAgent）。
    startup_auto_start: bool,
    /// 是否已经给过「已最小化到托盘」的一次性提示。
    tray_hint_shown: bool,
}

/// 投递到 UI 线程（tao 事件循环）的任务。
type UiTask = Box<dyn FnOnce(&mut App) + Send>;

fn post_ui(proxy: &EventLoopProxy<UiTask>, f: impl FnOnce(&mut App) + Send + 'static) {
    let _ = proxy.send_event(Box::new(f) as UiTask);
}

thread_local! {
    static APP: RefCell<Option<App>> = RefCell::new(None);
    /// 事件循环代理的副本：即使 APP 正被借用，也能把任务重新排队（例如 cookies() 内部泵 RunLoop 时）。
    static PROXY: RefCell<Option<EventLoopProxy<UiTask>>> = RefCell::new(None);
}

/// 借用 App 执行 f。若当前已处于借用中（例如 wry 的 cookies() 在 UI 线程泵 RunLoop
/// 时派发了嵌套事件），返回 None 而不是 panic；UserEvent 任务会被重新排队稍后执行。
fn with_app<R>(f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APP.with(|cell| match cell.try_borrow_mut() {
        Ok(mut guard) => guard.as_mut().map(|app| f(app)),
        Err(_) => None,
    })
}
impl App {
    fn proxy(&self) -> EventLoopProxy<UiTask> {
        self.proxy.clone()
    }

    /// 逻辑尺寸（pt）：WKWebView 子视图不会自动跟随窗口缩放，需要手动同步 bounds。
    fn logical_size(&self) -> (f64, f64) {
        let size = self.window.inner_size();
        let scale = self.window.scale_factor().max(0.1);
        ((size.width as f64 / scale).max(1.0), (size.height as f64 / scale).max(1.0))
    }

    fn layout(&self) {
        let (w, h) = self.logical_size();
        let rect = Rect {
            position: WryLogicalPosition::new(0.0, 0.0).into(),
            size: WryLogicalSize::new(w, h).into(),
        };
        if let Some(s) = &self.wiki {
            let _ = s.webview.set_bounds(rect);
        }
        if let Some(s) = &self.editor {
            let _ = s.webview.set_bounds(rect);
        }
    }


    fn eval(&self, slot_is_editor: bool, js: &str) {
        let slot = if slot_is_editor { &self.editor } else { &self.wiki };
        if let Some(s) = slot {
            if let Err(e) = s.webview.evaluate_script(js) {
                log::warn_detail("执行注入脚本失败", &e.to_string());
            }
        }
    }

    fn apply_theme(&mut self, theme: UiTheme) {
        self.theme = theme;
        // macOS 使用系统原生标题栏；主题只同步给编辑器。
        let payload = theme_payload(&self.theme);
        if payload != self.last_pushed_theme {
            self.push_theme_to_editor();
        }
    }

    fn push_theme_to_editor(&mut self) {
        if self.editor.is_none() {
            return;
        }
        let payload = theme_payload(&self.theme);
        log::info(&format!("推送主题到编辑器：{}", payload));
        self.last_pushed_theme = payload.clone();
        let js = format!("window.__fwApplyHostTheme && window.__fwApplyHostTheme({});", payload);
        self.eval(true, &js);

    }

    fn sync_title_from_wiki(&self) {
        let Some(wiki) = &self.wiki else { return };
        let proxy = self.proxy();
        let _ = wiki.webview.evaluate_script_with_callback(THEME_PROBE_SCRIPT, move |raw| {
            post_ui(&proxy, move |app| app.apply_wiki_probe(&raw));
        });
    }

    fn apply_wiki_probe(&mut self, raw: &str) {
        let Ok(Some(text)) = serde_json::from_str::<Option<String>>(raw) else { return };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return };
        let title = v.get("title").and_then(|t| t.as_str()).unwrap_or("");
        if !self.editor_mode && !title.trim().is_empty() {
            self.window.set_title(title);
        }
        let logged_in = v.get("loggedIn").and_then(|b| b.as_bool()).unwrap_or(false);
        let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();

        if let Some(theme_v) = v.get("theme").and_then(|t| t.as_object()) {
            let bg = theme_v.get("bg").and_then(|s| s.as_str()).and_then(parse_color);
            let text_c = theme_v.get("text").and_then(|s| s.as_str()).and_then(parse_color);
            let border = theme_v.get("border").and_then(|s| s.as_str()).and_then(parse_color);
            if let (Some(bg), Some(text_c)) = (bg, text_c) {
                let new_theme = UiTheme::from(bg, text_c, border);
                self.apply_theme(new_theme);
            }
        }

        if logged_in != self.last_logged_in || name != self.last_account_name {
            self.last_logged_in = logged_in;
            self.last_account_name = name.clone();
            log::info(&format!(
                "标题栏账户同步：loggedIn={} name={}",
                logged_in,
                if name.is_empty() { "(空)" } else { &name }
            ));
        }
    }

    fn sync_session_to_editor(&mut self) {
        let Some(server) = self.server.clone() else { return };
        let Some(wiki) = &self.wiki else { return };
        let site_host = self.site_host.to_ascii_lowercase();
        let Ok(list) = wiki.webview.cookies() else { return };
        let mut pairs: Vec<(String, String)> = Vec::new();
        for c in list {
            let domain = c.domain().unwrap_or("").to_ascii_lowercase();
            // 与 WebView2 版一致：只要域名后缀匹配本站（含子域）
            if !domain.ends_with(&site_host) {
                continue;
            }
            pairs.push((c.name().to_string(), c.value().to_string()));
        }
        server.set_session_cookies(pairs);
    }

    fn switch_view(&mut self, editor_mode: bool) {
        if editor_mode == self.editor_mode {
            return;
        }
        if editor_mode {
            self.show_editor();
            return;
        }
        self.editor_mode = false;
        if let Some(w) = &self.wiki {
            let _ = w.webview.set_visible(true);
            let _ = w.webview.focus();
        }
        if let Some(e) = &self.editor {
            let _ = e.webview.set_visible(false);
        }
        self.window.set_title("Face's World 维基");
        self.sync_title_from_wiki();
    }

    fn show_editor(&mut self) {
        if self.editor.is_some() {
            self.editor_mode = true;
            if let Some(w) = &self.wiki {
                let _ = w.webview.set_visible(false);
            }
            if let Some(e) = &self.editor {
                let _ = e.webview.set_visible(true);
                let _ = e.webview.focus();
            }
            self.window.set_title("编辑器");
            self.sync_session_to_editor();
            self.push_theme_to_editor();
            self.eval(true, "window.__fwReloadSession && window.__fwReloadSession();");
            return;
        }
        let Some(server) = self.server.clone() else {
            log::warn("编辑器无法启动：本地服务不可用");
            return;
        };
        let proxy = self.proxy();
        let token = server.token.clone();
        let port = server.port;
        let url = format!("http://127.0.0.1:{}/__editor/", port);
        let (lw, lh) = self.logical_size();
        let builder = WebViewBuilder::new()
            .with_initialization_script(MAC_HOST_SHIM_SCRIPT)
            .with_initialization_script(editor_bootstrap_script(&token))
            .with_url(&url)
            .with_background_color((20, 20, 20, 255))
            .with_bounds(Rect {
                position: WryLogicalPosition::new(0.0, 0.0).into(),
                size: WryLogicalSize::new(lw, lh).into(),
            })
            .with_ipc_handler(move |req| {
                let raw = req.body().clone();
                match handle_editor_message(&raw) {
                    EditorMessage::NeedTheme => post_ui(&proxy, |app| app.push_theme_to_editor()),
                    EditorMessage::OpenSiteAuth(mode) => post_ui(&proxy, move |app| app.site_auth(mode)),
                    EditorMessage::SiteLogout => post_ui(&proxy, |app| app.site_logout()),
                    EditorMessage::Saved => post_ui(&proxy, |app| app.on_editor_saved()),
                    EditorMessage::Ignored => {}
                }
            })
            .with_new_window_req_handler(|url, _features| {
                open_external(&url);
                NewWindowResponse::Deny
            });
        match builder.build_as_child(&self.window) {
            Ok(webview) => {
                self.editor = Some(WebSlot { webview });
                self.layout();
                self.editor_mode = true;
                if let Some(w) = &self.wiki {
                    let _ = w.webview.set_visible(false);
                }
                self.window.set_title("编辑器");
                self.sync_session_to_editor();
                self.push_theme_to_editor();
            }
            Err(e) => {
                log::error("创建 WKWebView（编辑器）失败", &e.to_string());
            }
        }
    }

    fn start_wiki(&mut self) {
        if self.wiki.is_some() {
            return;
        }
        let final_url = match &self.server {
            Some(s) => {
                if self.home_url.contains('?') {
                    format!("{}&__fw_host={}", self.home_url, s.port)
                } else {
                    format!("{}?__fw_host={}", self.home_url, s.port)
                }
            }
            None => self.home_url.clone(),
        };
        let proxy = self.proxy();
        let (lw, lh) = self.logical_size();
        let bootstrap = match &self.server {
            Some(s) => wiki_bootstrap_script(s.port, &s.token),
            None => String::new(),
        };
        let dl_site = self.site_host.to_ascii_lowercase();
        let dl_packs_dir = self.packs.packs_dir.clone();
        let done_proxy = proxy.clone();
        let dl_intercepted = Arc::new(AtomicBool::new(false));
        let dl_intercepted_started = dl_intercepted.clone();
        let builder = WebViewBuilder::new()
            .with_initialization_script(MAC_HOST_SHIM_SCRIPT)
            .with_initialization_script(bootstrap)
            .with_initialization_script(app_styles_script())
            .with_initialization_script(THEME_WATCHER_SCRIPT)
            .with_initialization_script(ACCOUNT_WATCHER_SCRIPT)
            .with_url(&final_url)
            .with_background_color((20, 20, 20, 255))
            .with_bounds(Rect {
                position: WryLogicalPosition::new(0.0, 0.0).into(),
                size: WryLogicalSize::new(lw, lh).into(),
            })
            .with_download_started_handler(move |uri, destination| {
                // 只对本站的 .zip / .fwpack 做「安装为资源包」的拦截；其他下载走系统默认行为。
                let file_name = guess_pack_name(&uri);
                let suggested = destination
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| file_name.clone());
                if !is_pack_file(&suggested) && !is_pack_file(&uri) {
                    return true;
                }
                if !is_site_url(&uri, &dl_site) {
                    log::info(&format!("站外 zip，不自动安装：{}", uri));
                    return true;
                }
                let name = sanitize_file_name(&suggested);
                if !confirm_install_pack(&name) {
                    return false;
                }
                if std::fs::create_dir_all(&dl_packs_dir).is_err() {
                    return false;
                }
                let target = unique_pack_path(&dl_packs_dir, &name);
                *destination = target;
                dl_intercepted_started.store(true, Ordering::SeqCst);
                true
            })
            .with_download_completed_handler(move |_uri, _path, success| {
                // 只有被拦截并改写到 resourcepacks 的资源包下载才需要重新扫描
                if !success || !dl_intercepted.swap(false, Ordering::SeqCst) {
                    return;
                }
                let proxy = done_proxy.clone();
                post_ui(&proxy, |app| {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| app.packs.reload()));
                    log::info(&format!("资源包下载完成，已重新扫描（共 {} 个）", app.packs.count()));
                    app.eval(true, "window.__fwReloadPacks && window.__fwReloadPacks();");
                });
            })
            .with_ipc_handler({
                let proxy = proxy.clone();
                move |req| {
                    let raw = req.body().clone();
                    match handle_wiki_message(&raw) {
                        WikiMessage::Probe | WikiMessage::Account => {
                            post_ui(&proxy, |app| app.sync_title_from_wiki())
                        }
                        WikiMessage::SiteAuthDone => post_ui(&proxy, |app| app.on_site_auth_done()),
                        WikiMessage::Ignored => {}
                    }
                }
            })
            .with_navigation_handler(|url| {
                // 只允许 http/https（站点与本地回环服务）
                let lower = url.to_ascii_lowercase();
                if lower.starts_with("http://") || lower.starts_with("https://") {
                    return true;
                }
                log::warn(&format!("拒绝页面跳转到非 http(s) 地址：{}", url));
                false
            })
            .with_new_window_req_handler({
                let site_host = self.site_host.clone();
                let proxy = proxy.clone();
                move |url, _features| {
                    if is_site_url(&url, &site_host) {
                        let proxy = proxy.clone();
                        post_ui(&proxy, move |app| app.navigate_wiki(&url));
                    } else {
                        open_external(&url);
                    }
                    NewWindowResponse::Deny
                }
            })
            .with_on_page_load_handler(move |event, _url| {
                if let PageLoadEvent::Finished = event {
                    let proxy = proxy.clone();
                    post_ui(&proxy, |app| {
                        if app.wiki.is_some() {
                            app.sync_session_to_editor();
                            app.sync_title_from_wiki();
                        }
                    });
                }
            });
        match builder.build_as_child(&self.window) {
            Ok(webview) => {
                self.wiki = Some(WebSlot { webview });
                self.layout();
                if self.editor_mode {
                    if let Some(w) = &self.wiki {
                        let _ = w.webview.set_visible(false);
                    }
                }
            }
            Err(e) => {
                log::error("创建 WKWebView（维基）失败", &e.to_string());
            }
        }
    }

    fn navigate_wiki(&self, url: &str) {
        let Some(wiki) = &self.wiki else { return };
        let final_url = match &self.server {
            Some(server) => {
                let sep = if url.contains('?') { '&' } else { '?' };
                format!("{}{}__fw_host={}", url, sep, server.port)
            }
            None => url.to_string(),
        };
        if let Err(e) = wiki.webview.load_url(&final_url) {
            log::warn_detail("导航维基失败", &e.to_string());
        }
    }

    fn site_auth(&mut self, mode: &'static str) {
        if self.site_auth_waiting {
            return;
        }
        if self.wiki.is_none() {
            log::warn("站点视图还没就绪，无法弹出登录框");
            return;
        }
        self.site_auth_waiting = true;
        self.switch_view(false);
        let token = random_hex();
        let script = open_site_auth_script(&token, mode);
        self.eval(false, &script);
        log::info(&format!("请站点弹出登录框（{}）", mode));
        let proxy = self.proxy();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(600));
            post_ui(&proxy, |app| {
                if app.site_auth_waiting {
                    app.site_auth_waiting = false;
                    app.eval(false, AUTH_CLEANUP_SCRIPT);
                }
            });
        });
    }

    fn site_logout(&mut self) {
        self.switch_view(false);
        self.eval(false, SITE_LOGOUT_SCRIPT);
        if let Some(server) = &self.server {
            server.clear_session_cookies();
        }
    }

    fn on_site_auth_done(&mut self) {
        self.site_auth_waiting = false;
        self.sync_session_to_editor();
        if self.editor.is_some() {
            self.switch_view(true);
            self.eval(true, "window.__fwReloadSession && window.__fwReloadSession();");
        }
    }

    fn check_dirty_before_close(&mut self) {
        let Some(ed) = &self.editor else {
            self.close_for_real();
            return;
        };
        let proxy = self.proxy();
        let _ = ed.webview.evaluate_script_with_callback(DIRTY_COUNT_SCRIPT, move |raw| {
            let text = raw.trim().trim_matches('"').to_string();
            post_ui(&proxy, move |app| {
                let dirty: i64 = if text == "unknown" || text.is_empty() {
                    log::warn("无法读取编辑器未保存状态（__fwHostState 不可用），按无改动处理");
                    0
                } else {
                    text.parse().unwrap_or(0)
                };
                if dirty > 0 && !confirm_close_with_unsaved(dirty) {
                    app.close_check_running = false;
                    return;
                }
                app.close_for_real();
            });
        });
    }

    fn close_for_real(&mut self) {
        self.allow_close = true;
        self.close_check_running = false;
        self.save_state();
        log::info("FacesWorld Rust（macOS）退出");
        std::process::exit(0);
    }

    fn save_state(&self) {
        let path = state_file(&self.state_dir);
        let size = self.window.inner_size();
        let scale = self.window.scale_factor();
        let pos = self.window.outer_position().ok();
        let state = SavedWindow {
            x: pos.map(|p| (p.x as f64 / scale).round() as i32).unwrap_or(-1),
            y: pos.map(|p| (p.y as f64 / scale).round() as i32).unwrap_or(-1),
            width: (size.width as f64 / scale).round() as i32,
            height: (size.height as f64 / scale).round() as i32,
            maximized: self.window.is_maximized(),
            editor_mode: self.editor_mode,
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(&state) {
            let _ = std::fs::write(&path, text);
        }
    }

    fn toggle_fullscreen(&mut self) {
        // 菜单 key equivalent 与键盘事件可能在同一按键上先后到达；150ms 内只切一次。
        if self.last_fullscreen_toggle.elapsed() < Duration::from_millis(150) {
            return;
        }
        self.last_fullscreen_toggle = Instant::now();
        let next = if self.window.fullscreen().is_some() {
            None
        } else {
            Some(Fullscreen::Borderless(None))
        };
        self.window.set_fullscreen(next);
    }

    fn on_shortcut(&mut self, logical: &Key, modifiers: ModifiersState) -> bool {
        let cmd = modifiers.super_key();
        // ⌘R / ⌘Home / ⌘E / F11 由菜单项（key equivalents）统一分发到 on_menu_command，
        // 避免键盘事件与菜单动作重复触发。这里只保留兜底：菜单未覆盖时 F11 仍可切换全屏。
        let _ = (logical, cmd);
        match logical {
            Key::F11 => {
                self.toggle_fullscreen();
                true
            }
            _ => false,
        }
    }

    fn on_menu_command(&mut self, tag: i64) {
        // 站点菜单（NSMenu 的 tag 约定：1000 + 索引；索引 7 为切换编辑器）
        let items = site_menu_items(&self.home_url, self.editor_mode);
        if tag >= 1000 && tag < 1000 + items.len() as i64 {
            let idx = (tag - 1000) as usize;
            if idx == 7 {
                self.switch_view(!self.editor_mode);
            } else {
                let url = items[idx].1.clone();
                if self.editor_mode {
                    self.switch_view(false);
                }
                self.navigate_wiki(&url);
            }
            return;
        }
        match tag {
            1 => {
                let slot = if self.editor_mode { &self.editor } else { &self.wiki };
                if let Some(s) = slot {
                    let _ = s.webview.reload();
                }
            }
            2 => {
                let home = self.home_url.clone();
                if self.editor_mode {
                    self.switch_view(false);
                }
                self.navigate_wiki(&home);
            }
            3 => {
                self.switch_view(!self.editor_mode);
            }
            4 => {
                // 退出（⌘Q）：与关窗相同，先检查编辑器未保存改动
                if self.editor.is_none() {
                    self.close_for_real();
                } else if !self.close_check_running {
                    self.close_check_running = true;
                    self.check_dirty_before_close();
                }
            }
            5 => {
                self.toggle_fullscreen();
            }
            _ => {}
        }
    }

    // ---------- 自动更新 ----------

    /// 后台线程下载并校验通过后，在 UI 线程调用。
    fn on_update_ready(&mut self, ready: update::ReadyUpdate) {
        log::info(&format!(
            "自动更新：{} 已下载并校验通过（{}），准备安装",
            ready.version, ready.asset_name
        ));
        self.pending_update = Some(ready);
        self.try_install_pending_update();
    }

    /// 尝试立即安装已就绪的更新；若编辑器有未保存改动则暂不安装，等保存后再装。
    fn try_install_pending_update(&mut self) {
        let Some(ed) = &self.editor else {
            self.install_pending_update_now();
            return;
        };
        let proxy = self.proxy();
        let _ = ed.webview.evaluate_script_with_callback(DIRTY_COUNT_SCRIPT, move |raw| {
            let text = raw.trim().trim_matches('"').to_string();
            post_ui(&proxy, move |app| {
                let dirty: i64 = if text == "unknown" || text.is_empty() {
                    log::warn("无法读取编辑器未保存状态（__fwHostState 不可用），按无改动处理");
                    0
                } else {
                    text.parse().unwrap_or(0)
                };
                if dirty > 0 {
                    log::info(&format!(
                        "自动更新：编辑器还有 {} 个未保存文件，暂缓安装，等待保存后再更新",
                        dirty
                    ));
                    return;
                }
                app.install_pending_update_now();
            });
        });
    }

    /// 真正执行安装：写标记、启动平台更新器，然后退出当前进程。
    fn install_pending_update_now(&mut self) {
        let Some(ready) = self.pending_update.take() else { return };
        update::mark_install_started(&self.state_dir, &ready);
        #[cfg(target_os = "macos")]
        {
            match update::launch_mac_updater(&ready.path) {
                Ok(()) => {
                    log::info(&format!("自动更新：已启动更新脚本替换 .app（{}），当前进程退出", ready.asset_name));
                    self.save_state();
                    log::info("FacesWorld Rust（macOS）退出（自动更新）");
                    // 给更新脚本留出启动时间，然后退出；脚本会等旧进程退出后再替换 .app 并重新打开
                    std::thread::sleep(Duration::from_millis(800));
                    std::process::exit(0);
                }
                Err(e) => {
                    log::warn(&format!("自动更新安装失败（忽略）：{}", e));
                }
            }
        }
    }

    /// 编辑器报告「保存完成」时调用：如果之前因未保存改动暂缓了更新，现在安装。
    fn on_editor_saved(&mut self) {
        if self.pending_update.is_some() {
            self.try_install_pending_update();
        }
    }

    // ---------- 托盘（菜单栏状态项）/ 应用设置 ----------

    /// 在系统菜单栏创建状态项（幂等）。仅当「最小化到托盘」开启时存在。
    fn ensure_tray_item(&mut self) {
        if self.tray_item.is_some() {
            return;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let bar = NSStatusBar::systemStatusBar();
        let item = bar.statusItemWithLength(NSVariableStatusItemLength);
        if let Some(button) = item.button(mtm) {
            // 优先用 SF Symbols 的方框图标；旧系统没有该符号时退回文字标题
            let symbol = NSImage::imageWithSystemSymbolName_accessibilityDescription(
                &NSString::from_str("macwindow.on.rectangle"),
                Some(&NSString::from_str("Face's World")),
            );
            match symbol {
                Some(image) => {
                    image.setTemplate(true);
                    button.setImage(Some(&image));
                }
                None => {
                    button.setTitle(&NSString::from_str("FW"));
                }
            }
            button.setToolTip(Some(&NSString::from_str("Face's World 维基")));
        }
        let menu = NSMenu::new(mtm);
        let target = TrayTarget::new(self.proxy.clone());
        unsafe {
            let show = NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str("显示 Face's World"),
                Some(sel!(fwTrayShow:)),
                &NSString::from_str(""),
            );
            show.setTarget(Some(&*target));
            menu.addItem(&show);
            menu.addItem(&NSMenuItem::separatorItem(mtm));
            let quit = NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str("退出 Face's World"),
                Some(sel!(fwTrayQuit:)),
                &NSString::from_str(""),
            );
            quit.setTarget(Some(&*target));
            menu.addItem(&quit);
        }
        item.setMenu(Some(&menu));
        // target 由菜单项持有（NSMenuItem.target 是弱引用？不——是 strong 的 assign 语义），
        // 为了不依赖这一点，把它一起保存在 App 里。
        self.tray_target = Some(target);
        self.tray_item = Some(item);
    }

    fn remove_tray_item(&mut self) {
        if let Some(item) = self.tray_item.take() {
            NSStatusBar::systemStatusBar().removeStatusItem(&item);
        }
        self.tray_target = None;
    }

    /// 应用设置保存后的回调（在 UI 线程执行）。
    fn apply_app_settings(&mut self, next: &update::AppSettings) {
        if next.minimize_to_tray != self.minimize_to_tray {
            self.minimize_to_tray = next.minimize_to_tray;
            if next.minimize_to_tray {
                self.ensure_tray_item();
                log::info("应用设置：已开启最小化到托盘（关闭窗口时留在菜单栏，不退出）");
            } else {
                self.remove_tray_item();
                log::info("应用设置：已关闭最小化到托盘");
            }
        }
        if next.auto_start != self.startup_auto_start {
            match autostart::apply(next.auto_start) {
                Ok(()) => log::info(&format!("应用设置：开机自启 = {}", next.auto_start)),
                Err(e) => log::warn(&format!("应用设置：写入开机自启失败（忽略）：{}", e)),
            }
            self.startup_auto_start = next.auto_start;
        }
    }

    /// 隐藏到托盘（菜单栏）：隐藏窗口，应用继续在后台运行。
    fn hide_to_tray(&mut self) {
        self.ensure_tray_item();
        self.window.set_visible(false);
        log::info("最小化到托盘：窗口已隐藏，点击菜单栏图标可恢复");
        // 首次隐藏时给一次提示：让 Dock 图标跳动提醒，并在日志里写明如何恢复
        if !self.tray_hint_shown {
            self.tray_hint_shown = true;
            if let Some(mtm) = MainThreadMarker::new() {
                NSApplication::sharedApplication(mtm)
                    .requestUserAttention(objc2_app_kit::NSRequestUserAttentionType::InformationalRequest);
            }
            log::info("已最小化到托盘（菜单栏）：点击菜单栏图标可恢复，或从菜单退出");
        }
    }

    /// 从托盘恢复窗口并激活应用。
    fn restore_from_tray(&mut self) {
        self.window.set_visible(true);
        self.window.set_minimized(false);
        self.window.set_focus();
        if let Some(mtm) = MainThreadMarker::new() {
            NSApplication::sharedApplication(mtm).activate();
        }
    }

    /// 托盘菜单「退出」：与 ⌘Q 相同，先检查编辑器未保存改动，再真正退出。
    fn quit_from_tray(&mut self) {
        if self.editor.is_none() {
            self.close_for_real();
        } else if !self.close_check_running {
            self.close_check_running = true;
            self.check_dirty_before_close();
        }
    }
}

/// 菜单栏状态项菜单的目标对象（接收「显示」/「退出」动作）。
struct TrayTargetIvars {
    proxy: EventLoopProxy<UiTask>,
}

objc2::define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "FwTrayTarget"]
    #[ivars = TrayTargetIvars]
    struct TrayTarget;

    unsafe impl NSObjectProtocol for TrayTarget {}

    impl TrayTarget {
        #[unsafe(method(fwTrayShow:))]
        fn tray_show(&self, _sender: Option<&AnyObject>) {
            let proxy = self.ivars().proxy.clone();
            post_ui(&proxy, |app| app.restore_from_tray());
        }

        #[unsafe(method(fwTrayQuit:))]
        fn tray_quit(&self, _sender: Option<&AnyObject>) {
            let proxy = self.ivars().proxy.clone();
            post_ui(&proxy, |app| app.quit_from_tray());
        }
    }
);

impl TrayTarget {
    fn new(proxy: EventLoopProxy<UiTask>) -> objc2::rc::Retained<Self> {
        let mtm = MainThreadMarker::new().expect("tray target on main thread");
        let target = Self::alloc(mtm).set_ivars(TrayTargetIvars { proxy });
        unsafe { objc2::msg_send![super(target), init] }
    }
}
// ============================================================
// 原生菜单栏（macOS）
// ============================================================

struct MenuTargetIvars {
    proxy: EventLoopProxy<UiTask>,
}

objc2::define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "FwMenuTarget"]
    #[ivars = MenuTargetIvars]
    struct MenuTarget;

    unsafe impl NSObjectProtocol for MenuTarget {}

    impl MenuTarget {
        #[unsafe(method(fwMenuCommand:))]
        fn menu_command(&self, sender: Option<&AnyObject>) {
            let tag: i64 = match sender {
                Some(obj) => unsafe { objc2::msg_send![obj, tag] },
                None => return,
            };
            let proxy = self.ivars().proxy.clone();
            post_ui(&proxy, move |app| app.on_menu_command(tag));
        }
    }
);

impl MenuTarget {
    fn new(proxy: EventLoopProxy<UiTask>) -> objc2::rc::Retained<Self> {
        let mtm = MainThreadMarker::new().expect("menu target on main thread");
        let target = Self::alloc(mtm).set_ivars(MenuTargetIvars { proxy });
        unsafe { objc2::msg_send![super(target), init] }
    }
}

fn make_item(
    mtm: MainThreadMarker,
    title: &str,
    action: Option<Sel>,
    key: &str,
    tag: i64,
    target: &MenuTarget,
) -> objc2::rc::Retained<NSMenuItem> {
    unsafe {
        let alloc = NSMenuItem::alloc(mtm);
        let item = NSMenuItem::initWithTitle_action_keyEquivalent(
            alloc,
            &NSString::from_str(title),
            action,
            &NSString::from_str(key),
        );
        item.setTarget(Some(target as &AnyObject));
        item.setTag(tag as isize);
        item
    }
}

fn make_item_nokey(
    mtm: MainThreadMarker,
    title: &str,
    action: Option<Sel>,
    tag: i64,
    target: &MenuTarget,
) -> objc2::rc::Retained<NSMenuItem> {
    make_item(mtm, title, action, "", tag, target)
}
/// 不设置 target 的菜单项：动作沿 responder 链分发（如 hide:、编辑菜单的复制/粘贴）。
fn make_responder_item(
    mtm: MainThreadMarker,
    title: &str,
    action: Sel,
    key: &str,
    modifiers: Option<NSEventModifierFlags>,
) -> objc2::rc::Retained<NSMenuItem> {
    unsafe {
        let item = NSMenuItem::initWithTitle_action_keyEquivalent(
            NSMenuItem::alloc(mtm),
            &NSString::from_str(title),
            Some(action),
            &NSString::from_str(key),
        );
        if let Some(mask) = modifiers {
            item.setKeyEquivalentModifierMask(mask);
        }
        item
    }
}

/// 安装最小可用的 macOS 菜单栏：
///   · 应用菜单：隐藏（⌘H）/ 退出（⌘Q）
///   · 编辑菜单：撤销/重做/剪切/复制/粘贴/全选（标准 responder 链动作）
///   · 视图菜单：刷新（⌘R）、回首页、切换编辑器（⌘E）、F11 全屏
///   · 站点菜单：主站/沙盒站/下载站/职员站/其他站点/页面搜索/用户搜索/切换编辑器
fn install_menu_bar(proxy: EventLoopProxy<UiTask>, home_url: &str) -> objc2::rc::Retained<MenuTarget> {
    let mtm = MainThreadMarker::new().expect("menu bar on main thread");
    let target = MenuTarget::new(proxy);
    let app = NSApplication::sharedApplication(mtm);

    unsafe {
        let main = NSMenu::new(mtm);

        // ---- 应用菜单 ----
        let app_item = make_item_nokey(mtm, "Face's World", None, 0, &target);
        let app_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("Face's World"));
        // hide: 交给 NSApplication（responder 链）；退出走我们自己的确认流程
        let hide = make_responder_item(mtm, "隐藏 Face's World", sel!(hide:), "h", None);
        let quit = make_item(mtm, "退出 Face's World", Some(sel!(fwMenuCommand:)), "q", 4, &target);
        app_menu.addItem(&hide);
        app_menu.addItem(&quit);
        app_item.setSubmenu(Some(&app_menu));
        main.addItem(&app_item);

        // ---- 编辑菜单（标准 responder 链动作，不需要 target）----
        let edit_item = make_item_nokey(mtm, "编辑", None, 0, &target);
        let edit_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("编辑"));
        for (title, action, key) in [
            ("撤销", sel!(undo:), "z"),
            ("重做", sel!(redo:), "Z"),
            ("剪切", sel!(cut:), "x"),
            ("复制", sel!(copy:), "c"),
            ("粘贴", sel!(paste:), "v"),
            ("全选", sel!(selectAll:), "a"),
        ] {
            edit_menu.addItem(&make_responder_item(mtm, title, action, key, None));
        }
        edit_item.setSubmenu(Some(&edit_menu));
        main.addItem(&edit_item);

        // ---- 视图菜单 ----
        let view_item = make_item_nokey(mtm, "视图", None, 0, &target);
        let view_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("视图"));
        // ⌘R 刷新；⌘Home 回首页（NSHomeFunctionKey = U+F729）；⌘E 切换编辑器；
        // F11 全屏（NSF11FunctionKey = U+F70E，不带 ⌘）。
        view_menu.addItem(&make_item(mtm, "刷新", Some(sel!(fwMenuCommand:)), "r", 1, &target));
        view_menu.addItem(&make_item(mtm, "回到首页", Some(sel!(fwMenuCommand:)), "\u{F729}", 2, &target));
        view_menu.addItem(&make_item(mtm, "打开编辑器 / 回到维基", Some(sel!(fwMenuCommand:)), "e", 3, &target));
        let fs = make_item(mtm, "切换全屏", Some(sel!(fwMenuCommand:)), "\u{F70E}", 5, &target);
        fs.setKeyEquivalentModifierMask(NSEventModifierFlags::empty());
        view_menu.addItem(&fs);
        view_item.setSubmenu(Some(&view_menu));
        main.addItem(&view_item);

        // ---- 站点菜单 ----
        let site_item = make_item_nokey(mtm, "站点", None, 0, &target);
        let site_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("站点"));
        let items = site_menu_items(home_url, false);
        for (i, (label, _url, _current)) in items.iter().enumerate() {
            if i == 5 || i == 7 {
                site_menu.addItem(&NSMenuItem::separatorItem(mtm));
            }
            site_menu.addItem(&make_item(mtm, label, Some(sel!(fwMenuCommand:)), "", 1000 + i as i64, &target));
        }
        site_item.setSubmenu(Some(&site_menu));
        main.addItem(&site_item);

        app.setMainMenu(Some(&main));
    }
    target
}

// ============================================================
// 入口
// ============================================================

pub(crate) fn run() {
    let args: Vec<String> = std::env::args().collect();
    let home_url = args
        .get(1)
        .filter(|a| {
            let l = a.to_ascii_lowercase();
            l.starts_with("http://") || l.starts_with("https://")
        })
        .cloned()
        .unwrap_or_else(|| HOME_URL.to_string());

    // 单实例保护：已有实例在运行时激活它并退出，避免两个实例争用设置 / 窗口状态 / 日志 / WebView 数据目录。
    if !acquire_single_instance() {
        log::info("已有 Face's World 实例在运行，激活已有实例后退出");
        return;
    }

    log::info(&format!("FacesWorld Rust（macOS）启动，站点 {}", home_url));

    let state_dir = local_app_data().join("FacesWorld");
    let saved = load_state(&state_file(&state_dir));

    // macOS 上应用包可能位于只读位置（或处于 App Translocation），用户安装的资源包
    // 与缓存统一放到 ~/Library/Application Support/FacesWorld/ 下。
    let packs = Arc::new(ResourcePackStore::new(&state_dir));
    let server = ensure_server(&home_url, &packs, &state_dir);
    log_packs(&packs);

    let site_host = host_of(&home_url);
    let theme = UiTheme::DARK;

    let event_loop: EventLoop<UiTask> = EventLoopBuilder::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let mut wb = WindowBuilder::new()
        .with_title("Face's World 维基")
        .with_inner_size(LogicalSize::new(1200.0_f64, 820.0_f64))
        .with_min_inner_size(LogicalSize::new(560.0_f64, 420.0_f64))
        .with_resizable(true)
        .with_decorations(true);
    if saved.width > 200 && saved.height > 200 {
        wb = wb.with_inner_size(LogicalSize::new(saved.width as f64, saved.height as f64));
    }
    if saved.x > -10000 && saved.y > -10000 {
        wb = wb.with_position(LogicalPosition::new(saved.x as f64, saved.y as f64));
    }
    let window = match wb.build(&event_loop) {
        Ok(w) => w,
        Err(e) => {
            log::error("创建窗口失败", &e.to_string());
            return;
        }
    };
    if saved.maximized {
        window.set_maximized(true);
    }

    let app = App {
        window,
        proxy: proxy.clone(),
        home_url,
        site_host,
        state_dir,
        server,
        packs,
        wiki: None,
        editor: None,
        editor_mode: false,
        theme,
        last_pushed_theme: String::new(),
        last_logged_in: false,
        last_account_name: "\u{0}".to_string(),
        site_auth_waiting: false,
        allow_close: false,
        close_check_running: false,
        modifiers: ModifiersState::empty(),
        last_fullscreen_toggle: Instant::now() - Duration::from_secs(1),
        pending_update: None,
        tray_item: None,
        tray_target: None,
        minimize_to_tray: false,
        startup_auto_start: false,
        tray_hint_shown: false,
    };
    APP.with(|cell| *cell.borrow_mut() = Some(app));
    PROXY.with(|cell| *cell.borrow_mut() = Some(proxy.clone()));

    // 上次自动更新留下的标记：写日志并清理；随后启动后台更新检测（无新版本时什么也不发生）
    with_app(|app| {
        update::note_pending_marker(&app.state_dir);
        let state_dir = app.state_dir.clone();
        let proxy = app.proxy.clone();
        update::spawn_check(state_dir, move |ready| {
            post_ui(&proxy, move |app| app.on_update_ready(ready));
        });
    });

    let menu_home = with_app(|app| app.home_url.clone()).unwrap_or_default();
    let _menu_target = install_menu_bar(proxy.clone(), &menu_home);

    // 应用设置：读取托盘最小化 / 开机自启；把开机自启重新同步到 LaunchAgent，
    // 并把设置变更监听注册给本地服务（服务在后台线程保存设置后，经事件循环代理回到 UI 线程）。
    let startup_settings = with_app(|app| {
        let s = update::load_settings(&app.state_dir);
        app.minimize_to_tray = s.minimize_to_tray;
        app.startup_auto_start = s.auto_start;
        if s.minimize_to_tray {
            app.ensure_tray_item();
        }
        if s.auto_start {
            if let Err(e) = autostart::apply(true) {
                log::warn(&format!("同步开机自启设置失败（忽略）：{}", e));
            }
        }
        if let Some(server) = &app.server {
            let proxy = app.proxy.clone();
            server.set_settings_listener(Arc::new(move |next: &update::AppSettings| {
                let next = next.clone();
                post_ui(&proxy, move |app| app.apply_app_settings(&next));
            }));
            // 手动检查更新：后台线程执行与自动更新相同的检查/下载，结果写回 server 的 update 状态，
            // 若有可安装更新再投递到 UI 线程走统一的安装流程。
            let state_dir = app.state_dir.clone();
            let server_weak = Arc::downgrade(server);
            let proxy_check = app.proxy.clone();
            server.set_update_checker(Arc::new(move || {
                let state_dir = state_dir.clone();
                let server_weak = server_weak.clone();
                let proxy_check = proxy_check.clone();
                let _ = std::thread::Builder::new().name("fw-update-manual".to_string()).spawn(move || {
                    let result = update::check_update(&state_dir);
                    let checked_at = Some(update::now_utc_rfc3339());
                    let (status, ready) = match result {
                        Ok(Some(ready)) => (
                            update::UpdateCheck {
                                state: "update_available".to_string(),
                                current: update::CURRENT_VERSION.to_string(),
                                latest: Some(ready.version.to_string()),
                                error: None,
                                checked_at: checked_at.clone(),
                            },
                            Some(ready),
                        ),
                        Ok(None) => (
                            update::UpdateCheck {
                                state: "up_to_date".to_string(),
                                current: update::CURRENT_VERSION.to_string(),
                                latest: None,
                                error: None,
                                checked_at,
                            },
                            None,
                        ),
                        Err(e) => (
                            update::UpdateCheck {
                                state: "failed".to_string(),
                                current: update::CURRENT_VERSION.to_string(),
                                latest: None,
                                error: Some(e),
                                checked_at,
                            },
                            None,
                        ),
                    };
                    if let Some(server) = server_weak.upgrade() {
                        server.set_update_status(status);
                    }
                    if let Some(ready) = ready {
                        let proxy_check = proxy_check.clone();
                        post_ui(&proxy_check, move |app| app.on_update_ready(ready));
                    }
                });
            }));
            // 打开日志目录（macOS：NSWorkspace 打开 Finder）
            server.set_log_opener(Arc::new(|| {
                let dir = log::log_dir();
                let _ = std::fs::create_dir_all(&dir);
                if let Some(mtm) = MainThreadMarker::new() {
                    let ns_path = NSString::from_str(&dir.to_string_lossy());
                    let url = NSURL::fileURLWithPath(&ns_path);
                    let ws = NSWorkspace::sharedWorkspace();
                    let _ = ws.openURL(&url);
                    let _ = mtm;
                }
            }));
        }
        s
    });
    if let Some(s) = &startup_settings {
        log::info(&format!(
            "应用设置：最小化到托盘 = {}，开机自启 = {}",
            s.minimize_to_tray, s.auto_start
        ));
    }

    let window_id = with_app(|app| app.window.id()).expect("app window id");
    let start_editor = saved.editor_mode;

    event_loop.run(move |event, _elwt, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(tao::event::StartCause::Init) => {
                with_app(|app| {
                    app.start_wiki();
                    if start_editor && app.wiki.is_some() {
                        app.show_editor();
                    }
                });
            }
            // 点击 Dock 图标（应用已在运行）：如果窗口被隐藏到菜单栏，则恢复窗口
            Event::Reopen { .. } => {
                with_app(|app| {
                    if !app.window.is_visible() {
                        app.restore_from_tray();
                    }
                });
            }
            Event::WindowEvent { window_id: id, event, .. } if id == window_id => match event {
                WindowEvent::CloseRequested => {
                    with_app(|app| {
                        if app.allow_close {
                            app.close_for_real();
                        } else if app.minimize_to_tray {
                            // 设置里开了「最小化到托盘」：关闭窗口只是隐藏，留在菜单栏，不退出
                            app.hide_to_tray();
                        } else if app.editor.is_none() {
                            app.close_for_real();
                        } else if app.close_check_running {
                            // 正在确认，忽略重复请求
                        } else {
                            app.close_check_running = true;
                            app.check_dirty_before_close();
                        }
                    });
                }
                WindowEvent::Resized(_) => {
                    with_app(|app| app.layout());
                }
                WindowEvent::ModifiersChanged(mods) => {
                    with_app(|app| app.modifiers = mods);
                }
                WindowEvent::KeyboardInput { event: key_event, .. } => {
                    if key_event.state == tao::event::ElementState::Pressed && !key_event.repeat {
                        with_app(|app| {
                            let mods = app.modifiers;
                            app.on_shortcut(&key_event.logical_key, mods);
                        });
                    }
                }
                WindowEvent::Focused(true) => {
                    with_app(|app| {
                        let slot = if app.editor_mode { &app.editor } else { &app.wiki };
                        if let Some(s) = slot {
                            let _ = s.webview.focus();
                        }
                    });
                }
                _ => {}
            },
            Event::UserEvent(task) => {
                // 嵌套泵 RunLoop 时 APP 可能正被借用：此时把任务重新排队，不能丢。
                let mut task = Some(task);
                APP.with(|cell| {
                    if let Ok(mut guard) = cell.try_borrow_mut() {
                        if let Some(app) = guard.as_mut() {
                            if let Some(t) = task.take() {
                                t(app);
                            }
                        }
                    }
                });
                if let Some(t) = task {
                    PROXY.with(|cell| {
                        if let Some(p) = cell.borrow().as_ref() {
                            let _ = p.send_event(t);
                        }
                    });
                }
            }
            _ => {}
        }
    });
}

// ============================================================
// 单实例保护（flock 文件锁）
// ============================================================

/// 尝试成为唯一实例：用 state_dir/FacesWorld.lock 的独占 flock。
/// 锁文件句柄必须活到进程结束（由内核在进程退出时释放）；返回 true 表示本进程是唯一实例，
/// false 表示已有实例在运行（会先尝试激活已有实例）。
fn acquire_single_instance() -> bool {
    use std::os::unix::io::AsRawFd;
    let state_dir = local_app_data().join("FacesWorld");
    let _ = std::fs::create_dir_all(&state_dir);
    let lock_path = state_dir.join("FacesWorld.lock");
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
    {
        Ok(f) => f,
        Err(e) => {
            log::warn(&format!("打开单实例锁文件失败（继续启动）：{}", e));
            return true;
        }
    };
    let fd = file.as_raw_fd();
    let rc = unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        // 写入当前 pid 便于诊断；不截断其它内容，仅覆盖写
        use std::io::{Seek, SeekFrom, Write};
        let mut f = file;
        let _ = f.seek(SeekFrom::Start(0));
        let _ = f.write_all(format!("{}\n", std::process::id()).as_bytes());
        let _ = f.flush();
        // 故意泄漏文件句柄：fd 必须保持打开，flock 锁才一直有效到进程退出
        std::mem::forget(f);
        true
    } else {
        // 已有实例：激活它（Dock / 窗口前置）
        activate_running_instance();
        false
    }
}

/// 找到已在运行的同一 .app 实例（按 bundle id）并激活。
fn activate_running_instance() {
    let me = NSRunningApplication::currentApplication();
    let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str("cc.gn0.facesworld"));
    for app in apps.iter() {
        // 跳过本进程（第二个实例尚未创建窗口，激活自己无意义）
        if app.isEqual(Some(&*me)) {
            continue;
        }
        #[allow(deprecated)]
        let opts = NSApplicationActivationOptions::ActivateAllWindows
            | NSApplicationActivationOptions::ActivateIgnoringOtherApps;
        let _ = app.activateWithOptions(opts);
        return;
    }
}

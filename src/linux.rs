// Face's World —— Linux 桌面外壳（tao + wry / WebKitGTK + GTK3）
//
// 与 Windows / macOS 版对齐的行为：
//   · 两个 WebKitGTK WebView：维基（线上站点）与编辑器（本地回环服务），共用同一份内嵌编辑器
//   · 注入脚本：fw:hostPort / fw:hostToken（维基）、fw:editorToken（编辑器）；
//     用 wry 的 ipc + MAC_HOST_SHIM_SCRIPT 兼容层承接 window.chrome.webview.postMessage
//   · 主题 / 标题 / 账户同步：读取维基页面的 CSS 变量与标题，推主题给编辑器
//   · 站点会话 Cookie 同步给本地代理；登录 / 登出复用站点 fw.openAuth / fw.logout
//   · 资源包下载：仅本站的 .zip / .fwpack，经用户确认（默认「取消」）后才落盘 resourcepacks
//   · 关窗前询问编辑器未保存改动（默认「取消」）；窗口状态记忆到
//     ${XDG_DATA_HOME:-~/.local/share}/FacesWorld/window.json（可用 FACESWORLD_STATE_DIR 覆盖，便于便携运行）
//   · 快捷键：Ctrl+E 切换视图、Ctrl+R 刷新、Ctrl+Home 回首页、F11 全屏、Ctrl+Shift+Q 退出
//     （Linux 上 Ctrl+Q 常被终端/桌面环境占用，因此退出用 Ctrl+Shift+Q；菜单栏也可操作）
//   · 菜单栏（GTK MenuBar）：文件 / 编辑 / 视图 / 站点；编辑菜单经 WebKitGTK 编辑命令作用于输入框与编辑器
//   · 托盘：最小化到托盘时用 GtkStatusIcon（X11 托盘区 / 支持 StatusNotifier 的桌面环境）；
//     桌面环境没有托盘宿主时仍可通过 Ctrl+Shift+Q 或菜单退出
//   · 自动更新：下载 GitHub Release 的 <version>-linux-<arch>.tar.gz，校验 SHA-256 后由 sh 脚本替换并重启
//
// Linux 与 Windows 的差异：
//   · 使用系统原生标题栏与窗口按钮，不自绘标题栏；账户头像不画在标题栏上，
//     账户入口在维基网页与编辑器状态栏（与 macOS 首版一致，网页右上角账户区仍按注入样式隐藏）
//   · 日志时间戳为 UTC（与 macOS 一致）；WebKitGTK 数据目录在 XDG 数据目录下

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use gtk::gdk;
use gtk::glib;
use gtk::prelude::*;
use serde::{Deserialize, Serialize};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy};
use tao::keyboard::{Key, ModifiersState};
use tao::window::{Fullscreen, Window, WindowBuilder};
use wry::dpi::{LogicalPosition as WryLogicalPosition, LogicalSize as WryLogicalSize};
use wry::{
    NewWindowResponse, PageLoadEvent, Rect, WebContext, WebView, WebViewBuilder, WebViewBuilderExtUnix,
    WebViewExtUnix,
};
use webkit2gtk::WebViewExt as _;

use crate::autostart;
use crate::bridge::{
    app_styles_script, editor_bootstrap_script, guess_pack_name, handle_editor_message,
    handle_wiki_message, is_pack_file, is_site_url, open_site_auth_script, sanitize_file_name,
    site_menu_items, theme_payload, unique_pack_path, wiki_bootstrap_script, EditorMessage, WikiMessage,
    ACCOUNT_WATCHER_SCRIPT, AUTH_CLEANUP_SCRIPT, DIRTY_COUNT_SCRIPT, MAC_HOST_SHIM_SCRIPT,
    SITE_LOGOUT_SCRIPT, THEME_PROBE_SCRIPT, THEME_WATCHER_SCRIPT,
};
use crate::log;
use crate::packs::ResourcePackStore;
use crate::server::EditorServer;
use crate::theme::{parse_color, UiTheme};
use crate::update;

const HOME_URL: &str = "https://facesworld.gn0.cc";
const APP_ID: &str = "cc.gn0.facesworld";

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

fn state_file(state_dir: &Path) -> PathBuf {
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

fn load_state(path: &Path) -> SavedWindow {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<SavedWindow>(&t).ok())
        .unwrap_or_default()
}

/// 每用户应用数据根目录（窗口状态、设置、资源包、WebView 数据）：
///   · FACESWORLD_STATE_DIR 显式指定时优先（便携运行、测试或绿色版）；
///   · 否则 ${XDG_DATA_HOME:-~/.local/share}/FacesWorld（与 packs::local_app_data 一致）。
fn state_root() -> PathBuf {
    if let Some(custom) = std::env::var_os("FACESWORLD_STATE_DIR") {
        let path = PathBuf::from(custom);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    let base = match std::env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
        Some(dir) if dir.is_absolute() && !dir.as_os_str().is_empty() => dir,
        _ => std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".local")
            .join("share"),
    };
    base.join("FacesWorld")
}

fn ensure_server(home_url: &str, packs: &Arc<ResourcePackStore>, state_dir: &Path) -> Option<Arc<EditorServer>> {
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

/// 打开外部链接：只放行 http/https，交给桌面默认浏览器。
/// 优先 xdg-open（XDG 桌面规范），没有时回落到 gio open；只传单个 URL 参数，不经过 shell。
fn open_external(url: &str) {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        log::warn(&format!("拒绝打开非 http(s) 协议或无法解析的链接：{}", url));
        return;
    }
    let mut last_err = String::new();
    for (program, args) in [("xdg-open", vec![url]), ("gio", vec!["open", url])] {
        match std::process::Command::new(program)
            .args(&args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            Ok(_) => return,
            Err(e) => last_err = format!("{}: {}", program, e),
        }
    }
    log::warn_detail("打开外部链接失败", &last_err);
}

/// 用桌面默认文件管理器打开目录（「打开日志目录」用）。
fn open_folder(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    if let Err(e) = std::process::Command::new("xdg-open")
        .arg(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        log::warn_detail("打开日志目录失败", &e.to_string());
    }
}

/// 原生确认对话框（GTK MessageDialog）：按钮顺序为「取消」「安装」，默认与回车都是取消。
/// 返回 true 仅当用户明确选择「安装」（与 Windows / macOS 的「默认否」一致）。
fn confirm_install_pack(name: &str) -> bool {
    let msg = format!(
        "即将把 {} 安装为资源包。\n\n资源包会在加载时执行其中的脚本，可以读取你在本站的登录状态。\n只安装你信任来源的资源包。\n\n要安装吗？",
        name
    );
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Warning,
        gtk::ButtonsType::None,
        "安装资源包",
    );
    dialog.set_secondary_text(Some(&msg));
    dialog.add_button("取消", gtk::ResponseType::Cancel);
    dialog.add_button("安装", gtk::ResponseType::Accept);
    dialog.set_default_response(gtk::ResponseType::Cancel);
    dialog.show_all();
    let answer = dialog.run();
    unsafe {
        dialog.destroy();
    }
    answer == gtk::ResponseType::Accept
}

/// 关窗/退出前确认：默认按钮为「取消」。
fn confirm_close_with_unsaved(dirty: i64) -> bool {
    let msg = format!(
        "还有 {} 个文件没有保存到云端。\n\n确定要退出吗？未保存的改动会丢失。",
        dirty
    );
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Warning,
        gtk::ButtonsType::None,
        "退出 Face's World",
    );
    dialog.set_secondary_text(Some(&msg));
    dialog.add_button("取消", gtk::ResponseType::Cancel);
    dialog.add_button("退出", gtk::ResponseType::Accept);
    dialog.set_default_response(gtk::ResponseType::Cancel);
    dialog.show_all();
    let answer = dialog.run();
    unsafe {
        dialog.destroy();
    }
    answer == gtk::ResponseType::Accept
}

/// 嵌入应用图标（src/appicon.ico 与 Windows 同一份，由 editor/build-icons.mjs 生成）。
/// 取其中最大尺寸解码为 RGBA，交给 tao::window::Icon 与 GTK 托盘。
fn load_app_icon() -> Option<(Vec<u8>, u32, u32)> {
    let bytes: &[u8] = include_bytes!("appicon.ico");
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Ico).ok()?;
    let rgba = image.to_rgba8();
    let (w, h) = (rgba.width(), rgba.height());
    Some((rgba.into_raw(), w, h))
}

fn icon_to_pixbuf(rgba: &[u8], w: u32, h: u32, size: i32) -> Option<gtk::gdk_pixbuf::Pixbuf> {
    let (w, h) = (w as i32, h as i32);
    if w <= 0 || h <= 0 || rgba.len() != (w as usize) * (h as usize) * 4 {
        return None;
    }
    let owned = glib::Bytes::from_owned(rgba.to_vec());
    let pix = gtk::gdk_pixbuf::Pixbuf::from_bytes(&owned, gtk::gdk_pixbuf::Colorspace::Rgb, true, 8, w, h, w * 4);
    if size > 0 && (w != size || h != size) {
        pix.scale_simple(size, size, gtk::gdk_pixbuf::InterpType::Bilinear)
    } else {
        Some(pix)
    }
}

struct WebSlot {
    webview: WebView,
    /// WebContext 必须比 WebView 活得久（wry 文档要求），这里只保活不使用。
    _context: WebContext,
}

struct App {
    window: Window,
    gtk_window: gtk::ApplicationWindow,
    /// WebView 的父容器（放在菜单栏下方的 GtkFixed）。
    web_container: gtk::Fixed,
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
    /// 最近一次菜单/快捷键命令的编号与时间：GTK 菜单加速键与 tao 键盘事件可能同时到达，150ms 内去重。
    last_command: Option<(i64, Instant)>,
    pending_update: Option<update::ReadyUpdate>,

    /// 持有 GtkStatusIcon 的强引用（GObject）；None 表示未创建。
    tray_icon: Option<glib::Object>,
    /// 最近一次弹出的托盘菜单：GTK 的 gtk_menu_popup 不接管所有权，必须由宿主保活到菜单关闭。
    tray_menu: Option<gtk::Menu>,
    minimize_to_tray: bool,
    startup_auto_start: bool,
    tray_hint_shown: bool,
}

/// 投递到 UI 线程（tao 事件循环）的任务。
type UiTask = Box<dyn FnOnce(&mut App) + Send>;

fn post_ui(proxy: &EventLoopProxy<UiTask>, f: impl FnOnce(&mut App) + Send + 'static) {
    let _ = proxy.send_event(Box::new(f) as UiTask);
}

thread_local! {
    static APP: RefCell<Option<App>> = RefCell::new(None);
    /// 事件循环代理的副本：即使 APP 正被借用，也能把任务重新排队（例如 cookies() 内部泵 GTK 主循环时）。
    static PROXY: RefCell<Option<EventLoopProxy<UiTask>>> = RefCell::new(None);
}

/// 借用 App 执行 f。若当前已处于借用中（wry 的 cookies() 在 UI 线程泵 GTK 主循环时
/// 可能派发嵌套事件），返回 None 而不是 panic；UserEvent 任务会被重新排队稍后执行。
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

    /// 逻辑尺寸（pt）：WebKitGTK 视图需要手动同步尺寸。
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

    /// 把维基 WebView 的站点会话 Cookie 同步给本地代理（先清空再写入）。
    /// WebKitGTK 的 cookies_for_url 会泵主循环，嵌套到达的 UI 任务由 with_app 重新排队。
    fn sync_session_to_editor(&mut self) {
        let Some(server) = self.server.clone() else { return };
        let Some(wiki) = &self.wiki else { return };
        let site_host = self.site_host.to_ascii_lowercase();
        let list = match wiki.webview.cookies_for_url(&self.home_url) {
            Ok(l) => l,
            Err(e) => {
                log::warn_detail("读取站点 Cookie 失败", &e.to_string());
                return;
            }
        };
        let mut pairs: Vec<(String, String)> = Vec::new();
        for c in list {
            let domain = c.domain().unwrap_or("").trim_start_matches('.').to_ascii_lowercase();
            // 与 WebView2 版一致：只同步本站及子域的 Cookie，第三方域不转发。
            // cookies_for_url 返回的是按 URL 匹配的 Cookie；host-only Cookie（没有 Domain 属性，如 sid）
            // 的 domain 为空，它本来就只属于当前站点，必须保留，否则登录态同步不过去。
            if !domain.is_empty() && !domain.ends_with(&site_host) {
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
        self.layout();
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
            self.layout();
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
        // 编辑器使用独立的 WebKit 数据目录（对应 Windows 的 WebView2Editor）
        let editor_data = self.state_dir.join("webkit-editor");
        let _ = std::fs::create_dir_all(&editor_data);
        let mut context = WebContext::new(Some(editor_data));
        let builder = WebViewBuilder::new_with_web_context(&mut context)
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
        match builder.build_gtk(&self.web_container) {
            Ok(webview) => {
                self.editor = Some(WebSlot { webview, _context: context });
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
                log::error("创建 WebKitGTK WebView（编辑器）失败", &e.to_string());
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
        // 维基使用独立的 WebKit 数据目录（对应 Windows 的 WebView2）
        let wiki_data = self.state_dir.join("webkit");
        let _ = std::fs::create_dir_all(&wiki_data);
        let mut context = WebContext::new(Some(wiki_data));
        let builder = WebViewBuilder::new_with_web_context(&mut context)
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
                // 只对本站的 .zip / .fwpack 做「安装为资源包」的拦截；其他下载走默认行为。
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
        match builder.build_gtk(&self.web_container) {
            Ok(webview) => {
                self.wiki = Some(WebSlot { webview, _context: context });
                self.layout();
                if self.editor_mode {
                    if let Some(w) = &self.wiki {
                        let _ = w.webview.set_visible(false);
                    }
                }
            }
            Err(e) => {
                log::error("创建 WebKitGTK WebView（维基）失败", &e.to_string());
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
        self.remove_tray_icon();
        self.save_state();
        log::info("FacesWorld Rust（Linux）退出");
        std::process::exit(0);
    }

    fn save_state(&self) {
        let path = state_file(&self.state_dir);
        let size = self.window.inner_size();
        let scale = self.window.scale_factor().max(0.1);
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
        // 菜单快捷键与键盘事件可能在同一按键上先后到达；150ms 内只切一次。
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

    fn reload_current(&self) {
        let slot = if self.editor_mode { &self.editor } else { &self.wiki };
        if let Some(s) = slot {
            if let Err(e) = s.webview.reload() {
                log::warn_detail("刷新页面失败", &e.to_string());
            }
        }
    }

    fn go_home(&mut self) {
        let home = self.home_url.clone();
        if self.editor_mode {
            self.switch_view(false);
        }
        self.navigate_wiki(&home);
    }

    fn request_exit(&mut self) {
        // 退出（菜单 / Ctrl+Shift+Q / 托盘退出）：与关窗相同，先检查编辑器未保存改动。
        if self.editor.is_none() {
            self.close_for_real();
        } else if !self.close_check_running {
            self.close_check_running = true;
            self.check_dirty_before_close();
        }
    }

    /// 菜单 / 快捷键的统一命令入口（与 mac.rs 的 on_menu_command 对齐，编号也一致）。
    fn on_menu_command(&mut self, tag: i64) {
        // 菜单加速键与 tao 键盘兜底可能对同一次按键各触发一次：同一命令 150ms 内只执行一次。
        // （编辑菜单的撤销/复制等走 WebKitGTK 编辑命令，不经过这里。）
        if let Some((last_tag, at)) = self.last_command {
            if last_tag == tag && at.elapsed() < Duration::from_millis(150) {
                return;
            }
        }
        self.last_command = Some((tag, Instant::now()));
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
            1 => self.reload_current(),
            2 => self.go_home(),
            3 => self.switch_view(!self.editor_mode),
            4 => self.request_exit(),
            5 => self.toggle_fullscreen(),
            _ => {}
        }
    }

    /// 键盘兜底：Ctrl+E / Ctrl+R / Ctrl+Home / F11 / Ctrl+Shift+Q。
    /// 正常按键由菜单加速键（GTK AccelGroup）统一分发，不会走到这里；
    /// 仅当焦点在 WebView 内、加速键没有截获时由 tao 的键盘事件补上，并带 150ms 去重。
    fn on_shortcut(&mut self, logical: &Key, modifiers: ModifiersState) -> bool {
        let ctrl = modifiers.control_key();
        let shift = modifiers.shift_key();
        let alt = modifiers.alt_key();
        match logical {
            Key::F11 => {
                self.on_menu_command(5);
                true
            }
            Key::Home if ctrl && !shift && !alt => {
                self.on_menu_command(2);
                true
            }
            Key::Character(ch) if ctrl && !alt => {
                let lower = ch.to_ascii_lowercase();
                match lower.as_str() {
                    "e" if !shift => {
                        self.on_menu_command(3);
                        true
                    }
                    "r" if !shift => {
                        self.on_menu_command(1);
                        true
                    }
                    "q" if shift => {
                        self.on_menu_command(4);
                        true
                    }
                    _ => false,
                }
            }
            _ => false,
        }
    }

    // ---------- 自动更新 ----------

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

    /// 真正执行安装：写标记、启动 Linux 更新脚本，然后退出当前进程。
    fn install_pending_update_now(&mut self) {
        let Some(ready) = self.pending_update.take() else { return };
        update::mark_install_started(&self.state_dir, &ready);
        match update::launch_linux_updater(&ready.path) {
            Ok(()) => {
                log::info(&format!(
                    "自动更新：已启动更新脚本替换可执行文件（{}），当前进程退出",
                    ready.asset_name
                ));
                self.remove_tray_icon();
                self.save_state();
                log::info("FacesWorld Rust（Linux）退出（自动更新）");
                // 给更新脚本留出启动时间，然后退出；脚本会等旧进程退出后再替换并重新打开
                std::thread::sleep(Duration::from_millis(800));
                std::process::exit(0);
            }
            Err(e) => {
                log::warn(&format!("自动更新安装失败（忽略）：{}", e));
            }
        }
    }

    /// 编辑器报告「保存完成」时调用：如果之前因未保存改动暂缓了更新，现在安装。
    fn on_editor_saved(&mut self) {
        if self.pending_update.is_some() {
            self.try_install_pending_update();
        }
    }

    // ---------- 托盘 / 应用设置 ----------

    /// 在系统托盘创建图标（幂等）。仅当「最小化到托盘」开启时存在。
    /// 使用 GTK3 的 GtkStatusIcon（XEmbed 系统托盘 / 面板支持）；没有托盘宿主时图标不可见，
    /// 但窗口仍可经 Ctrl+Shift+Q 或菜单退出。
    fn ensure_tray_item(&mut self) {
        if self.tray_icon.is_some() {
            return;
        }
        let Some((rgba, w, h)) = load_app_icon() else {
            log::warn("无法解码应用图标，托盘图标不可用");
            return;
        };
        let Some(pix) = icon_to_pixbuf(&rgba, w, h, 24) else {
            log::warn("无法生成托盘图标位图");
            return;
        };
        let icon = unsafe {
            gtk::ffi::gtk_status_icon_new_from_pixbuf(
                pix.as_ptr() as *mut gtk::gdk_pixbuf::ffi::GdkPixbuf,
            )
        };
        if icon.is_null() {
            log::warn("创建托盘图标失败");
            return;
        }
        unsafe {
            let title = std::ffi::CString::new("Face's World 维基").unwrap_or_default();
            gtk::ffi::gtk_status_icon_set_title(icon, title.as_ptr());
            gtk::ffi::gtk_status_icon_set_tooltip_text(icon, title.as_ptr());
            gtk::ffi::gtk_status_icon_set_visible(icon, 1);
        }
        let proxy = self.proxy();
        // GtkStatusIcon 的 activate（左键单击）与 popup-menu（右键）信号。
        let icon_obj: glib::Object = unsafe {
            glib::translate::from_glib_full(icon as *mut glib::gobject_ffi::GObject)
        };
        let proxy_activate = proxy.clone();
        icon_obj.connect_local("activate", false, move |_| {
            post_ui(&proxy_activate, |app| app.restore_from_tray());
            None
        });
        let proxy_popup = proxy.clone();
        icon_obj.connect_local("popup-menu", false, move |_| {
            post_ui(&proxy_popup, |app| app.show_tray_menu());
            None
        });
        // 强引用保存在 App 里直到 remove_tray_icon：GtkStatusIcon 可见时 GTK 另有 toggle ref，
        // 但隐藏后会释放，所以不能只存裸指针。
        self.tray_icon = Some(icon_obj);
        log::info("应用设置：已创建托盘图标");
    }

    fn remove_tray_icon(&mut self) {
        self.tray_menu = None;
        if let Some(icon_obj) = self.tray_icon.take() {
            unsafe {
                let icon = icon_obj.as_ptr() as *mut gtk::ffi::GtkStatusIcon;
                gtk::ffi::gtk_status_icon_set_visible(icon, 0);
            }
            // icon_obj 在这里 drop：释放我们持有的那份引用；GTK 侧的 toggle ref 已随隐藏释放。
        }
    }

    /// 托盘菜单：显示 Face's World / 退出。
    fn show_tray_menu(&mut self) {
        let menu = gtk::Menu::new();
        let show = gtk::MenuItem::with_label("显示 Face's World");
        let proxy_show = self.proxy();
        show.connect_activate(move |_| {
            post_ui(&proxy_show, |app| app.restore_from_tray());
        });
        menu.append(&show);
        menu.append(&gtk::SeparatorMenuItem::new());
        let quit = gtk::MenuItem::with_label("退出 Face's World");
        let proxy_quit = self.proxy();
        quit.connect_activate(move |_| {
            post_ui(&proxy_quit, |app| app.quit_from_tray());
        });
        menu.append(&quit);
        menu.show_all();
        // 保存强引用：菜单在弹出期间必须存活；下一次弹出或移除托盘时替换/释放。
        let raw = menu.as_ptr() as *mut gtk::ffi::GtkMenu;
        self.tray_menu = Some(menu);
        unsafe {
            gtk::ffi::gtk_menu_popup_at_pointer(raw, std::ptr::null());
        }
    }

    /// 应用设置保存后的回调（在 UI 线程执行）。
    fn apply_app_settings(&mut self, next: &update::AppSettings) {
        if next.minimize_to_tray != self.minimize_to_tray {
            self.minimize_to_tray = next.minimize_to_tray;
            if next.minimize_to_tray {
                self.ensure_tray_item();
                log::info("应用设置：已开启最小化到托盘（关闭窗口时留在托盘，不退出）");
            } else {
                self.remove_tray_icon();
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

    /// 隐藏到托盘：隐藏窗口，应用继续在后台运行。
    fn hide_to_tray(&mut self) {
        self.ensure_tray_item();
        // 没有系统托盘宿主（例如未装 AppIndicator 扩展的 GNOME、纯 Wayland 会话）时，
        // 隐藏窗口会让用户找不到应用：退回为普通最小化，任务栏里仍可恢复。
        let embedded = self
            .tray_icon
            .as_ref()
            .map(|icon_obj| unsafe {
                gtk::ffi::gtk_status_icon_is_embedded(icon_obj.as_ptr() as *mut gtk::ffi::GtkStatusIcon) != 0
            })
            .unwrap_or(false);
        if !embedded {
            log::warn("当前桌面没有可用的系统托盘，改为最小化窗口而不是隐藏到托盘");
            self.window.set_minimized(true);
            return;
        }
        self.window.set_visible(false);
        log::info("最小化到托盘：窗口已隐藏，点击托盘图标可恢复");
        if !self.tray_hint_shown {
            self.tray_hint_shown = true;
            self.gtk_window.set_urgency_hint(true);
            log::info("已最小化到托盘：点击托盘图标可恢复，或从托盘菜单退出");
        }
    }

    /// 从托盘恢复窗口并激活应用。
    fn restore_from_tray(&mut self) {
        self.gtk_window.set_urgency_hint(false);
        self.window.set_visible(true);
        self.window.set_minimized(false);
        self.window.set_focus();
        let gtk_window = self.gtk_window.clone();
        glib::idle_add_local_once(move || {
            gtk_window.present();
        });
        let slot = if self.editor_mode { &self.editor } else { &self.wiki };
        if let Some(s) = slot {
            let _ = s.webview.focus();
        }
    }

    /// 托盘菜单「退出」：与关窗相同，先检查编辑器未保存改动，再真正退出。
    fn quit_from_tray(&mut self) {
        self.request_exit();
    }
}

// ============================================================
// 菜单栏（GTK MenuBar）
// ============================================================

/// 在 GTK 窗口内创建菜单栏，并把快捷键注册到 AccelGroup。
///   · 文件：退出（Ctrl+Shift+Q）
///   · 编辑：撤销/重做/剪切/复制/粘贴/全选（WebKitGTK 编辑命令）
///   · 视图：刷新（Ctrl+R）、回到首页（Ctrl+Home）、打开编辑器/回到维基（Ctrl+E）、切换全屏（F11）
///   · 站点：主站/沙盒站/下载站/职员站/其他站点/页面搜索/用户搜索/切换编辑器
///
/// 加速键回调通过 `proxy` 投递到 tao 事件循环；编辑命令经 WebKitGTK 的
/// execute_editing_command 直接发给当前聚焦的 WebView（不影响 GTK 菜单本身）。
fn install_menu_bar(gtk_window: &gtk::ApplicationWindow, proxy: EventLoopProxy<UiTask>, home_url: &str) -> gtk::MenuBar {
    let accel = gtk::AccelGroup::new();
    gtk_window.add_accel_group(&accel);
    let menu_bar = gtk::MenuBar::new();

    let command_item = |title: &str, key: Option<(u32, gdk::ModifierType)>, tag: i64| -> gtk::MenuItem {
        let item = gtk::MenuItem::with_label(title);
        if let Some((keyval, mods)) = key {
            item.add_accelerator("activate", &accel, keyval, mods, gtk::AccelFlags::VISIBLE);
        }
        let proxy = proxy.clone();
        item.connect_activate(move |_| {
            post_ui(&proxy, move |app| app.on_menu_command(tag));
        });
        item
    };

    // ---- 文件 ----
    let file_root = gtk::MenuItem::with_label("文件");
    let file_menu = gtk::Menu::new();
    file_menu.append(&command_item(
        "退出 Face's World",
        Some((gdk::keys::constants::Q.into_glib_key(), gdk::ModifierType::CONTROL_MASK | gdk::ModifierType::SHIFT_MASK)),
        4,
    ));
    file_root.set_submenu(Some(&file_menu));
    menu_bar.append(&file_root);

    // ---- 编辑（WebKitGTK 编辑命令作用于当前可见的 WebView） ----
    // 这里刻意不给编辑项注册窗口级加速键：Ctrl+Z / Ctrl+C / Ctrl+V 等由 WebKitGTK 原生处理并交给页面，
    // Monaco 自己的撤销栈、多光标与剪贴板逻辑才能正常工作；若被 GTK 菜单截获再转发编辑命令，会绕过 Monaco。
    // 用户从菜单点击时仍能作用于当前视图。
    let edit_root = gtk::MenuItem::with_label("编辑");
    let edit_menu = gtk::Menu::new();
    for (title, command) in [
        ("撤销", "Undo"),
        ("重做", "Redo"),
        ("剪切", "Cut"),
        ("复制", "Copy"),
        ("粘贴", "Paste"),
        ("全选", "SelectAll"),
    ] {
        let item = gtk::MenuItem::with_label(title);
        item.connect_activate(move |_| {
            // 只发给当前可见的视图；隐藏视图上的编辑命令没有意义
            let target = APP.with(|cell| match cell.try_borrow() {
                Ok(guard) => guard.as_ref().map(|app| {
                    if app.editor_mode {
                        app.editor.as_ref().map(|s| s.webview.webview())
                    } else {
                        app.wiki.as_ref().map(|s| s.webview.webview())
                    }
                }),
                Err(_) => None,
            });
            if let Some(Some(view)) = target {
                view.execute_editing_command(command);
            }
        });
        edit_menu.append(&item);
    }
    edit_root.set_submenu(Some(&edit_menu));
    menu_bar.append(&edit_root);

    // ---- 视图 ----
    let view_root = gtk::MenuItem::with_label("视图");
    let view_menu = gtk::Menu::new();
    let ctrl = gdk::ModifierType::CONTROL_MASK;
    view_menu.append(&command_item("刷新", Some((gdk::keys::constants::R.into_glib_key(), ctrl)), 1));
    view_menu.append(&command_item("回到首页", Some((gdk::keys::constants::Home.into_glib_key(), ctrl)), 2));
    view_menu.append(&command_item("打开编辑器 / 回到维基", Some((gdk::keys::constants::E.into_glib_key(), ctrl)), 3));
    view_menu.append(&gtk::SeparatorMenuItem::new());
    view_menu.append(&command_item("切换全屏", Some((gdk::keys::constants::F11.into_glib_key(), gdk::ModifierType::empty())), 5));
    view_root.set_submenu(Some(&view_menu));
    menu_bar.append(&view_root);

    // ---- 站点 ----
    let site_root = gtk::MenuItem::with_label("站点");
    let site_menu = gtk::Menu::new();
    let items = site_menu_items(home_url, false);
    for (i, (label, _url, _current)) in items.iter().enumerate() {
        if i == 5 || i == 7 {
            site_menu.append(&gtk::SeparatorMenuItem::new());
        }
        site_menu.append(&command_item(label, None, 1000 + i as i64));
    }
    site_root.set_submenu(Some(&site_menu));
    menu_bar.append(&site_root);

    menu_bar.show_all();
    menu_bar
}

/// gdk Key 转 u32 的小工具（add_accelerator 需要 u32 keyval）。
trait KeyvalExt {
    fn into_glib_key(self) -> u32;
}
impl KeyvalExt for gdk::keys::Key {
    fn into_glib_key(self) -> u32 {
        *self
    }
}

// ============================================================
// 单实例保护（flock 文件锁，与 macOS 同一思路）
// ============================================================

/// 尝试成为唯一实例：用 state_dir/FacesWorld.lock 的独占 flock。
/// 返回 true 表示本进程是唯一实例；false 表示已有实例在运行（会先尝试激活已有窗口）。
fn acquire_single_instance(state_dir: &Path) -> bool {
    use std::os::unix::io::AsRawFd;
    let _ = std::fs::create_dir_all(state_dir);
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
        use std::io::{Seek, SeekFrom, Write};
        let mut f = file;
        let _ = f.seek(SeekFrom::Start(0));
        let _ = f.write_all(format!("{}\n", std::process::id()).as_bytes());
        let _ = f.flush();
        // 故意泄漏文件句柄：fd 必须保持打开，flock 锁才一直有效到进程退出
        std::mem::forget(f);
        true
    } else {
        activate_running_instance(&lock_path);
        false
    }
}

/// 已有实例：读取锁文件里的 pid，用 /proc/<pid>/comm 确认是 FacesWorld，再发 SIGUSR1 请它恢复窗口。
/// 不直接发 SIGTERM；对方若没有安装信号处理器则什么也不做，第二个实例自行退出即可。
fn activate_running_instance(lock_path: &Path) {
    let Ok(text) = std::fs::read_to_string(lock_path) else { return };
    let Some(pid) = text.trim().parse::<i32>().ok().filter(|p| *p > 1 && *p != std::process::id() as i32) else {
        return;
    };
    let comm_path = PathBuf::from(format!("/proc/{}/comm", pid));
    let Ok(comm) = std::fs::read_to_string(&comm_path) else { return };
    if comm.trim() != "FacesWorld" {
        return;
    }
    unsafe {
        libc::kill(pid, libc::SIGUSR1);
    }
}

/// 安装 SIGUSR1 处理器：第二个实例请求激活时，让主窗口从托盘/最小化恢复。
/// 处理器只写一个 AtomicBool；GTK 主循环用 200ms 定时器检查并执行恢复（信号处理器里不能调 GTK）。
static ACTIVATE_REQUESTED: AtomicBool = AtomicBool::new(false);
extern "C" fn on_activate_signal(_sig: libc::c_int) {
    ACTIVATE_REQUESTED.store(true, Ordering::SeqCst);
}

fn install_activate_signal_handler() {
    unsafe {
        libc::signal(libc::SIGUSR1, on_activate_signal as *const () as libc::sighandler_t);
    }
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

    let state_dir = state_root();
    // 单实例保护：已有实例在运行时激活它并退出，避免两个实例争用设置 / 窗口状态 / 日志 / WebView 数据目录。
    if !acquire_single_instance(&state_dir) {
        log::info("已有 Face's World 实例在运行，激活已有窗口后退出");
        return;
    }

    log::info(&format!("FacesWorld Rust（Linux）启动，站点 {}", home_url));

    let saved = load_state(&state_file(&state_dir));

    // 用户安装的资源包、解压缓存与 WebView 数据统一放在 XDG 数据目录下的 FacesWorld/。
    let packs = Arc::new(ResourcePackStore::new(&state_dir));
    let server = ensure_server(&home_url, &packs, &state_dir);
    log_packs(&packs);

    let site_host = host_of(&home_url);
    let theme = UiTheme::DARK;

    let mut event_loop_builder: EventLoopBuilder<UiTask> = EventLoopBuilder::with_user_event();
    {
        use tao::platform::unix::EventLoopBuilderExtUnix;
        // 显式指定 GApplication 的 app id；单实例本身由上面的 flock 保护。
        event_loop_builder.with_app_id(APP_ID);
    }
    let event_loop: EventLoop<UiTask> = event_loop_builder.build();
    let proxy = event_loop.create_proxy();

    // GTK 深色标题栏（WebKit 背景自身由 with_background_color 设为深色）
    if let Some(settings) = gtk::Settings::default() {
        settings.set_gtk_application_prefer_dark_theme(true);
    }

    let mut wb = WindowBuilder::new()
        .with_title("Face's World 维基")
        .with_inner_size(LogicalSize::new(1200.0_f64, 820.0_f64))
        .with_min_inner_size(LogicalSize::new(560.0_f64, 420.0_f64))
        .with_resizable(true)
        .with_decorations(true);
    if let Some((rgba, w, h)) = load_app_icon() {
        if let Ok(icon) = tao::window::Icon::from_rgba(rgba, w, h) {
            wb = wb.with_window_icon(Some(icon));
        }
    }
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
    let gtk_window = {
        use tao::platform::unix::WindowExtUnix;
        window.gtk_window().clone()
    };
    // GTK 窗口图标（任务栏 / Alt+Tab）；tao 的 with_window_icon 在 Linux 上已设置一次，这里补上 GTK 侧。
    if let Some((rgba, w, h)) = load_app_icon() {
        if let Some(pix) = icon_to_pixbuf(&rgba, w, h, 64) {
            gtk_window.set_icon(Some(&pix));
        }
    }
    // 菜单栏放在窗口内容区顶部：tao 的默认 vbox 是空的 GtkBox，按「菜单栏、WebView 容器」顺序装入。
    let menu_bar = install_menu_bar(&gtk_window, proxy.clone(), &home_url);
    let web_container = gtk::Fixed::new();
    {
        use tao::platform::unix::WindowExtUnix;
        if let Some(vbox) = window.default_vbox() {
            vbox.pack_start(&menu_bar, false, false, 0);
            vbox.pack_start(&web_container, true, true, 0);
            web_container.show_all();
        }
    }

    let app = App {
        window,
        gtk_window,
        web_container,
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
        last_command: None,
        pending_update: None,
        tray_icon: None,
        tray_menu: None,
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

    // 应用设置：读取托盘最小化 / 开机自启；把开机自启重新同步到 XDG autostart，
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
            // 打开日志目录（Linux：xdg-open 交给文件管理器）
            server.set_log_opener(Arc::new(|| {
                let dir = log::log_dir();
                open_folder(&dir);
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

    // 第二个实例请求激活：SIGUSR1 只置位，由主循环定时检查并恢复窗口。
    install_activate_signal_handler();
    let proxy_activate = proxy.clone();
    let _ = glib::timeout_add_local(Duration::from_millis(200), move || {
        if ACTIVATE_REQUESTED.swap(false, Ordering::SeqCst) {
            let p = proxy_activate.clone();
            let _ = p.send_event(Box::new(|app: &mut App| {
                if !app.window.is_visible() || app.window.is_minimized() {
                    app.restore_from_tray();
                } else {
                    app.window.set_focus();
                }
            }) as UiTask);
        }
        glib::ControlFlow::Continue
    });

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
            Event::WindowEvent { window_id: id, event, .. } if id == window_id => match event {
                WindowEvent::CloseRequested => {
                    with_app(|app| {
                        if app.allow_close {
                            app.close_for_real();
                        } else if app.minimize_to_tray {
                            // 设置里开了「最小化到托盘」：关闭窗口只是隐藏，留在托盘，不退出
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
                // 嵌套泵主循环时 APP 可能正被借用：此时把任务重新排队，不能丢。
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

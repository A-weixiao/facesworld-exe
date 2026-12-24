// Face's World 维基 —— Windows 桌面外壳（Rust 重写版）
//
// 宿主行为约定：
//   · 无边框窗口 + 自绘标题栏（GDI），可拖动、边缘缩放、DWM 圆角
//   · 两个 WebView2 实例：维基（直接加载线上站点）与编辑器（本地回环服务）
//   · Ctrl+E 切换视图；Ctrl+R 刷新；Ctrl+Home 回首页；F11 全屏
//   · 站点会话 Cookie 同步给本地代理；主题/标题/账户同步到标题栏
//   · 资源包下载拦截（仅本站 + 用户确认后才落进 resourcepacks）
//   · 关窗前询问编辑器是否有未保存改动；窗口状态记忆

// 模块由 crate 根（main.rs）按平台统一声明；本文件只在 Windows 目标上编译。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use windows::core::{w, Interface, BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT, VK_CONTROL, VK_E,
    VK_F11, VK_HOME,
};
use windows::Win32::UI::Controls::WM_MOUSELEAVE;
use windows::Win32::UI::Shell::{
    ExtractIconExW, ShellExecuteW, Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO, NIM_ADD,
    NIM_DELETE, NIM_MODIFY, NIN_SELECT, NOTIFYICONDATAW,
};
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::WindowsAndMessaging::*;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    AcceleratorKeyPressedEventHandler, AddScriptToExecuteOnDocumentCreatedCompletedHandler,
    ContextMenuRequestedEventHandler, CoreWebView2EnvironmentOptions,
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    DownloadStartingEventHandler, ExecuteScriptCompletedHandler, GetCookiesCompletedHandler,
    NavigationCompletedEventHandler, NewWindowRequestedEventHandler, StateChangedEventHandler,
    WebMessageReceivedEventHandler,
};

use crate::{autostart, bridge, host, log, menu, packs, server, theme, titlebar, update};

use bridge::{
    app_styles_script, editor_bootstrap_script, fallback_html, guess_pack_name,
    handle_editor_message, handle_wiki_message, is_pack_file, is_site_url, open_site_auth_script,
    sanitize_file_name, site_menu_items, theme_payload, unique_pack_path, wiki_bootstrap_script,
    EditorMessage, WikiMessage, ACCOUNT_CLICK_SCRIPT, ACCOUNT_WATCHER_SCRIPT,
    AUTH_CLEANUP_SCRIPT, AVATAR_POLL_SCRIPT, AVATAR_START_SCRIPT, DIRTY_COUNT_SCRIPT,
    SITE_LOGOUT_SCRIPT, THEME_PROBE_SCRIPT, THEME_WATCHER_SCRIPT,
};
use host::wide;
use packs::{local_app_data, ResourcePackStore};
use server::EditorServer;
use theme::{parse_color, UiTheme};
use titlebar::{decode_data_uri, hwnd_client_rect, AvatarImage, TitleBar, TITLEBAR_HEIGHT};

const HOME_URL: &str = "https://facesworld.gn0.cc";

const WM_APP_INVOKE: u32 = WM_APP + 1;
/// 托盘图标的回调消息（Shell_NotifyIcon 投递给主窗口）。
const WM_APP_TRAY: u32 = WM_APP + 2;
/// 托盘图标的资源 id（同一窗口可有多个图标，靠它区分）。
const TRAY_ICON_ID: u32 = 1;
/// 托盘右键菜单的命令 id。
const TRAY_CMD_SHOW: u32 = 1;
const TRAY_CMD_EXIT: u32 = 2;
/// 单实例互斥体名称（Local\ = 当前登录会话；进程退出自动释放）。
const SINGLE_INSTANCE_MUTEX: &str = "Local\\FacesWorld.SingleInstance";

/// 托盘图标句柄（HICON 不是 Send，但只在 UI 线程上使用；用裸地址保存）。
struct TrayIcon(isize);

/// HWND 是裸指针，默认不是 Send；宿主只在 UI 线程解引用它，定时器线程仅用于投递消息。
#[derive(Clone, Copy)]
struct SendHwnd(HWND);
unsafe impl Send for SendHwnd {}
unsafe impl Sync for SendHwnd {}
impl SendHwnd {
    fn raw(self) -> HWND {
        self.0
    }
}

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

struct WebViewSlot {
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
}

struct App {
    hwnd: HWND,
    home_url: String,
    site_host: String,
    state_dir: PathBuf,

    server: Option<Arc<EditorServer>>,
    _packs: Arc<ResourcePackStore>,

    wiki: Option<WebViewSlot>,
    editor: Option<WebViewSlot>,
    editor_mode: bool,
    startup_wiki_requested: bool,

    titlebar: TitleBar,
    titlebar_visible: bool,
    fullscreen: bool,
    prev_fullscreen_rect: Option<RECT>,

    theme: UiTheme,
    last_pushed_theme: String,
    last_logged_in: bool,
    last_account_name: String,
    last_avatar_desc: String,
    avatar_poll_running: bool,
    site_auth_waiting: bool,

    allow_close: bool,
    /// 托盘菜单「退出」进行中：确认后要真正退出，不能因为开了「最小化到托盘」又隐藏。
    exit_requested: bool,
    close_check_running: bool,
    /// 已经下载并校验通过、等待安装的更新（有未保存改动时先挂起，等用户保存后再装）。
    pending_update: Option<update::ReadyUpdate>,

    /// 托盘图标是否已添加（Shell_NotifyIcon NIM_ADD 成功）。
    tray_added: bool,
    /// 托盘图标用的 HICON（从 exe 图标提取，退出时 DestroyIcon）。
    tray_icon: Option<TrayIcon>,
    /// 应用设置里的「最小化到托盘」：关闭窗口时隐藏到托盘而不是退出。
    minimize_to_tray: bool,
    /// 启动时同步过的开机自启状态（用于只在设置变化时重写系统登记）。
    startup_auto_start: bool,
    /// 是否已经给过「已最小化到托盘」的一次性气泡提示。
    tray_hint_shown: bool,
}

pub(crate) fn run() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
    host::enable_dpi_awareness();

    // 命令行可指定站点地址，例如预览部署：FacesWorld.exe https://abc.example.pages.dev
    let args: Vec<String> = std::env::args().collect();
    let home_url = args
        .get(1)
        .filter(|a| {
            let l = a.to_ascii_lowercase();
            l.starts_with("http://") || l.starts_with("https://")
        })
        .cloned()
        .unwrap_or_else(|| HOME_URL.to_string());

    // 单实例保护：已在运行则激活已有窗口并退出，避免两个实例争用设置 / 窗口状态 / 日志 / WebView 数据目录。
    if let Some(guard) = acquire_single_instance() {
        // 守卫必须活到进程结束（退出时自动释放）
        std::mem::forget(guard);
    } else {
        log::info("已有 Face's World 实例在运行，激活已有窗口后退出");
        return;
    }

    log::info(&format!("FacesWorld Rust 启动，站点 {}", home_url));

    let state_dir = local_app_data().join("FacesWorld");
    let saved = load_state(&state_file(&state_dir));

    let wide_class = wide("FacesWorldShell");
    let hmodule = unsafe { GetModuleHandleW(None).unwrap_or_default() };
    let hinstance = windows::Win32::Foundation::HINSTANCE(hmodule.0);

    let icon_bytes: &[u8] = include_bytes!("appicon.ico");
    let (icon_small, icon_big) = load_app_icons(icon_bytes);

    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: CS_HREDRAW | CS_VREDRAW | CS_DBLCLKS,
        lpfnWndProc: Some(window_proc),
        hInstance: hinstance,
        hIcon: icon_big,
        hIconSm: icon_small,
        hCursor: host::cursor_arrow(),
        hbrBackground: HBRUSH::default(),
        lpszClassName: PCWSTR(wide_class.as_ptr()),
        ..Default::default()
    };
    unsafe {
        let _ = RegisterClassExW(&wc);
    }

    let style = WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU | WS_CLIPCHILDREN;
    let mut x = saved.x;
    let mut y = saved.y;
    let mut w = saved.width;
    let mut h = saved.height;
    if w <= 200 || h <= 200 {
        w = 1200;
        h = 820;
    }
    if !(x > -10000 && y > -10000) || !rect_intersects_work_area(x, y, w, h) {
        let wa = work_area();
        x = wa.left + ((wa.right - wa.left) - w).max(0) / 2;
        y = wa.top + ((wa.bottom - wa.top) - h).max(0) / 2;
    }

    let hwnd = match unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(wide_class.as_ptr()),
            w!("Face's World 维基"),
            style,
            x,
            y,
            w,
            h,
            None,
            None,
            Some(hinstance),
            None,
        )
    } {
        Ok(h) => h,
        Err(e) => {
            log::error("创建窗口失败", &format!("{:?}", e));
            return;
        }
    };

    let packs = Arc::new(ResourcePackStore::new(&exe_dir()));
    let server = ensure_server(&home_url, &packs, &state_dir);
    log_packs(&packs);

    let site_host = host_of(&home_url);
    let app = Box::new(App {
        hwnd,
        home_url,
        site_host,
        state_dir,
        server,
        _packs: packs,
        wiki: None,
        editor: None,
        editor_mode: false,
        startup_wiki_requested: false,
        titlebar: TitleBar::new(),
        titlebar_visible: true,
        fullscreen: false,
        prev_fullscreen_rect: None,
        theme: UiTheme::DARK,
        last_pushed_theme: String::new(),
        last_logged_in: false,
        last_account_name: "\u{0}".to_string(),
        last_avatar_desc: String::new(),
        avatar_poll_running: false,
        site_auth_waiting: false,
        allow_close: false,
        exit_requested: false,
        close_check_running: false,
        pending_update: None,
        tray_added: false,
        tray_icon: None,
        minimize_to_tray: false,
        startup_auto_start: false,
        tray_hint_shown: false,
    });
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(app) as isize);
    }

    // 应用设置：读取已保存的托盘最小化 / 开机自启；把开机自启重新同步到系统
    // （可执行文件可能换了位置），并把设置变更监听注册给本地服务。
    let startup_settings = with_app(hwnd, |app| {
        let s = update::load_settings(&app.state_dir);
        app.minimize_to_tray = s.minimize_to_tray;
        app.startup_auto_start = s.auto_start;
        app.tray_icon = Some(TrayIcon(icon_big.0 as isize));
        if s.minimize_to_tray {
            app.add_tray_icon();
        }
        if s.auto_start {
            if let Err(e) = autostart::apply(true) {
                log::warn(&format!("同步开机自启设置失败（忽略）：{}", e));
            }
        }
        if let Some(server) = &app.server {
            let hwnd_send = SendHwnd(app.hwnd);
            server.set_settings_listener(Arc::new(move |next: &update::AppSettings| {
                let next = next.clone();
                post_ui(hwnd_send.raw(), move |app| app.apply_app_settings(&next));
            }));
            // 手动检查更新：后台线程执行与自动更新相同的检查/下载，结果写回 server 的 update 状态，
            // 若有可安装更新再投递到 UI 线程走统一的安装流程。
            let state_dir = app.state_dir.clone();
            let server_weak = Arc::downgrade(server);
            let hwnd_check = SendHwnd(app.hwnd);
            server.set_update_checker(Arc::new(move || {
                let state_dir = state_dir.clone();
                let server_weak = server_weak.clone();
                let hwnd_check = hwnd_check;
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
                        post_ui(hwnd_check.raw(), move |app| app.on_update_ready(ready));
                    }
                });
            }));
            // 打开日志目录（Windows：ShellExecuteW 打开资源管理器）
            server.set_log_opener(Arc::new(|| {
                let dir = log::log_dir();
                let _ = std::fs::create_dir_all(&dir);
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

    host::apply_dwm_frame(hwnd);
    unsafe {
        let _ = ShowWindow(hwnd, if saved.maximized { SW_SHOWMAXIMIZED } else { SW_SHOW });
        let _ = UpdateWindow(hwnd);
    }

    // 启动流程：先起本地服务（已在上面），再初始化维基视图；若上次停在编辑器则切过去。
    // 注意：WebView2 的环境/控制器创建需要在 UI 线程上泵消息，因此这里直接调用，
    // 内部用 wait_with_pump 等待回调完成。
    with_app(hwnd, |app| {
        app.startup_wiki_requested = true;
        app.start_wiki();
        if app.editor_mode && app.wiki.is_some() {
            app.show_editor();
        }
        // 上次自动更新留下的标记：写日志并清理
        update::note_pending_marker(&app.state_dir);
        // 启动后台更新检测：无新版本时什么也不发生；有新版本时自动下载、校验并安装
        let state_dir = app.state_dir.clone();
        let hwnd_send = SendHwnd(hwnd);
        update::spawn_check(state_dir, move |ready| {
            post_ui(hwnd_send.raw(), move |app| app.on_update_ready(ready));
        });
    });

    // 消息循环
    let mut msg = MSG::default();
    unsafe {
        loop {
            let r = GetMessageW(&mut msg, None, 0, 0);
            if r.0 <= 0 {
                break;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    // 退出清理
    with_app(hwnd, |app| {
        app.remove_tray_icon();
        save_state(&state_file(&app.state_dir), app);
        if let Some(wiki) = app.wiki.take() {
            unsafe {
                let _ = wiki.controller.Close();
            }
        }
        if let Some(ed) = app.editor.take() {
            unsafe {
                let _ = ed.controller.Close();
            }
        }
    });
    if let Some(server) = with_app(hwnd, |app| app.server.take()).flatten() {
        drop(server);
    }
    log::info("FacesWorld Rust 退出");
    unsafe {
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA);
        if ptr != 0 {
            drop(Box::from_raw(ptr as *mut App));
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        }
        let _ = CoUninitialize();
    }
}

// ============================================================
// 小工具
// ============================================================

fn state_file(state_dir: &PathBuf) -> PathBuf {
    state_dir.join("window.json")
}

// ============================================================
// 单实例保护 / 打开日志目录
// ============================================================

/// 单实例互斥体守卫：句柄在进程退出时由系统释放（run() 里用 mem::forget 保活到进程结束）。
struct SingleInstanceGuard(#[allow(dead_code)] windows::Win32::Foundation::HANDLE);

/// 尝试成为唯一实例：成功返回守卫；已有实例在运行时激活其窗口并返回 None。
fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    use windows::Win32::Foundation::{CloseHandle, GetLastError, SetLastError, ERROR_ALREADY_EXISTS, HANDLE, WIN32_ERROR};
    let name = wide(SINGLE_INSTANCE_MUTEX);
    unsafe {
        let _ = SetLastError(WIN32_ERROR(0));
        match CreateMutexW(None, false, PCWSTR(name.as_ptr())) {
            Ok(handle) => {
                let err = GetLastError();
                if err == ERROR_ALREADY_EXISTS {
                    let _ = CloseHandle(handle);
                    activate_existing_window();
                    None
                } else {
                    Some(SingleInstanceGuard(handle))
                }
            }
            Err(e) => {
                // 创建互斥体失败（极少见）：不阻止启动，只记日志
                log::warn(&format!("创建单实例互斥体失败（继续启动）：{}", e));
                Some(SingleInstanceGuard(HANDLE::default()))
            }
        }
    }
}

/// 第二个实例：找到已运行实例的主窗口并调到前台（最小化/隐藏到托盘的先恢复）。
fn activate_existing_window() {
    let class = wide("FacesWorldShell");
    unsafe {
        if let Ok(hwnd) = FindWindowW(PCWSTR(class.as_ptr()), PCWSTR::null()) {
            if !hwnd.0.is_null() {
                let mut pid: u32 = 0;
                let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid != 0 {
                    let _ = AllowSetForegroundWindow(pid);
                }
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                } else {
                    let _ = ShowWindow(hwnd, SW_SHOW);
                }
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }
}

/// 用系统默认方式打开文件夹（日志目录）。
fn open_folder(dir: &std::path::Path) {
    let path = wide(&dir.to_string_lossy());
    unsafe {
        let _ = ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(path.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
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

fn save_state(path: &PathBuf, app: &App) {
    let mut rc = RECT::default();
    unsafe {
        let _ = GetWindowRect(app.hwnd, &mut rc);
    }
    let minimized = unsafe { IsIconic(app.hwnd).as_bool() };
    let maximized = unsafe { IsZoomed(app.hwnd).as_bool() };
    let state = SavedWindow {
        x: rc.left,
        y: rc.top,
        width: rc.right - rc.left,
        height: rc.bottom - rc.top,
        maximized: maximized && !minimized,
        editor_mode: app.editor_mode,
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string_pretty(&state) {
        let _ = std::fs::write(path, text);
    }
}

fn work_area() -> RECT {
    let mut wa = RECT::default();
    unsafe {
        let _ = SystemParametersInfoW(SPI_GETWORKAREA, 0, Some(&mut wa as *mut _ as *mut _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0));
    }
    if wa.right - wa.left <= 0 {
        RECT { left: 0, top: 0, right: 1920, bottom: 1080 }
    } else {
        wa
    }
}

fn work_area_for(hwnd: HWND) -> RECT {
    let mut rc = RECT::default();
    unsafe {
        let _ = GetWindowRect(hwnd, &mut rc);
    }
    let mon = unsafe { MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST) };
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(mon, &mut mi).as_bool() } {
        mi.rcWork
    } else {
        work_area()
    }
}

fn rect_intersects_work_area(x: i32, y: i32, w: i32, h: i32) -> bool {
    let rc = RECT { left: x, top: y, right: x + w, bottom: y + h };
    let mi_rc = RECT { left: x, top: y, right: x + w, bottom: y + h };
    unsafe {
        let mon = MonitorFromRect(&mi_rc, MONITOR_DEFAULTTONEAREST);
        if mon.0.is_null() {
            return false;
        }
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(mon, &mut mi).as_bool() {
            let wa = mi.rcWork;
            rc.left < wa.right && rc.right > wa.left && rc.top < wa.bottom && rc.bottom > wa.top
        } else {
            false
        }
    }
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

// ============================================================
// App 状态访问
// ============================================================

fn app_ptr(hwnd: HWND) -> *mut App {
    unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut App }
}

fn with_app<R>(hwnd: HWND, f: impl FnOnce(&mut App) -> R) -> Option<R> {
    let ptr = app_ptr(hwnd);
    if ptr.is_null() {
        return None;
    }
    Some(f(unsafe { &mut *ptr }))
}

fn post_ui(hwnd: HWND, f: impl FnOnce(&mut App) + 'static) {
    let boxed: Box<dyn FnOnce(&mut App)> = Box::new(f);
    let raw = Box::into_raw(Box::new(boxed)) as isize;
    let posted = unsafe { PostMessageW(Some(hwnd), WM_APP_INVOKE, WPARAM(raw as usize), LPARAM(0)) };
    if posted.is_err() {
        unsafe {
            drop(Box::from_raw(raw as *mut Box<dyn FnOnce(&mut App)>));
        }
    }
}

fn run_ui_tasks(hwnd: HWND) {
    loop {
        let mut msg = MSG::default();
        let ok = unsafe { PeekMessageW(&mut msg, Some(hwnd), WM_APP_INVOKE, WM_APP_INVOKE, PM_REMOVE) };
        if !ok.as_bool() {
            break;
        }
        let raw = msg.wParam.0 as *mut Box<dyn FnOnce(&mut App)>;
        let task = unsafe { Box::from_raw(raw) };
        with_app(hwnd, |app| task(app));
    }
}

// ============================================================
// window_proc
// ============================================================

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_NCCALCSIZE => {
            // 无边框：客户区等于整个窗口；最大化时客户区取显示器工作区（避开任务栏）
            if wparam.0 != 0 {
                if let Some(ncp) = (lparam.0 as *mut NCCALCSIZE_PARAMS).as_mut() {
                    if IsZoomed(hwnd).as_bool() {
                        ncp.rgrc[0] = work_area_for(hwnd);
                    }
                    return LRESULT(0);
                }
            }
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        WM_NCHITTEST => {
            return host::hit_test_resize(hwnd, lparam);
        }
        WM_GETMINMAXINFO => {
            let dpi = host::dpi_of(hwnd);
            if let Some(mm) = (lparam.0 as *mut MINMAXINFO).as_mut() {
                mm.ptMinTrackSize.x = host::scale(560, dpi);
                mm.ptMinTrackSize.y = host::scale(420, dpi);
            }
            return LRESULT(0);
        }
        WM_PAINT => {
            paint_titlebar(hwnd);
            return LRESULT(0);
        }
        WM_ERASEBKGND => return LRESULT(1),
        WM_SIZE => {
            let maximized = IsZoomed(hwnd).as_bool();
            with_app(hwnd, |app| {
                app.titlebar.set_maximized(maximized);
                app.layout();
                app.notify_resize();
                app.invalidate_titlebar();
            });
            return LRESULT(0);
        }
        WM_APP_INVOKE => {
            // GetMessageW 取出的这条消息本身携带一个任务指针；先执行它，再排空后续投递。
            if wparam.0 != 0 {
                let raw = wparam.0 as *mut Box<dyn FnOnce(&mut App)>;
                let task = Box::from_raw(raw);
                with_app(hwnd, |app| task(app));
            }
            run_ui_tasks(hwnd);
            return LRESULT(0);
        }
        WM_APP_TRAY => {
            // 托盘图标回调：lParam 的低字是鼠标消息（如 NIN_SELECT / WM_RBUTTONUP / WM_LBUTTONDBLCLK）
            let mouse_msg = (lparam.0 & 0xFFFF) as u32;
            let show_menu = match mouse_msg {
                WM_RBUTTONUP | WM_CONTEXTMENU => true,
                WM_LBUTTONUP | WM_LBUTTONDBLCLK => {
                    // 左键单击 / 双击：把窗口恢复出来
                    with_app(hwnd, |app| app.restore_from_tray());
                    false
                }
                _ if mouse_msg == NIN_SELECT => {
                    with_app(hwnd, |app| app.restore_from_tray());
                    false
                }
                _ => false,
            };
            if show_menu {
                with_app(hwnd, |app| app.show_tray_menu());
            }
            return LRESULT(0);
        }
        WM_COMMAND => {
            let cmd = (wparam.0 & 0xFFFF) as u32;
            if cmd == TRAY_CMD_SHOW {
                with_app(hwnd, |app| app.restore_from_tray());
                return LRESULT(0);
            }
            if cmd == TRAY_CMD_EXIT {
                // 托盘菜单「退出」：与关窗走同一套未保存检查，然后真正退出
                with_app(hwnd, |app| app.exit_from_tray());
                return LRESULT(0);
            }
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        WM_KEYDOWN => {
            // 键盘焦点在主窗口（标题栏 / 非客户区）时也能响应程序级快捷键
            if handle_shortcut(hwnd, wparam.0 as u32) {
                return LRESULT(0);
            }
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        WM_SETFOCUS => {
            with_app(hwnd, |app| app.focus_view());
            return LRESULT(0);
        }
        WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => {
            let x = (lparam.0 & 0xFFFF) as i16 as i32;
            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
            with_app(hwnd, |app| app.on_titlebar_mouse(msg, x, y));
            return LRESULT(0);
        }
        WM_MOUSELEAVE => {
            with_app(hwnd, |app| {
                if app.titlebar.set_hover(0) {
                    app.invalidate_titlebar();
                }
            });
            return LRESULT(0);
        }
        WM_MEASUREITEM => {
            if menu::handle_measure_item(lparam.0) {
                return LRESULT(1);
            }
            return LRESULT(0);
        }
        WM_DRAWITEM => {
            if menu::handle_draw_item(lparam.0) {
                return LRESULT(1);
            }
            return LRESULT(0);
        }
        WM_CLOSE => {
            let mut allow = false;
            with_app(hwnd, |app| {
                save_state(&state_file(&app.state_dir), app);
                if app.allow_close {
                    // 真正退出（含自动更新、托盘菜单「退出」、关窗确认后）
                    allow = true;
                } else if app.exit_requested {
                    // 托盘菜单「退出」：先确认未保存改动，确认后走真正的退出
                    if app.close_check_running {
                        allow = false;
                    } else if app.editor.is_none() {
                        app.close_for_real();
                        allow = false;
                    } else {
                        app.close_check_running = true;
                        app.check_dirty_before_close();
                        allow = false;
                    }
                } else if app.minimize_to_tray {
                    // 设置里开了「最小化到托盘」：关闭按钮只是隐藏到托盘，不退出
                    app.hide_to_tray();
                    allow = false;
                } else if app.editor.is_none() {
                    allow = true;
                } else if app.close_check_running {
                    allow = false;
                } else {
                    app.close_check_running = true;
                    app.check_dirty_before_close();
                    allow = false;
                }
            });
            if allow {
                return DefWindowProcW(hwnd, msg, wparam, lparam);
            }
            return LRESULT(0);
        }
        WM_QUERYENDSESSION => {
            // 系统关机 / 注销：不拦截，也不按「最小化到托盘」隐藏
            return LRESULT(1);
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            return LRESULT(0);
        }
        _ => return DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

// ============================================================
// 绘制标题栏
// ============================================================

fn paint_titlebar(hwnd: HWND) {
    unsafe {
        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        let client = hwnd_client_rect(hwnd);
        if let Some(app) = with_app(hwnd, |app| app as *mut App) {
            let app = &mut *app;
            if app.titlebar_visible && client.w > 0 && client.h > 0 {
                let tb_h = host::scale(TITLEBAR_HEIGHT, app.dpi());
                // 用 32 位 DIB 画整条标题栏
                let bi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: client.w,
                        biHeight: -tb_h,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
                let bmp = CreateDIBSection(Some(hdc), &bi, DIB_RGB_COLORS, &mut bits, None, 0);
                if let Ok(bmp) = bmp {
                    let mem = CreateCompatibleDC(Some(hdc));
                    let old = SelectObject(mem, bmp.into());
                    app.titlebar.paint(mem, client.w, tb_h);
                    let _ = BitBlt(hdc, 0, 0, client.w, tb_h, Some(mem), 0, 0, SRCCOPY);
                    SelectObject(mem, old);
                    let _ = DeleteObject(bmp.into());
                    let _ = DeleteDC(mem);
                }
            }
        }
        let _ = EndPaint(hwnd, &ps);
        let _ = hdc;
    }
}

// ============================================================
// App 实现
// ============================================================

impl App {
    fn dpi(&self) -> u32 {
        host::dpi_of(self.hwnd)
    }

    fn invalidate_titlebar(&self) {
        unsafe {
            let _ = InvalidateRect(Some(self.hwnd), None, false);
        }
    }

    fn layout(&mut self) {
        let rc = hwnd_client_rect(self.hwnd);
        let tb_h = if self.titlebar_visible {
            host::scale(TITLEBAR_HEIGHT, self.dpi())
        } else {
            0
        };
        let content = RECT {
            left: 0,
            top: tb_h,
            right: rc.w,
            bottom: rc.h,
        };
        if let Some(slot) = &self.wiki {
            unsafe {
                let _ = slot.controller.SetBounds(content);
            }
        }
        if let Some(slot) = &self.editor {
            unsafe {
                let _ = slot.controller.SetBounds(content);
            }
        }
    }

    fn notify_resize(&self) {
        if let Some(slot) = &self.wiki {
            unsafe {
                let _ = slot.controller.NotifyParentWindowPositionChanged();
            }
        }
        if let Some(slot) = &self.editor {
            unsafe {
                let _ = slot.controller.NotifyParentWindowPositionChanged();
            }
        }
    }

    // ---------- 标题栏交互 ----------

    fn on_titlebar_mouse(&mut self, msg: u32, x: i32, y: i32) {
        if !self.titlebar_visible {
            return;
        }
        // 标题栏随 DPI 缩放：逻辑坐标 = 物理 / scale
        let dpi = self.dpi() as i32;
        let lx = x * 96 / dpi.max(1);
        let ly = y * 96 / dpi.max(1);
        let hit = self.titlebar.hit_test(lx, ly);
        if msg == WM_MOUSEMOVE {
            unsafe {
                let mut tme = TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE,
                    hwndTrack: self.hwnd,
                    dwHoverTime: 0,
                };
                let _ = TrackMouseEvent(&mut tme);
                let cur = if hit == 0 { host::cursor_arrow() } else { host::cursor_hand() };
                SetCursor(Some(cur));
            }
            if self.titlebar.set_hover(hit) {
                self.invalidate_titlebar();
            }
            return;
        }
        if msg == WM_LBUTTONDBLCLK {
            if hit == 0 {
                self.toggle_maximize();
            }
            return;
        }
        match hit {
            1 => self.show_site_menu(),
            2 => self.on_account_clicked(),
            3 => unsafe {
                let _ = ShowWindow(self.hwnd, SW_MINIMIZE);
            },
            4 => self.toggle_maximize(),
            5 => unsafe {
                let _ = PostMessageW(Some(self.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            },
            _ => host::start_drag_move(self.hwnd),
        }
    }

    fn toggle_maximize(&self) {
        unsafe {
            if IsZoomed(self.hwnd).as_bool() {
                let _ = ShowWindow(self.hwnd, SW_RESTORE);
            } else {
                let _ = ShowWindow(self.hwnd, SW_MAXIMIZE);
            }
            let maximized = IsZoomed(self.hwnd).as_bool();
            with_app(self.hwnd, |app| {
                app.titlebar.set_maximized(maximized);
                app.layout();
                app.notify_resize();
                app.invalidate_titlebar();
            });
        }
    }

    fn toggle_fullscreen(&mut self) {
        self.fullscreen = !self.fullscreen;
        if self.fullscreen {
            let mut rc = RECT::default();
            unsafe {
                let _ = GetWindowRect(self.hwnd, &mut rc);
            }
            self.prev_fullscreen_rect = Some(rc);
            self.titlebar_visible = false;
            unsafe {
                let _ = ShowWindow(self.hwnd, SW_MAXIMIZE);
            }
        } else {
            self.titlebar_visible = true;
            if let Some(rc) = self.prev_fullscreen_rect.take() {
                unsafe {
                    let _ = ShowWindow(self.hwnd, SW_SHOW);
                    let _ = SetWindowPos(
                        self.hwnd,
                        None,
                        rc.left,
                        rc.top,
                        rc.right - rc.left,
                        rc.bottom - rc.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
            }
        }
        self.layout();
        self.invalidate_titlebar();
    }

    fn show_site_menu(&mut self) {
        let items = site_menu_items(&self.home_url, self.editor_mode);
        // items 的布局（共 8 项）：0..=4 五个站点，5/6 两个搜索，7 编辑器切换
        let mut entries: Vec<menu::MenuEntry> = Vec::new();
        let mut ids: Vec<(u32, usize)> = Vec::new();
        let mut next_id = 100u32;
        for (i, (label, _action, is_current)) in items.iter().enumerate() {
            if i == 5 || i == 7 {
                entries.push(menu::MenuEntry::Separator);
            }
            let accent = *is_current || i >= 5;
            entries.push(menu::MenuEntry::item_styled(label, next_id, true, accent));
            ids.push((next_id, i));
            next_id += 1;
        }
        let (sx, sy, _, _) = self.titlebar.site_button_screen_rect(self.hwnd);
        let cmd = menu::show_themed_menu(self.hwnd, self.theme, &entries, sx, sy);
        if let Some((_, idx)) = ids.iter().find(|(id, _)| *id == cmd) {
            let idx = *idx;
            if idx == 7 {
                self.switch_view(!self.editor_mode);
            } else {
                let url = items[idx].1.clone();
                self.navigate_wiki(&url);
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
        unsafe {
            let wurl = wide(&final_url);
            let _ = wiki.webview.Navigate(PCWSTR(wurl.as_ptr()));
        }
    }

    fn on_account_clicked(&mut self) {
        if self.editor_mode {
            self.switch_view(false);
        }
        if let Some(wiki) = &self.wiki {
            exec_script(wiki.webview.clone(), ACCOUNT_CLICK_SCRIPT, |_| {});
        }
    }

    // ---------- WebView2 初始化 ----------

    fn start_wiki(&mut self) {
        if self.wiki.is_some() {
            return;
        }
        let site_host = self.site_host.clone();
        let _ = site_host;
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
        let hwnd = self.hwnd;
        let user_data = self.state_dir.join("WebView2");
        let _ = std::fs::create_dir_all(&user_data);
        let env = match create_environment(&user_data.to_string_lossy()) {
            Ok(e) => e,
            Err(err) => {
                log::warn_detail("创建 WebView2 环境失败（维基）", &err);
                self.show_wiki_fallback(
                    "无法启动内嵌浏览器",
                    &format!(
                        "WebView2 运行时可能没有安装。\n\n请安装后重试：\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703\n\n错误信息：{}",
                        err
                    ),
                );
                return;
            }
        };
        let controller = match create_controller(&env, hwnd) {
            Ok(c) => c,
            Err(err) => {
                log::warn_detail("创建 WebView2 控制器失败（维基）", &err);
                return;
            }
        };
        let Ok(webview) = (unsafe { controller.CoreWebView2() }) else {
            log::warn("无法取得 CoreWebView2（维基）");
            return;
        };
        set_default_bg(&controller);
        configure_webview(&webview, false);
        if let Some(server) = &self.server {
            let bootstrap = wiki_bootstrap_script(server.port, &server.token);
            let _ = add_init_script(&webview, &bootstrap);
        }
        attach_wiki_events(&webview, hwnd);
        let _ = attach_accelerator(&controller, hwnd);
        self.wiki = Some(WebViewSlot { controller, webview: webview.clone() });
        self.layout();
        unsafe {
            let wurl = wide(&final_url);
            let _ = webview.Navigate(PCWSTR(wurl.as_ptr()));
        }
    }

    fn switch_view(&mut self, editor_mode: bool) {
        if editor_mode == self.editor_mode {
            return;
        }
        if editor_mode {
            self.show_editor();
        } else {
            self.editor_mode = false;
            if let Some(wiki) = &self.wiki {
                unsafe {
                    let _ = wiki.controller.SetIsVisible(true);
                }
            }
            if let Some(ed) = &self.editor {
                unsafe {
                    let _ = ed.controller.SetIsVisible(false);
                }
            }
            self.layout();
            self.focus_view();
            self.sync_title_from_wiki();
        }
    }

    fn focus_view(&self) {
        let slot = if self.editor_mode { &self.editor } else { &self.wiki };
        if let Some(s) = slot {
            unsafe {
                let _ = s.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        }
    }

    fn show_editor(&mut self) {
        self.titlebar.set_title("编辑器");
        self.invalidate_titlebar();
        if self.editor.is_some() {
            self.editor_mode = true;
            if let Some(wiki) = &self.wiki {
                unsafe {
                    let _ = wiki.controller.SetIsVisible(false);
                }
            }
            if let Some(ed) = &self.editor {
                unsafe {
                    let _ = ed.controller.SetIsVisible(true);
                }
            }
            self.layout();
            self.focus_view();
            self.sync_session_to_editor();
            self.push_theme_to_editor();
            if let Some(ed) = &self.editor {
                exec_script(ed.webview.clone(), "window.__fwReloadSession && window.__fwReloadSession();", |_| {});
            }
            return;
        }
        let Some(server) = self.server.clone() else {
            self.show_editor_failure("本地服务无法启动。端口可能被安全软件拦截，或系统资源不足。");
            return;
        };
        let hwnd = self.hwnd;
        let user_data = self.state_dir.join("WebView2Editor");
        let _ = std::fs::create_dir_all(&user_data);
        let env = match create_environment(&user_data.to_string_lossy()) {
            Ok(e) => e,
            Err(err) => {
                self.show_editor_failure(&format!("WebView2 运行时初始化失败：{}", err));
                return;
            }
        };
        let controller = match create_controller(&env, hwnd) {
            Ok(c) => c,
            Err(err) => {
                self.show_editor_failure(&format!("WebView2 控制器创建失败：{}", err));
                return;
            }
        };
        let Ok(webview) = (unsafe { controller.CoreWebView2() }) else {
            self.show_editor_failure("无法取得 CoreWebView2");
            return;
        };
        set_default_bg(&controller);
        configure_webview(&webview, true);
        attach_editor_events(&webview, hwnd);
        let _ = attach_accelerator(&controller, hwnd);
        let bootstrap = editor_bootstrap_script(&server.token);
        let _ = add_init_script(&webview, &bootstrap);

        self.editor_mode = true;
        self.editor = Some(WebViewSlot { controller, webview: webview.clone() });
        if let Some(wiki) = &self.wiki {
            unsafe {
                let _ = wiki.controller.SetIsVisible(false);
            }
        }
        self.layout();
        self.focus_view();
        let url = format!("http://127.0.0.1:{}/__editor/", server.port);
        unsafe {
            let wurl = wide(&url);
            let _ = webview.Navigate(PCWSTR(wurl.as_ptr()));
        }
        self.sync_session_to_editor();
        self.push_theme_to_editor();
    }

    fn show_editor_failure(&mut self, message: &str) {
        log::warn(message);
        if let Some(ed) = &self.editor {
            let url = match &self.server {
                Some(s) => format!("http://127.0.0.1:{}/__editor/", s.port),
                None => String::new(),
            };
            let html = fallback_html(
                "编辑器启动失败",
                &format!(
                    "没能启动编辑器。\n\n错误信息：{}\n\n可以点「维基」继续阅读，稍后再试编辑器。",
                    message
                ),
                &url,
            );
            unsafe {
                let whtml = wide(&html);
                let _ = ed.webview.NavigateToString(PCWSTR(whtml.as_ptr()));
            }
            return;
        }
        unsafe {
            let wcaption = wide("编辑器启动失败");
            let wmsg = wide(message);
            MessageBoxW(
                Some(self.hwnd),
                PCWSTR(wmsg.as_ptr()),
                PCWSTR(wcaption.as_ptr()),
                MB_OK | MB_ICONWARNING,
            );
        }
    }

    fn show_wiki_fallback(&self, title: &str, message: &str) {
        let Some(wiki) = &self.wiki else { return };
        let html = fallback_html(title, message, &self.home_url);
        unsafe {
            let whtml = wide(&html);
            let _ = wiki.webview.NavigateToString(PCWSTR(whtml.as_ptr()));
        }
    }

    // ---------- 同步：主题 / 标题 / 账户 / 会话 ----------

    fn sync_title_from_wiki(&self) {
        let Some(wiki) = &self.wiki else { return };
        let hwnd = self.hwnd;
        exec_script_result(wiki.webview.clone(), THEME_PROBE_SCRIPT, move |json| {
            post_ui(hwnd, move |app| app.apply_wiki_probe(&json));
        });
    }

    fn apply_wiki_probe(&mut self, raw: &str) {
        let Ok(Some(text)) = serde_json::from_str::<Option<String>>(raw) else { return };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return };
        if let Some(title) = v.get("title").and_then(|t| t.as_str()) {
            // 编辑器视图下标题栏固定显示「编辑器」；切回维基时会重新同步
            if !title.trim().is_empty() {
                self.titlebar.set_title(title);
            }
        }
        self.invalidate_titlebar();
        let logged_in = v.get("loggedIn").and_then(|b| b.as_bool()).unwrap_or(false);
        let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();
        let avatar_url = v.get("avatar").and_then(|a| a.as_str()).unwrap_or("").to_string();

        if let Some(theme_v) = v.get("theme").and_then(|t| t.as_object()) {
            let bg = theme_v.get("bg").and_then(|s| s.as_str()).and_then(parse_color);
            let text_c = theme_v.get("text").and_then(|s| s.as_str()).and_then(parse_color);
            let border = theme_v.get("border").and_then(|s| s.as_str()).and_then(parse_color);
            if let (Some(bg), Some(text_c)) = (bg, text_c) {
                let new_theme = UiTheme::from(bg, text_c, border);
                self.theme = new_theme;
                self.titlebar.set_theme(new_theme);
                self.on_theme_changed();
            }
        }

        let avatar_img: Option<AvatarImage> = if avatar_url.starts_with("data:image/") {
            decode_data_uri(&avatar_url)
        } else {
            None
        };
        if logged_in != self.last_logged_in || name != self.last_account_name {
            self.last_logged_in = logged_in;
            self.last_account_name = name.clone();
            log::info(&format!(
                "标题栏账户同步：loggedIn={} name={} avatar={}",
                logged_in,
                if name.is_empty() { "(空)" } else { &name },
                if avatar_img.is_some() { "已加载" } else { "(无)" }
            ));
        }
        self.titlebar.set_account(logged_in, &name, avatar_img);
        self.invalidate_titlebar();

        if logged_in && !avatar_url.is_empty() && !avatar_url.starts_with("data:image/") && !self.avatar_poll_running {
            self.avatar_poll_running = true;
            if let Some(wiki) = &self.wiki {
                let wv = wiki.webview.clone();
                exec_script(wv.clone(), AVATAR_START_SCRIPT, |_| {});
                let hwnd = self.hwnd;
                let hwnd = SendHwnd(hwnd);
                std::thread::spawn(move || {
                    for i in 0..40u32 {
                        std::thread::sleep(Duration::from_millis(100));
                        post_ui(hwnd.raw(), move |app| {
                            if let Some(w) = app.wiki.as_ref() {
                                let id = w.webview.clone();
                                let h = app.hwnd;
                                exec_script_result(id, AVATAR_POLL_SCRIPT, move |json| {
                                    post_ui(h, move |app| app.on_avatar_poll(&json, i));
                                });
                            }
                        });
                    }
                });
            }
        }
    }

    fn on_avatar_poll(&mut self, raw: &str, iter: u32) {
        let Ok(Some(inner)) = serde_json::from_str::<Option<String>>(raw) else { return };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&inner) else {
            self.avatar_poll_running = false;
            return;
        };
        let state = v.get("state").and_then(|s| s.as_str()).unwrap_or("none");
        let data = v.get("data").and_then(|s| s.as_str()).unwrap_or("");
        match state {
            "ok" => {
                if let Some(img) = decode_data_uri(data) {
                    let desc = format!("{}×{}", img.width, img.height);
                    if desc != self.last_avatar_desc {
                        self.last_avatar_desc = desc;
                        log::info(&format!("头像已解码：{}", self.last_avatar_desc));
                    }
                    let (logged_in, name) = (self.last_logged_in, self.last_account_name.clone());
                    self.titlebar.set_account(logged_in, &name, Some(img));
                    self.invalidate_titlebar();
                }
                self.avatar_poll_running = false;
            }
            "err" => {
                log::warn(&format!("读取头像出错：{}", data));
                self.avatar_poll_running = false;
            }
            "none" => {
                let diag = v.get("diag").and_then(|s| s.as_str()).unwrap_or("");
                if diag == "no-currentUser" || diag == "roles=yes" {
                    self.avatar_poll_running = false;
                } else if iter >= 39 {
                    self.avatar_poll_running = false;
                }
            }
            _ if iter >= 39 => self.avatar_poll_running = false,
            _ => {}
        }
    }

    fn push_theme_to_editor(&mut self) {
        let Some(ed) = &self.editor else { return };
        let payload = theme_payload(&self.theme);
        // 编辑器页面就绪后会通过 fw:need-theme 主动索要主题，此时无条件推送
        // （即使与上次载荷相同，页面也可能刚重建）。由维基主题变化触发的推送才去重。
        log::info(&format!("推送主题到编辑器：{}", payload));
        self.last_pushed_theme = payload.clone();
        exec_script(
            ed.webview.clone(),
            &format!("window.__fwApplyHostTheme && window.__fwApplyHostTheme({});", payload),
            |_| {},
        );
    }

    fn on_theme_changed(&mut self) {
        let payload = theme_payload(&self.theme);
        if payload != self.last_pushed_theme {
            self.push_theme_to_editor();
        }
    }

    fn sync_session_to_editor(&mut self) {
        let Some(server) = self.server.clone() else { return };
        let Some(wiki) = &self.wiki else { return };
        let Ok(core2) = wiki.webview.cast::<ICoreWebView2_2>() else { return };
        let Ok(cookie_manager) = (unsafe { core2.CookieManager() }) else { return };
        let site_host = self.site_host.to_ascii_lowercase();
        let home = self.home_url.clone();
        unsafe {
            let wurl = wide(&home);
            let _ = cookie_manager.GetCookies(
                PCWSTR(wurl.as_ptr()),
                &GetCookiesCompletedHandler::create(Box::new(move |_hr, cookies| {
                    if let Some(list) = cookies {
                        let mut pairs: Vec<(String, String)> = Vec::new();
                        let mut count = 0u32;
                        let _ = list.Count(&mut count);
                        for i in 0..count {
                            if let Ok(cookie) = list.GetValueAtIndex(i) {
                                let domain = pwstr_of(|p| cookie.Domain(p)).to_ascii_lowercase();
                                if !domain.ends_with(&site_host) {
                                    continue;
                                }
                                let name = pwstr_of(|p| cookie.Name(p));
                                let value = pwstr_of(|p| cookie.Value(p));
                                pairs.push((name, value));
                            }
                        }
                        server.set_session_cookies(pairs);
                    }
                    Ok(())
                })),
            );
        }
    }

    fn site_auth(&mut self, mode: &'static str) {
        if self.site_auth_waiting {
            return;
        }
        let Some(_server) = self.server.clone() else { return };
        if self.wiki.is_none() {
            log::warn("站点视图还没就绪，无法弹出登录框");
            return;
        }
        self.site_auth_waiting = true;
        self.switch_view(false);
        let token = random_hex();
        let script = open_site_auth_script(&token, mode);
        let hwnd = self.hwnd;
        if let Some(wiki) = &self.wiki {
            exec_script(wiki.webview.clone(), &script, |_| {});
        }
        log::info(&format!("请站点弹出登录框（{}）", mode));
        // 10 分钟兜底：解除等待标记并作废这一轮监听
        let hwnd = SendHwnd(hwnd);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(600));
            post_ui(hwnd.raw(), |app| {
                if app.site_auth_waiting {
                    app.site_auth_waiting = false;
                    if let Some(wiki) = &app.wiki {
                        exec_script(wiki.webview.clone(), AUTH_CLEANUP_SCRIPT, |_| {});
                    }
                }
            });
        });
    }

    fn site_logout(&mut self) {
        self.switch_view(false);
        if let Some(wiki) = &self.wiki {
            exec_script(wiki.webview.clone(), SITE_LOGOUT_SCRIPT, |_| {});
        }
        if let Some(server) = &self.server {
            server.clear_session_cookies();
        }
    }

    fn on_site_auth_done(&mut self) {
        self.site_auth_waiting = false;
        self.sync_session_to_editor();
        if self.editor.is_some() {
            self.switch_view(true);
            if let Some(ed) = &self.editor {
                exec_script(ed.webview.clone(), "window.__fwReloadSession && window.__fwReloadSession();", |_| {});
            }
        }
    }

    // ---------- 关窗检查 ----------

    fn check_dirty_before_close(&mut self) {
        let Some(ed) = &self.editor else {
            self.close_for_real();
            return;
        };
        let hwnd = self.hwnd;
        exec_script_result(ed.webview.clone(), DIRTY_COUNT_SCRIPT, move |raw| {
            let text = raw.trim().trim_matches('"').to_string();
            post_ui(hwnd, move |app| {
                let dirty: i64 = if text == "unknown" || text.is_empty() {
                    log::warn("无法读取编辑器未保存状态（__fwHostState 不可用），按无改动处理");
                    0
                } else {
                    text.parse().unwrap_or(0)
                };
                if dirty > 0 {
                    let msg = format!(
                        "还有 {} 个文件没有保存到云端。\n\n确定要退出吗？未保存的改动会丢失。",
                        dirty
                    );
                    let answer = unsafe {
                        let wmsg = wide(&msg);
                        let wcaption = wide("退出 Face's World");
                        MessageBoxW(
                            Some(app.hwnd),
                            PCWSTR(wmsg.as_ptr()),
                            PCWSTR(wcaption.as_ptr()),
                            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
                        )
                    };
                    if answer != IDYES {
                        app.close_check_running = false;
                        app.exit_requested = false;
                        return;
                    }
                }
                app.close_for_real();
            });
        });
    }

    fn close_for_real(&mut self) {
        self.allow_close = true;
        self.close_check_running = false;
        self.exit_requested = false;
        unsafe {
            let _ = PostMessageW(Some(self.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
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
        let hwnd = self.hwnd;
        exec_script_result(ed.webview.clone(), DIRTY_COUNT_SCRIPT, move |raw| {
            let text = raw.trim().trim_matches('"').to_string();
            post_ui(hwnd, move |app| {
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

    /// 真正执行安装：启动平台安装器后退出当前进程。
    fn install_pending_update_now(&mut self) {
        let Some(ready) = self.pending_update.take() else { return };
        update::mark_install_started(&self.state_dir, &ready);
        #[cfg(target_os = "windows")]
        {
            match update::launch_installer(&ready.path) {
                Ok(()) => {
                    log::info(&format!("自动更新：已启动安装程序 {}，当前进程退出", ready.asset_name));
                    // 保存窗口状态后退出，让安装器接管并重启新版
                    save_state(&state_file(&self.state_dir), self);
                    unsafe {
                        let _ = PostQuitMessage(0);
                    }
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

    // ---------- 托盘 / 应用设置 ----------

    fn tray_data(&self) -> NOTIFYICONDATAW {
        let mut nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: self.hwnd,
            uID: TRAY_ICON_ID,
            ..Default::default()
        };
        let tip: Vec<u16> = "Face's World 维基".encode_utf16().take(127).collect();
        nid.szTip[..tip.len()].copy_from_slice(&tip);
        nid
    }

    /// 在系统托盘添加图标（幂等：已添加则只更新提示文字）。
    fn add_tray_icon(&mut self) {
        if self.tray_added {
            return;
        }
        let mut nid = self.tray_data();
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        nid.uCallbackMessage = WM_APP_TRAY;
        if let Some(icon) = &self.tray_icon {
            nid.hIcon = HICON(icon.0 as *mut core::ffi::c_void);
        }
        let ok = unsafe { Shell_NotifyIconW(NIM_ADD, &nid) };
        if ok.as_bool() {
            self.tray_added = true;
        } else {
            log::warn("添加托盘图标失败（忽略）：Explorer 托盘可能尚未就绪");
        }
    }

    fn remove_tray_icon(&mut self) {
        if !self.tray_added {
            return;
        }
        let nid = self.tray_data();
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
        }
        self.tray_added = false;
    }

    /// 应用设置保存后的回调（在 UI 线程执行）：更新托盘最小化行为、同步开机自启。
    fn apply_app_settings(&mut self, next: &update::AppSettings) {
        let want_tray = next.minimize_to_tray;
        if want_tray != self.minimize_to_tray {
            self.minimize_to_tray = want_tray;
            if want_tray {
                self.add_tray_icon();
                log::info("应用设置：已开启最小化到托盘（关闭窗口时隐藏到托盘，不退出）");
            } else {
                log::info("应用设置：已关闭最小化到托盘");
            }
        }
        // 开机自启：只在设置发生变化时重写系统登记（启动时已同步过）
        let prev = self.startup_auto_start;
        if next.auto_start != prev {
            match autostart::apply(next.auto_start) {
                Ok(()) => log::info(&format!("应用设置：开机自启 = {}", next.auto_start)),
                Err(e) => log::warn(&format!("应用设置：写入开机自启失败（忽略）：{}", e)),
            }
            self.startup_auto_start = next.auto_start;
        }
    }

    /// 隐藏到托盘：移除任务栏按钮，保留 WebView 与本地服务在后台运行。
    fn hide_to_tray(&mut self) {
        self.add_tray_icon();
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_HIDE);
        }
        log::info("最小化到托盘：窗口已隐藏，左键托盘图标恢复");
        // 首次隐藏时给一次气泡提示，避免用户以为程序已经退出
        if !self.tray_hint_shown && self.tray_added {
            self.tray_hint_shown = true;
            let mut nid = self.tray_data();
            nid.uFlags = NIF_INFO;
            nid.dwInfoFlags = NIIF_INFO;
            let title: Vec<u16> = "Face's World 仍在后台运行".encode_utf16().collect();
            let info: Vec<u16> = "已最小化到托盘。左键单击托盘图标恢复窗口，右键菜单可退出。".encode_utf16().collect();
            let tl = title.len().min(nid.szInfoTitle.len() - 1);
            let il = info.len().min(nid.szInfo.len() - 1);
            nid.szInfoTitle[..tl].copy_from_slice(&title[..tl]);
            nid.szInfo[..il].copy_from_slice(&info[..il]);
            unsafe {
                let _ = Shell_NotifyIconW(NIM_MODIFY, &nid);
            }
        }
    }

    /// 从托盘恢复窗口（也用于第二个实例请求激活已有窗口）。
    fn restore_from_tray(&mut self) {
        unsafe {
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            if IsIconic(self.hwnd).as_bool() {
                let _ = ShowWindow(self.hwnd, SW_RESTORE);
            } else {
                let _ = ShowWindow(self.hwnd, SW_SHOW);
            }
            let _ = SetForegroundWindow(self.hwnd);
        }
        self.layout();
        self.notify_resize();
        self.invalidate_titlebar();
    }

    /// 托盘右键菜单：恢复窗口 / 退出。菜单在光标位置弹出（会被 WM_COMMAND 处理）。
    fn show_tray_menu(&mut self) {
        let entries = vec![
            menu::MenuEntry::item_styled("显示 Face's World", TRAY_CMD_SHOW, true, true),
            menu::MenuEntry::Separator,
            menu::MenuEntry::item_styled("退出", TRAY_CMD_EXIT, true, false),
        ];
        let mut pt = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut pt);
        }
        let cmd = menu::show_themed_menu(self.hwnd, self.theme, &entries, pt.x, pt.y);
        match cmd {
            TRAY_CMD_SHOW => self.restore_from_tray(),
            TRAY_CMD_EXIT => self.exit_from_tray(),
            _ => {}
        }
    }

    /// 托盘菜单「退出」：走与关窗相同的未保存检查，然后真正退出（不受托盘最小化影响）。
    fn exit_from_tray(&mut self) {
        self.allow_close = false;
        self.exit_requested = true;
        self.close_check_running = false;
        self.restore_from_tray();
        if self.editor.is_none() {
            self.close_for_real();
        } else {
            // 经 WM_CLOSE 进入 exit_requested 分支，复用同一套未保存确认
            unsafe {
                let _ = PostMessageW(Some(self.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }
}

// ============================================================
// WebView2 辅助
// ============================================================

fn set_default_bg(controller: &ICoreWebView2Controller) {
    if let Ok(c2) = controller.cast::<ICoreWebView2Controller2>() {
        unsafe {
            let _ = c2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 255, R: 20, G: 20, B: 20 });
        }
    }
}

fn create_environment(user_data_dir: &str) -> Result<ICoreWebView2Environment, String> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<ICoreWebView2Environment, windows::core::Error>>();
    let options: ICoreWebView2EnvironmentOptions = CoreWebView2EnvironmentOptions::default().into();
    let wdata = wide(user_data_dir);
    let r = CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            CreateCoreWebView2EnvironmentWithOptions(
                PCWSTR::null(),
                PCWSTR(wdata.as_ptr()),
                &options,
                &handler,
            )
            .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |error_code, environment| {
            let result = match environment {
                Some(env) if error_code.is_ok() => Ok(env),
                _ => Err(error_code.err().unwrap_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))),
            };
            let _ = tx.send(result);
            Ok(())
        }),
    );
    if let Err(e) = r {
        return Err(format!("CreateCoreWebView2EnvironmentWithOptions: {:?}", e));
    }
    rx.recv()
        .map_err(|_| "创建 WebView2 环境失败".to_string())?
        .map_err(|e| format!("{:?}", e))
}

fn create_controller(env: &ICoreWebView2Environment, hwnd: HWND) -> Result<ICoreWebView2Controller, String> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<ICoreWebView2Controller, windows::core::Error>>();
    let env = env.clone();
    let r = CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            env.CreateCoreWebView2Controller(hwnd, &handler)
                .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |error_code, ctrl| {
            let result = match ctrl {
                Some(c) if error_code.is_ok() => Ok(c),
                _ => Err(error_code.err().unwrap_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))),
            };
            let _ = tx.send(result);
            Ok(())
        }),
    );
    if let Err(e) = r {
        return Err(format!("CreateCoreWebView2Controller: {:?}", e));
    }
    rx.recv()
        .map_err(|_| "创建 WebView2 控制器失败".to_string())?
        .map_err(|e| format!("{:?}", e))
}

fn configure_webview(webview: &ICoreWebView2, is_editor: bool) {
    unsafe {
        if let Ok(settings) = webview.Settings() {
            let _ = settings.SetAreDefaultContextMenusEnabled(false);
            let _ = settings.SetIsStatusBarEnabled(false);
            let _ = settings.SetAreDevToolsEnabled(is_editor);
            let _ = settings.SetIsZoomControlEnabled(true);
            if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                let _ = s3.SetAreBrowserAcceleratorKeysEnabled(true);
            }
            if let Ok(s4) = settings.cast::<ICoreWebView2Settings4>() {
                let _ = s4.SetIsGeneralAutofillEnabled(false);
                let _ = s4.SetIsPasswordAutosaveEnabled(false);
            }
            if let Ok(s5) = settings.cast::<ICoreWebView2Settings5>() {
                let _ = s5.SetIsPinchZoomEnabled(true);
            }
            if let Ok(s6) = settings.cast::<ICoreWebView2Settings6>() {
                let _ = s6.SetIsSwipeNavigationEnabled(false);
            }
        }
    }
}

fn add_init_script(webview: &ICoreWebView2, script: &str) -> Result<(), String> {
    let wjs = wide(script);
    unsafe {
        webview.AddScriptToExecuteOnDocumentCreated(
            PCWSTR(wjs.as_ptr()),
            &AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(move |hr, _id| {
                if let Err(e) = hr {
                    log::warn_detail("注入脚本失败", &format!("{:?}", e));
                }
                Ok(())
            })),
        )
        .map_err(|e| format!("{:?}", e))
    }
}

fn exec_script(webview: ICoreWebView2, script: &str, on_done: impl FnOnce(String) + 'static) {
    exec_script_result(webview, script, on_done);
}

fn exec_script_result(webview: ICoreWebView2, script: &str, on_done: impl FnOnce(String) + 'static) {
    let wjs = wide(script);
    unsafe {
        let r = webview.ExecuteScript(
            PCWSTR(wjs.as_ptr()),
            &ExecuteScriptCompletedHandler::create(Box::new(move |_hr, result| {
                on_done(result);
                Ok(())
            })),
        );
        if let Err(e) = r {
            log::warn_detail("[exec] ExecuteScript call failed", &format!("{:?}", e));
        }
    }
}

fn pwstr_of(f: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut p = PWSTR::null();
    unsafe {
        if f(&mut p).is_ok() && !p.0.is_null() {
            let s = p.to_string().unwrap_or_default();
            CoTaskMemFree(Some(p.0 as *const _));
            s
        } else {
            String::new()
        }
    }
}

fn random_hex() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn handle_shortcut(hwnd: HWND, vk: u32) -> bool {
    let ctrl = unsafe { (GetKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0 };
    let f11 = vk == VK_F11.0 as u32;
    let home = vk == VK_HOME.0 as u32;
    let e = vk == VK_E.0 as u32;
    if f11 {
        with_app(hwnd, |app| app.toggle_fullscreen());
        return true;
    }
    if ctrl && home {
        with_app(hwnd, |app| {
            if !app.editor_mode {
                app.navigate_wiki(&app.home_url.clone());
            }
        });
        return true;
    }
    if ctrl && e {
        with_app(hwnd, |app| app.switch_view(!app.editor_mode));
        return true;
    }
    if ctrl && vk == 0x52 {
        with_app(hwnd, |app| {
            let slot = if app.editor_mode { &app.editor } else { &app.wiki };
            if let Some(s) = slot {
                unsafe {
                    let _ = s.webview.Reload();
                }
            }
        });
        return true;
    }
    false
}

fn attach_wiki_events(webview: &ICoreWebView2, hwnd: HWND) {
    unsafe {
        let mut token = 0i64;
        let _ = webview.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    let raw = pwstr_of(|p| args.WebMessageAsJson(p));
                    match handle_wiki_message(&raw) {
                        WikiMessage::Probe | WikiMessage::Account => {
                            post_ui(hwnd, |app| app.sync_title_from_wiki());
                        }
                        WikiMessage::SiteAuthDone => {
                            post_ui(hwnd, |app| app.on_site_auth_done());
                        }
                        WikiMessage::Ignored => {}
                    }
                }
                Ok(())
            })),
            &mut token,
        );

        let mut token = 0i64;
        let _ = webview.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |sender, args| {
                if let (Some(webview), Some(args)) = (sender, args) {
                    let _ = args.SetHandled(true);
                    let uri = pwstr_of(|p| args.Uri(p));
                    let site_host = with_app(hwnd, |app| app.site_host.clone()).unwrap_or_default();
                    if is_site_url(&uri, &site_host) {
                        let wurl = wide(&uri);
                        let _ = webview.Navigate(PCWSTR(wurl.as_ptr()));
                    } else {
                        host::open_external(&uri);
                    }
                }
                Ok(())
            })),
            &mut token,
        );

        let mut token = 0i64;
        let _ = webview.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_sender, args| {
                let mut ok = false;
                if let Some(args) = args {
                    let mut b = BOOL(0);
                    let _ = args.IsSuccess(&mut b);
                    ok = b.as_bool();
                }
                if !ok {
                    with_app(hwnd, |app| {
                        let home = app.home_url.clone();
                        app.show_wiki_fallback(
                            "页面加载失败",
                            &format!(
                                "没能连接到 Face's World 维基。\n\n可能是网络问题，或者站点正在维护。\n\n地址：{}",
                                home
                            ),
                        );
                    });
                    return Ok(());
                }
                with_app(hwnd, |app| {
                    if let Some(wiki) = &app.wiki {
                        exec_script(wiki.webview.clone(), &app_styles_script(), |_| {});
                        exec_script(wiki.webview.clone(), THEME_WATCHER_SCRIPT, |_| {});
                        exec_script(wiki.webview.clone(), ACCOUNT_WATCHER_SCRIPT, |_| {});
                    }
                    app.sync_session_to_editor();
                    app.sync_title_from_wiki();
                });
                Ok(())
            })),
            &mut token,
        );

        if let Ok(webview4) = webview.cast::<ICoreWebView2_4>() {
            let mut token = 0i64;
            let _ = webview4.add_DownloadStarting(
                &DownloadStartingEventHandler::create(Box::new(move |_sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    let Ok(op) = args.DownloadOperation() else { return Ok(()) };
                    let uri = pwstr_of(|p| op.Uri(p));
                    let result_path = pwstr_of(|p| args.ResultFilePath(p));
                    let file_name = if result_path.trim().is_empty() {
                        guess_pack_name(&uri)
                    } else {
                        std::path::Path::new(&result_path)
                            .file_name()
                            .map(|s| s.to_string_lossy().into_owned())
                            .unwrap_or_else(|| guess_pack_name(&uri))
                    };
                    if !is_pack_file(&file_name) && !is_pack_file(&uri) {
                        return Ok(());
                    }
                    let Some((site_host, packs_dir)) = with_app(hwnd, |app| {
                        (app.site_host.clone(), app._packs.packs_dir.clone())
                    }) else {
                        return Ok(());
                    };
                    if !is_site_url(&uri, &site_host) {
                        log::info(&format!("站外 zip，不自动安装：{}", uri));
                        return Ok(());
                    }
                    let name = sanitize_file_name(&file_name);
                    if !confirm_install_pack(hwnd, &name) {
                        return Ok(());
                    }
                    let target = if std::fs::create_dir_all(&packs_dir).is_ok() {
                        unique_pack_path(&packs_dir, &name)
                    } else {
                        return Ok(());
                    };
                    let _ = args.SetHandled(true);
                    let wtarget = wide(&target.to_string_lossy());
                    let _ = args.SetResultFilePath(PCWSTR(wtarget.as_ptr()));
                    install_pack_download_op(&op, hwnd);
                    Ok(())
                })),
                &mut token,
            );
        }

        if let Ok(webview11) = webview.cast::<ICoreWebView2_11>() {
            let mut token = 0i64;
            let _ = webview11.add_ContextMenuRequested(
                &ContextMenuRequestedEventHandler::create(Box::new(move |sender, args| {
                    let (Some(webview), Some(args)) = (sender, args) else { return Ok(()) };
                    show_context_menu(hwnd, &webview, &args);
                    Ok(())
                })),
                &mut token,
            );
        }
    }
}

fn attach_editor_events(webview: &ICoreWebView2, hwnd: HWND) {
    unsafe {
        let mut token = 0i64;
        let _ = webview.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    let raw = pwstr_of(|p| args.WebMessageAsJson(p));
                    match handle_editor_message(&raw) {
                        EditorMessage::NeedTheme => {
                            post_ui(hwnd, |app| app.push_theme_to_editor());
                        }
                        EditorMessage::OpenSiteAuth(mode) => {
                            post_ui(hwnd, move |app| app.site_auth(mode));
                        }
                        EditorMessage::SiteLogout => {
                            post_ui(hwnd, |app| app.site_logout());
                        }
                        EditorMessage::Saved => {
                            post_ui(hwnd, |app| app.on_editor_saved());
                        }
                        EditorMessage::Ignored => {}
                    }
                }
                Ok(())
            })),
            &mut token,
        );
        let mut token = 0i64;
        let _ = webview.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    let _ = args.SetHandled(true);
                    let uri = pwstr_of(|p| args.Uri(p));
                    host::open_external(&uri);
                }
                Ok(())
            })),
            &mut token,
        );
    }
}

fn attach_accelerator(webview: &ICoreWebView2Controller, hwnd: HWND) -> windows::core::Result<()> {
    let mut token = 0i64;
    unsafe {
        webview.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    let mut vk = 0u32;
                    let _ = args.VirtualKey(&mut vk);
                    let vk = vk & 0xFF;
                    if handle_shortcut(hwnd, vk) {
                        let _ = args.SetHandled(true);
                    }
                }
                Ok(())
            })),
            &mut token,
        )
    }
}

fn install_pack_download_op(op: &ICoreWebView2DownloadOperation, hwnd: HWND) {
    let mut token = 0i64;
    unsafe {
        let _ = op.add_StateChanged(
            &StateChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(op) = sender {
                    let mut state = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
                    let _ = op.State(&mut state);
                    if state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
                        with_app(hwnd, |app| {
                            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| app._packs.reload()));
                            log::info(&format!("资源包下载完成，已重新扫描（共 {} 个）", app._packs.count()));
                            if let Some(ed) = &app.editor {
                                exec_script(
                                    ed.webview.clone(),
                                    "window.__fwReloadPacks && window.__fwReloadPacks();",
                                    |_| {},
                                );
                            }
                        });
                    }
                }
                Ok(())
            })),
            &mut token,
        );
    }
}

fn show_context_menu(hwnd: HWND, webview: &ICoreWebView2, args: &ICoreWebView2ContextMenuRequestedEventArgs) {
    unsafe {
        let mut target_kind = 0;
        let mut source_uri = String::new();
        let mut has_selection = false;
        if let Ok(target) = args.ContextMenuTarget() {
            let mut kind = COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_PAGE;
            let _ = target.Kind(&mut kind);
            target_kind = kind.0;
            let mut sel = BOOL(0);
            let _ = target.HasSelection(&mut sel);
            has_selection = sel.as_bool();
            if kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE {
                source_uri = pwstr_of(|p| target.SourceUri(p));
            }
        }
        let mut entries: Vec<menu::MenuEntry> = Vec::new();
        let mut actions: Vec<(u32, ContextAction)> = Vec::new();
        let mut next_id = 1u32;
        let mut add = |entries: &mut Vec<menu::MenuEntry>, actions: &mut Vec<(u32, ContextAction)>, label: &str, action: ContextAction, enabled: bool| {
            entries.push(menu::MenuEntry::item_styled(label, next_id, enabled, true));
            actions.push((next_id, action));
            next_id += 1;
        };
        add(&mut entries, &mut actions, "复制", ContextAction::Script("try{document.execCommand('copy')}catch(e){}"), has_selection);
        add(&mut entries, &mut actions, "粘贴", ContextAction::Script("try{document.execCommand('paste')}catch(e){}"), true);
        add(&mut entries, &mut actions, "全选", ContextAction::Script("try{document.execCommand('selectAll')}catch(e){}"), true);
        if target_kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE.0 && !source_uri.is_empty() {
            entries.push(menu::MenuEntry::Separator);
            add(&mut entries, &mut actions, "复制图片地址", ContextAction::Clipboard(source_uri.clone()), true);
            add(&mut entries, &mut actions, "在浏览器中打开图片", ContextAction::External(source_uri.clone()), true);
        }
        entries.push(menu::MenuEntry::Separator);
        add(&mut entries, &mut actions, "刷新", ContextAction::Reload, true);
        let editor_mode = with_app(hwnd, |app| app.editor_mode).unwrap_or(false);
        if !editor_mode {
            add(&mut entries, &mut actions, "回到首页", ContextAction::Home, true);
        }
        let mut pt = windows::Win32::Foundation::POINT::default();
        let _ = args.Location(&mut pt);
        let _ = ClientToScreen(hwnd, &mut pt);
        let theme = with_app(hwnd, |app| app.theme).unwrap_or(UiTheme::DARK);
        let cmd = menu::show_themed_menu(hwnd, theme, &entries, pt.x, pt.y);
        if let Some((_, action)) = actions.iter().find(|(id, _)| *id == cmd) {
            match action {
                ContextAction::Script(js) => exec_script(webview.clone(), js, |_| {}),
                ContextAction::Clipboard(text) => {
                    let _ = OpenClipboard(Some(hwnd));
                    let _ = EmptyClipboard();
                    let wide_text = wide(text);
                    let bytes = wide_text.len() * 2;
                    if let Ok(mem) = windows::Win32::System::Memory::GlobalAlloc(
                        windows::Win32::System::Memory::GMEM_MOVEABLE,
                        bytes,
                    ) {
                        let ptr = windows::Win32::System::Memory::GlobalLock(mem) as *mut u16;
                        if !ptr.is_null() {
                            std::ptr::copy_nonoverlapping(wide_text.as_ptr(), ptr, wide_text.len());
                            let _ = windows::Win32::System::Memory::GlobalUnlock(mem);
                            let _ = SetClipboardData(
                                windows::Win32::System::Ole::CF_UNICODETEXT.0 as u32,
                                Some(windows::Win32::Foundation::HANDLE(mem.0)),
                            );
                        }
                    }
                    let _ = CloseClipboard();
                }
                ContextAction::External(url) => host::open_external(url),
                ContextAction::Reload => {
                    let _ = webview.Reload();
                }
                ContextAction::Home => {
                    with_app(hwnd, |app| app.navigate_wiki(&app.home_url.clone()));
                }
            }
        }
        let _ = args.SetHandled(true);
    }
}

enum ContextAction {
    Script(&'static str),
    Clipboard(String),
    External(String),
    Reload,
    Home,
}

fn confirm_install_pack(hwnd: HWND, name: &str) -> bool {
    let msg = format!(
        "即将把 {} 安装为资源包。\n\n资源包会在加载时执行其中的脚本，可以读取你在本站的登录状态。\n只安装你信任来源的资源包。\n\n要安装吗？",
        name
    );
    unsafe {
        let wmsg = wide(&msg);
        let wcaption = wide("安装资源包");
        let r = MessageBoxW(
            Some(hwnd),
            PCWSTR(wmsg.as_ptr()),
            PCWSTR(wcaption.as_ptr()),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
        );
        r == IDYES
    }
}

// ============================================================
// 图标
// ============================================================

/// 从内嵌 .ico 里取 32x32 图标；解析失败返回空（不会崩溃）。
fn load_app_icons(_bytes: &[u8]) -> (HICON, HICON) {
    unsafe {
        let mut big = HICON::default();
        let mut small = HICON::default();
        let exe = std::env::current_exe().unwrap_or_default();
        let wpath = wide(&exe.to_string_lossy());
        let count = ExtractIconExW(PCWSTR(wpath.as_ptr()), 0, Some(&mut big), Some(&mut small), 1);
        if count > 0 {
            return (small, big);
        }
        (HICON::default(), HICON::default())
    }
}

#[allow(dead_code)]
fn _unused(_: POINT) {}

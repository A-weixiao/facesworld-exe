// 宿主窗口辅助：Win32 窗口创建、DPI、DWM 圆角、拖动、缩放热区、外部链接。

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::UI::HiDpi::{GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::Win32::Graphics::Gdi::ScreenToClient;

/// 边缘缩放热区宽度（像素，未缩放）。
pub const RESIZE_BORDER: i32 = 6;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn enable_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// 让无边框窗口仍有 Win11 圆角与深色模式属性（对齐 ShellForm.Chrome.cs 的 ApplyDwmFrame）。
pub fn apply_dwm_frame(hwnd: HWND) {
    unsafe {
        let round: i32 = 2; // DWMWCP_ROUND
        let _ = windows::Win32::Graphics::Dwm::DwmSetWindowAttribute(
            hwnd,
            windows::Win32::Graphics::Dwm::DWMWA_WINDOW_CORNER_PREFERENCE,
            &round as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );
        let dark: i32 = 1;
        let _ = windows::Win32::Graphics::Dwm::DwmSetWindowAttribute(
            hwnd,
            windows::Win32::Graphics::Dwm::DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

/// ReleaseCapture + WM_NCLBUTTONDOWN(HTCAPTION) 让系统把鼠标按下当成拖动标题栏。
pub fn start_drag_move(hwnd: HWND) {
    unsafe {
        let _ = ReleaseCapture();
        let _ = SendMessageW(
            hwnd,
            WM_NCLBUTTONDOWN,
            Some(WPARAM(HTCAPTION as usize)),
            Some(LPARAM(0)),
        );
    }
}

/// 处理 WM_NCHITTEST：把窗口最外圈判成缩放热区（最大化时不做）。
pub fn hit_test_resize(hwnd: HWND, lparam: LPARAM) -> LRESULT {
    unsafe {
        if IsZoomed(hwnd).as_bool() {
            return LRESULT(HTCLIENT as isize);
        }
        let x = (lparam.0 & 0xFFFF) as i16 as i32;
        let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
        let mut pt = windows::Win32::Foundation::POINT { x, y };
        let _ = ScreenToClient(hwnd, &mut pt);
        let mut rc = RECT::default();
        let _ = GetClientRect(hwnd, &mut rc);
        let w = rc.right - rc.left;
        let h = rc.bottom - rc.top;
        let left = pt.x <= RESIZE_BORDER;
        let right = pt.x >= w - RESIZE_BORDER;
        let top = pt.y <= RESIZE_BORDER;
        let bottom = pt.y >= h - RESIZE_BORDER;
        let result = if left && top {
            HTTOPLEFT
        } else if right && top {
            HTTOPRIGHT
        } else if left && bottom {
            HTBOTTOMLEFT
        } else if right && bottom {
            HTBOTTOMRIGHT
        } else if left {
            HTLEFT
        } else if right {
            HTRIGHT
        } else if top {
            HTTOP
        } else if bottom {
            HTBOTTOM
        } else {
            HTCLIENT
        };
        LRESULT(result as isize)
    }
}

/// 打开外部链接：只放行 http/https，交给系统默认浏览器。
pub fn open_external(url: &str) {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        crate::log::warn(&format!("拒绝打开非 http(s) 协议或无法解析的链接：{}", url));
        return;
    }
    let wide_url = wide(url);
    let op = wide("open");
    unsafe {
        ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(wide_url.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

pub fn dpi_of(hwnd: HWND) -> u32 {
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi == 0 {
        96
    } else {
        dpi
    }
}

pub fn scale(px: i32, dpi: u32) -> i32 {
    (px as i64 * dpi as i64 / 96) as i32
}

pub fn cursor_hand() -> HCURSOR {
    unsafe { LoadCursorW(None, IDC_HAND).unwrap_or_default() }
}

pub fn cursor_arrow() -> HCURSOR {
    unsafe { LoadCursorW(None, IDC_ARROW).unwrap_or_default() }
}

#[allow(dead_code)]
fn _w(_: PCWSTR) {}

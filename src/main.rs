// Face's World —— 桌面外壳入口（Rust 重写版）
//
// 平台分工：
//   · Windows：src/win.rs —— Win32 + WebView2（无边框窗口、自绘标题栏、GDI 菜单）
//   · macOS：  src/mac.rs —— tao + wry（WKWebView）+ 原生标题栏/菜单/对话框
//   · Linux：  src/linux.rs —— tao + wry（WebKitGTK）+ GTK3 菜单/托盘/对话框
//   · 共享：server.rs（本地回环服务与反向代理）、packs.rs（资源包）、
//           bridge.rs（注入脚本与消息解析）、theme.rs、log.rs、update.rs（更新检测与自动更新）

#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod autostart;
mod bridge;
mod log;
mod packs;
mod server;
mod theme;
mod update;

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "windows")]
mod win;
#[cfg(target_os = "windows")]
mod host;
#[cfg(target_os = "windows")]
mod menu;
#[cfg(target_os = "windows")]
mod titlebar;

fn main() {
    #[cfg(target_os = "windows")]
    win::run();
    #[cfg(target_os = "macos")]
    mac::run();
    #[cfg(target_os = "linux")]
    linux::run();
}

// 诊断日志：写 %LOCALAPPDATA%\FacesWorld\logs\app.log（Windows）、
// ~/Library/Logs/FacesWorld/app.log（macOS）或
// ${XDG_STATE_HOME:-~/.local/state}/FacesWorld/logs/app.log（Linux），滚动保留 4 个文件。
//
// 任何失败路径都留下痕迹，日志不写令牌与文件内容。

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

static GATE: Mutex<()> = Mutex::new(());
static mut FILE_DISABLED: bool = false;

const MAX_BYTES: u64 = 512 * 1024;
const MAX_FILES: usize = 4;

pub fn log_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        // macOS 惯例：~/Library/Logs/<应用名>
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        return home.join("Library").join("Logs").join("FacesWorld");
    }
    #[cfg(target_os = "linux")]
    {
        return linux_log_dir(
            std::env::var_os("XDG_STATE_HOME").map(PathBuf::from),
            std::env::var_os("HOME").map(PathBuf::from),
        );
    }
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        base.join("FacesWorld").join("logs")
    }
}

/// Linux XDG 日志目录：XDG_STATE_HOME（仅绝对路径有效）优先，否则 ~/.local/state；
/// 再拼 FacesWorld/logs。与数据目录分开，符合 XDG Base Directory 规范。
#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn linux_log_dir(xdg_state_home: Option<PathBuf>, home: Option<PathBuf>) -> PathBuf {
    let base = match xdg_state_home {
        Some(dir) if dir.is_absolute() && !dir.as_os_str().is_empty() => dir,
        _ => match home {
            Some(home) if !home.as_os_str().is_empty() => home.join(".local").join("state"),
            _ => PathBuf::from("."),
        },
    };
    base.join("FacesWorld").join("logs")
}

#[cfg(windows)]
fn stamp() -> String {
    let st = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds
    )
}

/// 非 Windows 平台（macOS / Linux）：按 UTC 时间输出 ISO-8601 风格时间戳，带毫秒。
#[cfg(not(windows))]
fn stamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs();
    let millis = now.subsec_millis();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // Howard Hinnant 的 civil_from_days 算法
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}Z",
        year, month, d, h, m, s, millis
    )
}

fn write(level: &str, message: &str, detail: Option<&str>) {
    let line = format!(
        "{} [{}] {}{}",
        stamp(),
        level,
        message,
        detail.map(|d| format!(" | {}", d)).unwrap_or_default()
    );
    #[cfg(debug_assertions)]
    eprintln!("{}", line);

    let _guard = match GATE.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    unsafe {
        if FILE_DISABLED {
            return;
        }
    }
    let dir = log_dir();
    if fs::create_dir_all(&dir).is_err() {
        unsafe { FILE_DISABLED = true };
        return;
    }
    let path = dir.join("app.log");
    rotate(&path);
    let result = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| f.write_all(line.as_bytes()).and_then(|_| f.write_all(b"\r\n")));
    if result.is_err() {
        unsafe { FILE_DISABLED = true };
    }
}

fn rotate(path: &PathBuf) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if meta.len() < MAX_BYTES {
        return;
    }
    let Some(dir) = path.parent() else { return };
    let oldest = dir.join(format!("app.{}.log", MAX_FILES - 1));
    if oldest.exists() {
        let _ = fs::remove_file(&oldest);
    }
    for i in (1..MAX_FILES - 1).rev() {
        let from = dir.join(format!("app.{}.log", i));
        let to = dir.join(format!("app.{}.log", i + 1));
        if from.exists() {
            let _ = fs::rename(&from, &to);
        }
    }
    let _ = fs::rename(path, dir.join("app.1.log"));
}

pub fn info(message: &str) {
    write("INFO", message, None);
}

pub fn warn(message: &str) {
    write("WARN", message, None);
}

pub fn warn_detail(message: &str, detail: &str) {
    write("WARN", message, Some(detail));
}

pub fn error(message: &str, detail: &str) {
    write("ERROR", message, Some(detail));
}

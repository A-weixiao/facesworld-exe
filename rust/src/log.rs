// 诊断日志：写 %LOCALAPPDATA%\FacesWorld\logs\app.log，滚动保留 4 个文件。
//
// 与 C# 版 Log.cs 的行为一致：任何失败路径都留下痕迹，日志不写令牌与文件内容。

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use windows::Win32::System::SystemInformation::GetLocalTime;

static GATE: Mutex<()> = Mutex::new(());
static mut FILE_DISABLED: bool = false;

const MAX_BYTES: u64 = 512 * 1024;
const MAX_FILES: usize = 4;

pub fn log_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("FacesWorld").join("logs")
}

fn stamp() -> String {
    let st = unsafe { GetLocalTime() };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds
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

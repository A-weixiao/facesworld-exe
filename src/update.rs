// Face's World —— 更新检测与自动更新（共享模块）
//
// 行为约定（用户需求）：
//   · 启动后延迟检查 GitHub 最新 Release；没有新版本时**什么也不发生**（不弹窗、不提示、不打扰）。
//   · 检测到新版本时**自动更新**：后台下载当前平台对应的资产 → 校验大小与 SHA-256
//     （GitHub Release 资产自带 sha256 digest）→ 替换/安装 → 重启进入新版本。
//   · 任何网络错误、解析失败、校验失败、下载不完整都只写日志并放弃，不影响正在使用的版本。
//   · 本次检查失败后不自动重试，也不降级到「提示用户手动更新」；全程无感。
//   · 自动安装前由宿主检查编辑器是否有未保存改动：有则跳过本次安装（只写日志），不丢用户数据。
//   · 手动「检查更新」（站点「设置 → 应用设置」）：与后台检测走同一套逻辑（check_update），
//     但会把状态（检查中 / 已是最新 / 发现新版本并准备安装 / 失败原因 / 上次检查时间）告诉宿主与设置页，
//     自动更新本身仍保持静默。
//
// 版本号分三段的比较规则（大小排序沿用语义化版本）：
//   1.1.0-alpha < 1.1.0-beta < 1.1.0-rc.1 < 1.1.0 < 1.1.1 < 1.2.0 < 2.0.0
//   比较时忽略标签前缀 v，忽略构建元数据 +xxx。
//   三段数字在本应用里按「应用.版本号.修订号」称呼（A.B.C）：
//     · A 应用位：加 1 就是另一个应用（如 2.0.0）；
//     · B 版本号：一次有主题的大更新，类似游戏的“主题更新”（如 1.1.x → 1.2.0）；
//     · C 修订号：当前版本号（B）的修订，1.x.y 都是 1.x.0 的修订版（如 1.1.0 → 1.1.1）。
//   「版本号」更新（B 增加，如 1.(x+1).0）属于发布纪律，由发版者保证，客户端只比较版本号：
//     · 不能是当前版本号的修订内容；
//     · 主题要与当前版本号的主题不一致（每个版本号一个主题，见发行说明）；
//     · 不能是小量更新。
//   按此语义，1.(x+1).0 的更新内容**不需要**包含 1.x.y 的修订内容：1.x.y 只是 1.x.0 的修订，
//   下一个版本号更新是独立的新主题，不是旧修订的累积。
//   但测试版（预发布）期间引入并保留到正式版的变更，属于该正式版的更新内容，必须写进该正式版的发行说明。
//
// 更新通道（「应用设置 → 更新设置」下拉框，保存在 state_dir/app-settings.json）：
//   · 正式版（stable，默认）：只自动更新到正式版（忽略预发布）。只要候选版本严格新于当前
//     且是正式版就更新：修订号更新（1.1.0 → 1.1.1）与版本号更新（1.1.0 → 1.2.0）都会收到；
//     当前是预发布（如 1.2.0-beta）时，同号正式版 1.2.0 也会接收（转正）。
//   · 测试版（beta）：只要远端有比当前更新的版本就更新（含 alpha / beta / rc 等预发布）。
//   尚未选择过时默认「正式版」。旧版的 major / minor 两个值已废弃（无人在用），
//   读到无法识别的值时回落到默认正式版。
//
// 发布约定（发版时遵守）：
//   · 只有包含 Rust 桌面版资产（`*-rust.exe`、`*-macos-*.zip` 或 `*-linux-*.tar.gz`）的 Release 才被视为本应用的发布；
//     C# 稳定版（只带 `1.0.8.exe` 之类资产）会被忽略，不会误当成新版本。
//   · 当前版本是预发布（1.1.0-alpha）时，可收到更高的预发布或正式版；
//     稳定版只接收正式版（忽略 prerelease / 带 -beta 等后缀的版本）。
//   · 平台资产按文件名识别：
//       Windows x64 : FacesWorld-<version>-windows-x64-rust.exe（Inno Setup 安装包）
//       macOS arm64 : <version>-macos-arm64.zip
//       macOS x64   : <version>-macos-x64.zip
//       Linux x64   : <version>-linux-x64.tar.gz（便携目录：FacesWorld 可执行文件 + 图标 + 桌面入口 + 启动脚本）
//       Linux arm64 : <version>-linux-arm64.tar.gz
//     兼容早期 Windows 命名 FacesWorld-<version>-rust.exe。
//   · 资产必须带 sha256 digest；缺失则跳过该资产（宁可不更新，也不装无法校验的包）。
//   · Linux 的安装动作是解压 tar.gz 到临时目录，确认 FacesWorld 可执行文件存在后，
//     经 POSIX sh 脚本在旧进程退出后原子替换可执行文件、保留 data/ 用户数据并重启。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::log;

/// 仓库（owner/name）。
pub const UPDATE_REPO: &str = "A-weixiao/facesworld-pc";
/// 当前编译进二进制的版本号（与 Cargo.toml 的 package.version 一致）。
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
/// 启动后延迟多久检查（不阻塞首屏）。
pub const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(20);
/// 检查/下载的网络超时。
const API_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
/// 单次更新包大小上限（防止异常响应占满磁盘）。
const MAX_DOWNLOAD_BYTES: u64 = 300 * 1024 * 1024;
/// 更新完成后的标记文件（位于 state_dir 下）：下次启动时若检测到，清理并记录日志。
pub const PENDING_MARKER: &str = "update-pending.json";
/// 应用设置（更新通道）在 state_dir 下的文件名。
pub const APP_SETTINGS_FILE: &str = "app-settings.json";

// ============================================================
// 更新通道与应用设置
// ============================================================

/// 更新设置下拉框的两个选项：正式版 / 测试版。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateChannel {
    /// 正式版：只接收正式版（含修订号更新与版本号更新；当前为预发布时同号正式版也接收）。
    Stable,
    /// 测试版：只要有比当前更新的版本就更新（含 alpha / beta / rc 等预发布）。
    Beta,
}

impl UpdateChannel {
    /// 默认通道：正式版。
    pub const DEFAULT: UpdateChannel = UpdateChannel::Stable;

    pub fn as_str(&self) -> &'static str {
        match self {
            UpdateChannel::Stable => "stable",
            UpdateChannel::Beta => "beta",
        }
    }

    /// 解析前端 / 配置文件里的值；只接受 stable / beta。
    /// 旧版的 major / minor 已废弃（无人在用），不再识别。
    pub fn parse(raw: &str) -> Option<UpdateChannel> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "stable" => Some(UpdateChannel::Stable),
            "beta" => Some(UpdateChannel::Beta),
            _ => None,
        }
    }
}

impl Default for UpdateChannel {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// 应用设置，与站点端「应用设置」面板共用（存放在 state_dir/app-settings.json）：
///   · updateChannel    —— 自动更新通道（正式版 / 测试版），默认正式版；
///   · minimizeToTray   —— 关闭窗口时最小化到托盘（Windows 托盘 / macOS 菜单栏），默认关闭；
///   · autoStart        —— 开机自启，默认关闭。
///
/// 旧版本只写 `updateChannel` 一个字段；缺失的新字段一律取默认值，不报错。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppSettings {
    pub update_channel: UpdateChannel,
    pub minimize_to_tray: bool,
    pub auto_start: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            update_channel: UpdateChannel::DEFAULT,
            minimize_to_tray: false,
            auto_start: false,
        }
    }
}

impl AppSettings {
    /// 序列化成落盘 / 接口返回的 JSON 对象（字段名与站点端一致）。
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "updateChannel": self.update_channel.as_str(),
            "minimizeToTray": self.minimize_to_tray,
            "autoStart": self.auto_start,
        })
    }
}

/// 读取应用设置。文件不存在或内容损坏时返回默认值（不打扰用户）。
pub fn load_settings(state_dir: &Path) -> AppSettings {
    let path = state_dir.join(APP_SETTINGS_FILE);
    let Ok(text) = fs::read_to_string(&path) else {
        return AppSettings::default();
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return AppSettings::default();
    };
    let channel = v
        .get("updateChannel")
        .and_then(|c| c.as_str())
        .and_then(UpdateChannel::parse)
        .unwrap_or(UpdateChannel::DEFAULT);
    let minimize_to_tray = v.get("minimizeToTray").and_then(|b| b.as_bool()).unwrap_or(false);
    let auto_start = v.get("autoStart").and_then(|b| b.as_bool()).unwrap_or(false);
    AppSettings {
        update_channel: channel,
        minimize_to_tray,
        auto_start,
    }
}

/// 保存应用设置（先写临时文件再改名，避免写一半断电留下坏文件）。
pub fn save_settings(state_dir: &Path, settings: &AppSettings) -> Result<(), String> {
    fs::create_dir_all(state_dir).map_err(|e| format!("创建设置目录失败：{}", e))?;
    let path = state_dir.join(APP_SETTINGS_FILE);
    let tmp = state_dir.join(format!("{}.tmp", APP_SETTINGS_FILE));
    let body = settings.to_json().to_string();
    fs::write(&tmp, body).map_err(|e| format!("写入设置失败：{}", e))?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存设置失败：{}", e)
    })
}

/// 平台枚举（用于资产匹配与安装动作）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    WindowsX64,
    MacArm64,
    MacX64,
    LinuxX64,
    LinuxArm64,
}

impl Platform {
    pub fn current() -> Option<Platform> {
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        {
            return Some(Platform::WindowsX64);
        }
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            return Some(Platform::MacArm64);
        }
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            return Some(Platform::MacX64);
        }
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            return Some(Platform::LinuxX64);
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            return Some(Platform::LinuxArm64);
        }
        #[allow(unreachable_code)]
        None
    }
}

// ============================================================
// 版本解析与比较
// ============================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    /// 预发布标识（已拆分）；空表示正式版。
    pub pre: Vec<PreIdent>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreIdent {
    Numeric(u64),
    Alpha(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self, other) {
            (PreIdent::Numeric(a), PreIdent::Numeric(b)) => a.cmp(b),
            // 语义化版本：数字标识永远低于字母标识
            (PreIdent::Numeric(_), PreIdent::Alpha(_)) => Ordering::Less,
            (PreIdent::Alpha(_), PreIdent::Numeric(_)) => Ordering::Greater,
            (PreIdent::Alpha(a), PreIdent::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre.is_empty() {
            write!(f, "-")?;
            for (i, p) in self.pre.iter().enumerate() {
                if i > 0 {
                    write!(f, ".")?;
                }
                match p {
                    PreIdent::Numeric(n) => write!(f, "{}", n)?,
                    PreIdent::Alpha(s) => write!(f, "{}", s)?,
                }
            }
        }
        Ok(())
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        self.major
            .cmp(&other.major)
            .then(self.minor.cmp(&other.minor))
            .then(self.patch.cmp(&other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                // 正式版 > 任何预发布
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                        let c = a.cmp(b);
                        if c != Ordering::Equal {
                            return c;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Version {
    pub fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }

    /// 解析形如 `v1.0.8-alpha`、`1.0.8`、`v2.0.0-rc.1+build.5` 的版本串。
    /// 只接受严格的 数字.数字.数字[-预发布][+构建] 形式，其余返回 None。
    pub fn parse(raw: &str) -> Option<Version> {
        let s = raw.trim();
        let s = s.strip_prefix('v').or_else(|| s.strip_prefix('V')).unwrap_or(s);
        let s = s.split('+').next().unwrap_or(s);
        let (core, pre_str) = match s.split_once('-') {
            Some((a, b)) => (a, Some(b)),
            None => (s, None),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u64>().ok()?;
        let minor = parts.next()?.parse::<u64>().ok()?;
        let patch = parts.next()?.parse::<u64>().ok()?;
        if parts.next().is_some() {
            return None;
        }
        let mut pre = Vec::new();
        if let Some(p) = pre_str {
            if p.is_empty() {
                return None;
            }
            for ident in p.split('.') {
                if ident.is_empty() {
                    return None;
                }
                if let Ok(n) = ident.parse::<u64>() {
                    pre.push(PreIdent::Numeric(n));
                } else if ident.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    pre.push(PreIdent::Alpha(ident.to_ascii_lowercase()));
                } else {
                    return None;
                }
            }
        }
        Some(Version { major, minor, patch, pre })
    }
}

/// 是否应该按给定通道自动更新到 `candidate`。
/// 版本号三段按「应用.版本号.修订号」称呼，即 A.B.C（B 是版本号 / 主题更新，C 是修订号）：
///   · candidate 必须严格大于 current（相同版本或更旧都不更新，不降级）；
///   · 正式版（Stable）：只接收正式版（忽略预发布）。只要 candidate 严格新于 current 且不是预发布
///     就更新——同一版本号内的修订更新（1.1.0 → 1.1.1、1.1.1 → 1.1.2）接收；
///     新的版本号（1.1.x → 1.2.0）是独立的新主题更新，不是旧修订的累积，也接收；
///     当前是预发布（如 1.2.0-beta）时，同号正式版 1.2.0 也高于它，会接收（转正）。
///   · 测试版（Beta）：只要 candidate 比 current 新就更新（含预发布）。
///
/// 注：「版本号」更新（B 增加）的三条要求（不是当前版本号的修订内容 / 主题与当前版本号不一致 /
/// 不能为小量更新）属于发版纪律，客户端只比较版本号，不判断主题与更新量。
/// 按新语义，1.(x+1).0 是独立的新主题更新，其内容不需要包含 1.x.y 的修订内容。
/// 但按标准语义（SemVer 预发布规则），测试版期间引入并保留到正式版的变更属于该正式版的更新内容，
/// 必须写进该正式版的发行说明（例如 1.2.0-beta.2 引入的变更要列在 1.2.0 的说明里）。
pub fn should_update(current: &Version, candidate: &Version, channel: UpdateChannel) -> bool {
    if candidate <= current {
        return false;
    }
    match channel {
        UpdateChannel::Beta => true,
        // 严格更新 + 正式版即可：修订、版本号更新都收；当前为预发布时同号正式版也收（转正）
        UpdateChannel::Stable => !candidate.is_prerelease(),
    }
}

/// 「检查更新」的状态（手动检查时通过接口返回给站点设置页；自动更新不展示这些状态）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateCheck {
    /// 状态：idle（从未检查过）/ checking（检查中）/ up_to_date（已是最新）/
    /// update_available（发现新版本并已下载校验，准备安装）/ failed（失败）。
    pub state: String,
    /// 当前应用版本（CURRENT_VERSION）。
    pub current: String,
    /// 发现的新版本号（仅 update_available 时有值）。
    pub latest: Option<String>,
    /// 失败原因（仅 failed 时有值，已脱敏：只给用户可读的中文摘要，不含内部路径细节）。
    pub error: Option<String>,
    /// 上次检查完成的时间（UTC RFC 3339 字符串，仅本次运行期间有值）。
    pub checked_at: Option<String>,
}

impl UpdateCheck {
    pub fn idle() -> Self {
        Self {
            state: "idle".to_string(),
            current: CURRENT_VERSION.to_string(),
            latest: None,
            error: None,
            checked_at: None,
        }
    }

    pub fn checking() -> Self {
        Self {
            state: "checking".to_string(),
            current: CURRENT_VERSION.to_string(),
            latest: None,
            error: None,
            checked_at: None,
        }
    }

    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "state": self.state,
            "current": self.current,
            "latest": self.latest,
            "error": self.error,
            "checkedAt": self.checked_at,
        })
    }
}

/// 当前 UTC 时间（RFC 3339，秒级，形如 2026-12-24T12:00:00Z）。用于 UpdateCheck.checked_at。
pub fn now_utc_rfc3339() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // Howard Hinnant 的 civil_from_days
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", year, month, d, h, m, s)
}

// ============================================================
// Release 解析与资产选择
// ============================================================

#[derive(Debug, Clone)]
pub struct ReleaseAsset {
    pub name: String,
    pub size: u64,
    pub digest_sha256: Option<String>,
    pub download_url: String,
}

#[derive(Debug, Clone)]
pub struct ReleaseInfo {
    pub tag: String,
    pub version: Version,
    pub prerelease: bool,
    pub html_url: String,
    pub assets: Vec<ReleaseAsset>,
}

fn asset_from_json(v: &Value) -> Option<ReleaseAsset> {
    let name = v.get("name")?.as_str()?.to_string();
    let size = v.get("size")?.as_u64()?;
    let download_url = v.get("browser_download_url")?.as_str()?.to_string();
    let digest_sha256 = v
        .get("digest")
        .and_then(|d| d.as_str())
        .and_then(|d| d.strip_prefix("sha256:"))
        .map(|s| s.to_ascii_lowercase());
    Some(ReleaseAsset { name, size, digest_sha256, download_url })
}

/// 该 Release 是否是 Rust 桌面版的发布（带 Rust 安装包、macOS 应用包或 Linux 便携包）。
/// C# 稳定版只有 `1.0.8.exe` 之类资产，会被排除，避免把 C# 稳定版误判为 Rust 预览版的更新。
pub fn is_rust_release(release: &ReleaseInfo) -> bool {
    release.assets.iter().any(|a| {
        let n = a.name.to_ascii_lowercase();
        n.ends_with("-rust.exe")
            || (n.ends_with(".zip") && n.contains("-macos-"))
            || (n.ends_with(".tar.gz") && n.contains("-linux-"))
    })
}

/// 从 GitHub Releases 列表 JSON（数组）中选出最合适的候选版本：
///   · 忽略 draft 与不是 Rust 桌面版的 Release；
///   · 按版本号从高到低排序，取第一个 should_update(current, v, channel) 为真的。
pub fn pick_latest_update(
    current: &Version,
    releases: &[Value],
    channel: UpdateChannel,
) -> Option<ReleaseInfo> {
    let mut candidates: Vec<ReleaseInfo> = Vec::new();
    for r in releases {
        let Some(tag) = r.get("tag_name").and_then(|t| t.as_str()) else { continue };
        let Some(version) = Version::parse(tag) else { continue };
        let draft = r.get("draft").and_then(|b| b.as_bool()).unwrap_or(false);
        if draft {
            continue;
        }
        let prerelease = r.get("prerelease").and_then(|b| b.as_bool()).unwrap_or(false);
        // 标记为 prerelease 但版本号无预发布后缀的，按预发布处理：给 Version 补一个 -preview 后缀，
        // 这样正式版通道不会接收它，测试版通道仍可接收。
        let mut version = version;
        if prerelease && !version.is_prerelease() {
            version.pre.push(PreIdent::Alpha("preview".to_string()));
        }
        let assets = r
            .get("assets")
            .and_then(|a| a.as_array())
            .map(|arr| arr.iter().filter_map(asset_from_json).collect())
            .unwrap_or_default();
        let info = ReleaseInfo {
            tag: tag.to_string(),
            version,
            prerelease,
            html_url: r.get("html_url").and_then(|h| h.as_str()).unwrap_or("").to_string(),
            assets,
        };
        if !is_rust_release(&info) {
            continue;
        }
        candidates.push(info);
    }
    candidates.sort_by(|a, b| b.version.cmp(&a.version));
    candidates.into_iter().find(|r| should_update(current, &r.version, channel))
}

/// 按平台生成候选资产名（按优先级）。
pub fn asset_name_candidates(version: &Version, platform: Platform) -> Vec<String> {
    let v = version.to_string();
    match platform {
        Platform::WindowsX64 => vec![
            format!("FacesWorld-{}-windows-x64-rust.exe", v),
            // 早期命名（仅 1.0.8-alpha 旧资产曾用过），保留兼容
            format!("FacesWorld-{}-rust.exe", v),
        ],
        Platform::MacArm64 => vec![format!("{}-macos-arm64.zip", v)],
        Platform::MacX64 => vec![format!("{}-macos-x64.zip", v)],
        Platform::LinuxX64 => vec![format!("{}-linux-x64.tar.gz", v)],
        Platform::LinuxArm64 => vec![format!("{}-linux-arm64.tar.gz", v)],
    }
}

/// 在 Release 资产中找到当前平台对应的那个。要求：
///   · 文件名匹配规范命名；
///   · size > 0 且不超过上限；
///   · 有 sha256 digest（否则无法校验，放弃更新）；
///   · https 下载地址。
pub fn select_asset<'a>(release: &'a ReleaseInfo, platform: Platform) -> Option<&'a ReleaseAsset> {
    let names = asset_name_candidates(&release.version, platform);
    for name in names {
        if let Some(a) = release.assets.iter().find(|a| a.name == name) {
            if a.size == 0 || a.size > MAX_DOWNLOAD_BYTES {
                return None;
            }
            if a.digest_sha256.is_none() {
                return None;
            }
            if !a.download_url.starts_with("https://") {
                return None;
            }
            return Some(a);
        }
    }
    None
}

// ============================================================
// 下载与校验
// ============================================================

fn http_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::limited(10))
        .user_agent(format!(
            "FacesWorld/{} (+https://github.com/{})",
            CURRENT_VERSION, UPDATE_REPO
        ))
        .build()
        .map_err(|e| e.to_string())
}

/// 下载资产专用客户端：禁用透明解压，保证哈希覆盖的是响应里的原始字节
/// （与 GitHub Release 资产 digest 一致）。API 请求仍用 http_client（可压缩）。
fn download_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::limited(10))
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .user_agent(format!(
            "FacesWorld/{} (+https://github.com/{})",
            CURRENT_VERSION, UPDATE_REPO
        ))
        .build()
        .map_err(|e| e.to_string())
}

/// 拉取仓库 Release 列表（公开 API 含 prerelease，不含 draft）。
pub fn fetch_releases() -> Result<Vec<Value>, String> {
    let client = http_client(API_TIMEOUT)?;
    let url = format!("https://api.github.com/repos/{}/releases?per_page=30", UPDATE_REPO);
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("GitHub API 返回 HTTP {}", status.as_u16()));
    }
    // reqwest 的 "json" feature 未启用：直接读文本再用 serde_json 解析
    let body = resp.text().map_err(|e| format!("读取 Release 列表失败：{}", e))?;
    serde_json::from_str::<Vec<Value>>(&body).map_err(|e| format!("解析 Release 列表失败：{}", e))
}

/// 流式下载到目标路径，同时计算 SHA-256 并检查大小上限。
/// 成功返回 (实际字节数, 小写 hex 摘要)；失败时删除半成品。
pub fn download_and_hash(
    url: &str,
    dest: &Path,
    expected_size: u64,
) -> Result<(u64, String), String> {
    let client = download_client(DOWNLOAD_TIMEOUT)?;
    let mut resp = client
        .get(url)
        .header("Accept", "application/octet-stream")
        .send()
        .map_err(|e| format!("下载请求失败：{}", e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("下载返回 HTTP {}", status.as_u16()));
    }
    if let Some(dir) = dest.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{}", e))?;
    }
    let mut file = fs::File::create(dest).map_err(|e| format!("创建文件失败：{}", e))?;
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = resp.read(&mut buf).map_err(|e| format!("读取响应失败：{}", e))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > MAX_DOWNLOAD_BYTES {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err("下载内容超过大小上限".to_string());
        }
        hasher.update(&buf[..n]);
        if let Err(e) = file.write_all(&buf[..n]) {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err(format!("写入失败：{}", e));
        }
    }
    file.flush().map_err(|e| format!("刷新失败：{}", e))?;
    if total != expected_size {
        drop(file);
        let _ = fs::remove_file(dest);
        return Err(format!("大小不符：期望 {}，实际 {}", expected_size, total));
    }
    let digest: String = hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect();
    Ok((total, digest))
}

/// 校验文件大小与 SHA-256。
pub fn verify_download(path: &Path, expected_size: u64, expected_sha256: &str) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|e| format!("读取文件信息失败：{}", e))?;
    if meta.len() != expected_size {
        return Err(format!("大小不符：期望 {}，实际 {}", expected_size, meta.len()));
    }
    let mut file = fs::File::open(path).map_err(|e| format!("打开文件失败：{}", e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败：{}", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual: String = hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect();
    if !actual.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!("SHA-256 不符：期望 {}，实际 {}", expected_sha256, actual));
    }
    Ok(())
}

// ============================================================
// 已就绪的更新（下载并校验通过）
// ============================================================

#[derive(Debug, Clone)]
pub struct ReadyUpdate {
    pub version: Version,
    pub asset_name: String,
    pub path: PathBuf,
    pub sha256: String,
}

/// 各平台安装动作。
/// Windows：启动下载好的 Inno Setup 安装包（静默）。
///   安装器通过 Restart Manager 请求关闭旧实例（/CLOSEAPPLICATIONS），装完后自动重新启动（/RESTARTAPPLICATIONS）。
///   `/NORESTART` 防止 Inno 在极端情况下重启系统。
#[cfg(target_os = "windows")]
pub fn launch_installer(installer: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // CREATE_NEW_PROCESS_GROUP：让安装器独立于当前进程组，当前进程退出后继续运行。
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
    let mut cmd = std::process::Command::new(installer);
    cmd.args(["/SILENT", "/CLOSEAPPLICATIONS", "/RESTARTAPPLICATIONS", "/NORESTART"]);
    cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("启动安装程序失败：{}", e))
}

/// macOS：下载的是 zip（内含 Face's World.app）。
/// 写一个独立 shell 脚本：等旧进程退出 → ditto 解压 → 替换当前 .app（若其所在目录可写，
/// 否则 /Applications）→ 移除隔离属性 → 重新打开。脚本由 /bin/sh 启动，当前进程随后退出。
#[cfg(target_os = "macos")]
pub fn launch_mac_updater(zip_path: &Path) -> Result<(), String> {
    // 当前 .app 的路径：可执行文件位于 <App>.app/Contents/MacOS/FacesWorld
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app_path = exe
        .ancestors()
        .nth(3)
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
        .ok_or_else(|| "当前可执行文件不在 .app 包内".to_string())?
        .to_path_buf();
    let script = mac_update_script(zip_path, &app_path)?;
    let script_path = std::env::temp_dir().join(format!("facesworld-update-{}.sh", std::process::id()));
    fs::write(&script_path, script).map_err(|e| format!("写入更新脚本失败：{}", e))?;
    std::process::Command::new("/bin/sh")
        .arg(&script_path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动更新脚本失败：{}", e))
}

/// 生成 macOS 的更新脚本（拆出来便于测试/检查）。
#[cfg(target_os = "macos")]
pub fn mac_update_script(zip: &Path, app_path: &Path) -> Result<String, String> {
    let z = shell_quote(&zip.to_string_lossy());
    let a = shell_quote(&app_path.to_string_lossy());
    Ok(format!(
        r#"#!/bin/sh
# Face's World macOS 自动更新：等待旧进程退出，再替换 .app 并重新打开
set -e
ZIP={z}
APP={a}
LOG="$HOME/Library/Logs/FacesWorld/update.log"
mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
exec >>"$LOG" 2>&1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 开始更新：$ZIP -> $APP"
PID=$PPID
# 等旧进程退出（最多 20 秒）
i=0
while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.2; i=$((i+1)); done
TMP="$(mktemp -d /tmp/facesworld-update.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
ditto -x -k "$ZIP" "$TMP"
NEWAPP="$(/usr/bin/find "$TMP" -maxdepth 2 -name "*.app" -type d | head -n 1)"
if [ -z "$NEWAPP" ]; then echo "压缩包里没有 .app"; exit 1; fi
xattr -dr com.apple.quarantine "$NEWAPP" 2>/dev/null || true
TARGET="$APP"
if [ ! -w "$(dirname "$TARGET")" ]; then TARGET="/Applications/Face's World.app"; fi
if [ ! -w "$(dirname "$TARGET")" ]; then echo "没有写入权限：$TARGET"; exit 1; fi
rm -rf "$TARGET"
/bin/mv "$NEWAPP" "$TARGET"
/usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
/usr/bin/open "$TARGET"
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 更新完成并已重新打开 $TARGET"
"#,
        z = z,
        a = a
    ))
}

/// POSIX shell 单引号转义（供 macOS / Linux 更新脚本使用）。
#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Linux：下载的是 tar.gz（内含 FacesWorld 可执行文件、启动脚本、桌面入口与图标）。
/// 写一个独立 POSIX sh 更新脚本：等旧进程退出 → 解压到临时目录并检查可执行文件 →
/// 备份当前可执行文件 → 用同目录 rename 原子替换 → 失败时恢复旧版本 → 重新启动。
/// 只替换程序文件；用户数据（XDG 数据目录里的 window.json、resourcepacks、packs 等）完全不动。
#[cfg(target_os = "linux")]
pub fn launch_linux_updater(tar_path: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = fs::canonicalize(&exe).unwrap_or(exe);
    let script = linux_update_script(tar_path, &exe)?;
    let script_path = std::env::temp_dir().join(format!("facesworld-update-{}.sh", std::process::id()));
    fs::write(&script_path, script).map_err(|e| format!("写入更新脚本失败：{}", e))?;
    std::process::Command::new("/bin/sh")
        .arg(&script_path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动更新脚本失败：{}", e))
}

/// 生成 Linux 的更新脚本（拆出来便于测试/检查）。脚本只使用 POSIX sh + tar/mktemp/cp/mv/rm/sleep。
#[cfg(any(target_os = "linux", test))]
pub fn linux_update_script(tar: &Path, exe_path: &Path) -> Result<String, String> {
    let t = shell_quote(&tar.to_string_lossy());
    let e = shell_quote(&exe_path.to_string_lossy());
    let dir = exe_path
        .parent()
        .ok_or_else(|| "无法确定可执行文件所在目录".to_string())?;
    let d = shell_quote(&dir.to_string_lossy());
    let state_base = std::env::var_os("XDG_STATE_HOME")
        .filter(|v| !v.is_empty() && std::path::Path::new(v).is_absolute())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("state")))
        .unwrap_or_else(|| PathBuf::from("."));
    let log_path = state_base.join("FacesWorld").join("update.log");
    let l = shell_quote(&log_path.to_string_lossy());
    Ok(format!(
        r#"#!/bin/sh
# Face's World Linux 自动更新：等待旧进程退出，解压新版本并原子替换可执行文件后重新启动
set -u
TAR={t}
EXE={e}
DIR={d}
LOG={l}
mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
exec >>"$LOG" 2>&1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 开始更新：$TAR -> $EXE"
PID=$PPID
# 等旧进程退出（最多 20 秒）
i=0
while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.2; i=$((i+1)); done
if kill -0 "$PID" 2>/dev/null; then echo "旧进程未在 20 秒内退出，放弃更新"; exit 1; fi
TMP="$(mktemp -d /tmp/facesworld-update.XXXXXX)" || exit 1
trap 'rm -rf "$TMP"' EXIT
if ! tar -xzf "$TAR" -C "$TMP"; then echo "解压更新包失败"; exit 1; fi
NEW="$(find "$TMP" -maxdepth 2 -type f -name FacesWorld | head -n 1)"
if [ ! -f "$NEW" ]; then echo "更新包里没有 FacesWorld 可执行文件"; exit 1; fi
chmod 0755 "$NEW" || exit 1
BACKUP="$TMP/FacesWorld.previous"
if ! cp -p "$EXE" "$BACKUP"; then echo "备份旧版本失败，放弃更新"; exit 1; fi
# 先复制到同目录临时文件再 rename：同一文件系统内原子替换，避免半截可执行文件
STAGED="$DIR/.FacesWorld.update.$$"
if ! cp -p "$NEW" "$STAGED"; then echo "写入新版本失败"; rm -f "$STAGED"; exit 1; fi
if ! mv -f "$STAGED" "$EXE"; then echo "替换可执行文件失败"; rm -f "$STAGED"; exit 1; fi
"$EXE" >/dev/null 2>&1 &
NEWPID=$!
sleep 1
if kill -0 "$NEWPID" 2>/dev/null; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] 更新完成并已重新启动 $EXE"
  exit 0
fi
wait "$NEWPID"
RC=$?
echo "新版本启动失败（退出码 $RC），恢复旧版本"
if cp -p "$BACKUP" "$EXE"; then
  "$EXE" >/dev/null 2>&1 &
  echo "已恢复旧版本并重新启动"
else
  echo "恢复旧版本失败，请手动重新安装：$EXE"
fi
exit 1
"#,
        t = t,
        e = e,
        d = d,
        l = l
    ))
}

// ============================================================
// 高层入口
// ============================================================

/// 检查更新并（有新版时）下载。成功（发现新版且下载校验通过）返回 Ok(ReadyUpdate)；
/// 没有新版本返回 Ok(None)；任何失败返回 Err(给用户看的中文原因)。
/// 只读 state_dir 下保存的更新通道，不触碰 UI，可在后台线程调用。
pub fn check_update(state_dir: &Path) -> Result<Option<ReadyUpdate>, String> {
    let current = Version::parse(CURRENT_VERSION).ok_or_else(|| "无法解析当前版本号".to_string())?;
    let settings = load_settings(state_dir);
    log::info(&format!(
        "更新检测：当前版本 {}，通道 {}，检查 GitHub Release…",
        current,
        settings.update_channel.as_str()
    ));
    let releases = match fetch_releases() {
        Ok(r) => r,
        Err(e) => {
            log::warn(&format!("更新检测失败（忽略）：{}", e));
            return Err(format!("无法连接更新服务器（{}）", e));
        }
    };
    let Some(release) = pick_latest_update(&current, &releases, settings.update_channel) else {
        // 没有新版本：什么也不发生（不提示、不打扰）
        log::info("更新检测：没有新版本");
        return Ok(None);
    };
    let Some(platform) = Platform::current() else {
        log::info("更新检测：当前平台不支持自动更新");
        return Err("当前平台不支持自动更新".to_string());
    };
    let Some(asset) = select_asset(&release, platform) else {
        log::warn(&format!(
            "更新检测：发现新版本 {}，但没有找到适用于当前平台的资产，跳过",
            release.version
        ));
        return Err(format!("发现新版本 {}，但没有适用于当前平台的安装包", release.version));
    };
    let Some(expected_sha) = asset.digest_sha256.clone() else {
        log::warn("更新检测：资产缺少 SHA-256 摘要，跳过");
        return Err(format!("新版本 {} 缺少 SHA-256 校验摘要，已跳过", release.version));
    };
    log::info(&format!(
        "更新检测：发现新版本 {}，开始自动下载 {}（{} 字节）",
        release.version, asset.name, asset.size
    ));
    let dir = state_dir.join("updates");
    let _ = fs::create_dir_all(&dir);
    let dest = dir.join(&asset.name);
    // 清理旧的下载残留（只保留本次目标）
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_file() && p != dest {
                let _ = fs::remove_file(&p);
            }
        }
    }
    if let Err(e) = download_and_hash(&asset.download_url, &dest, asset.size) {
        log::warn(&format!("自动更新下载失败（忽略）：{}", e));
        return Err(format!("下载新版本 {} 失败（{}）", release.version, e));
    }
    if let Err(e) = verify_download(&dest, asset.size, &expected_sha) {
        log::warn(&format!("自动更新校验失败（已删除下载文件）：{}", e));
        let _ = fs::remove_file(&dest);
        return Err(format!("新版本 {} 校验失败（{}），已删除下载文件", release.version, e));
    }
    log::info(&format!("更新检测：{} 下载并校验通过，准备安装", release.version));
    let version = release.version.clone();
    Ok(Some(ReadyUpdate {
        version,
        asset_name: asset.name.clone(),
        path: dest,
        sha256: expected_sha,
    }))
}

/// 检查并下载更新（在后台线程中运行，不触碰 UI）。
/// 读取 state_dir 下保存的更新通道（应用设置），只接收该通道允许的版本。
/// 返回 Some 表示已下载且校验通过、可以安装；None 表示无新版本或失败（已写日志）。
/// 自动更新路径保持静默；需要失败原因时用 check_update。
pub fn check_and_download(state_dir: &Path) -> Option<ReadyUpdate> {
    check_update(state_dir).ok().flatten()
}

/// 记录「即将安装」标记（下次启动时 note_pending_marker 会清理并写日志）。
pub fn mark_install_started(state_dir: &Path, ready: &ReadyUpdate) {
    let marker = state_dir.join(PENDING_MARKER);
    let _ = fs::write(
        &marker,
        serde_json::json!({
            "from": CURRENT_VERSION,
            "to": ready.version.to_string(),
            "asset": ready.asset_name,
            "sha256": ready.sha256,
        })
        .to_string(),
    );
}

/// 上次安装记录（更新后验证用）：启动时读到 update-pending.json 后写入 state_dir/last-install.json，
/// 内容含 from / to / asset / installedAt（UTC RFC 3339），供设置页展示「更新于何时」。
pub const LAST_INSTALL_FILE: &str = "last-install.json";

/// 读取上次安装记录（没有或损坏时返回 None）。
pub fn last_install_info(state_dir: &Path) -> Option<Value> {
    let text = fs::read_to_string(state_dir.join(LAST_INSTALL_FILE)).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

/// 启动时清理上次更新留下的标记文件并写日志（用于确认更新链路走到了哪一步）。
/// 同时把安装记录写到 last-install.json，设置页据此显示「上次更新」。
pub fn note_pending_marker(state_dir: &Path) {
    let marker = state_dir.join(PENDING_MARKER);
    if let Ok(text) = fs::read_to_string(&marker) {
        log::info(&format!("上次自动更新已安装：{}", text.replace('\n', " ")));
        if let Ok(mut v) = serde_json::from_str::<Value>(&text) {
            if let Some(map) = v.as_object_mut() {
                map.insert("installedAt".to_string(), Value::String(now_utc_rfc3339()));
                let _ = fs::write(state_dir.join(LAST_INSTALL_FILE), v.to_string());
            }
        }
        let _ = fs::remove_file(&marker);
    }
}

/// 启动后台检查线程（非阻塞）：延迟 STARTUP_CHECK_DELAY 后检查；有可安装更新时调用 on_ready。
/// 无更新或任何失败都静默结束。
pub fn spawn_check(state_dir: PathBuf, on_ready: impl FnOnce(ReadyUpdate) + Send + 'static) {
    let _ = std::thread::Builder::new()
        .name("fw-update".to_string())
        .spawn(move || {
            std::thread::sleep(STARTUP_CHECK_DELAY);
            if let Some(ready) = check_and_download(&state_dir) {
                on_ready(ready);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_versions() {
        assert_eq!(Version::parse("1.0.8-alpha").unwrap().to_string(), "1.0.8-alpha");
        assert_eq!(Version::parse("v1.0.8").unwrap().to_string(), "1.0.8");
        assert_eq!(Version::parse("v2.0.0-rc.1+build.5").unwrap().to_string(), "2.0.0-rc.1");
        assert!(Version::parse("").is_none());
        assert!(Version::parse("1.0").is_none());
        assert!(Version::parse("1.0.8-").is_none());
        assert!(Version::parse("v1.0.8-alpha").unwrap().is_prerelease());
        assert!(!Version::parse("v1.0.8").unwrap().is_prerelease());
    }

    #[test]
    fn ordering_matches_semver() {
        let v = |s: &str| Version::parse(s).unwrap();
        assert!(v("1.0.8-alpha") < v("1.0.8-beta"));
        assert!(v("1.0.8-beta") < v("1.0.8-rc.1"));
        assert!(v("1.0.8-rc.1") < v("1.0.8"));
        assert!(v("1.0.8") < v("1.0.9"));
        assert!(v("1.0.9") < v("1.1.0"));
        assert!(v("1.1.0") < v("2.0.0"));
        assert!(v("1.0.8-alpha.2") < v("1.0.8-alpha.10"));
        assert_eq!(v("1.0.8-alpha"), v("1.0.8-alpha"));
        assert_eq!(v("1.0.8+abc"), v("1.0.8+xyz"));
    }

    #[test]
    fn update_policy() {
        let v = |s: &str| Version::parse(s).unwrap();
        use UpdateChannel::*;
        // 当前就是最新 / 更旧：任何通道都不更新（不降级）
        for ch in [Stable, Beta] {
            assert!(!should_update(&v("1.1.0"), &v("1.1.0"), ch));
            assert!(!should_update(&v("1.1.0"), &v("1.0.9"), ch));
            assert!(!should_update(&v("1.1.0-alpha"), &v("1.1.0-alpha"), ch));
        }
        // 三段版本号按「应用.版本号.修订号」称呼：A.B.C
        //   B 版本号：一次有主题的大更新（1.(x+1).0，内容不需要包含 1.x.y 的修订）
        //   C 修订号：当前版本号的修订（1.x.y 都是 1.x.0 的修订版）
        // 按标准语义（SemVer）：预发布（alpha / beta / rc）属于同一个正式版本，测试版期间
        // 引入并保留到正式版的变更，必须写进该正式版的发行说明（例如 1.2.0-beta.2 引入的变更
        // 列在 1.2.0 里）。所以自动更新按版本号大小比较即可：
        //   正式版通道：候选必须是正式版（非预发布）且严格新于当前 → 接收。
        //     同一版本号内的修订（1.1.0 → 1.1.1 → 1.1.2）与新的版本号（1.1.x → 1.2.0）都接收；
        //     1.2.0 是独立的新主题，不是 1.1.1 的累积。
        //   测试版通道：只要严格新于当前就接收（含预发布）。
        //
        // 以当前 1.1.0 为例：
        assert!(should_update(&v("1.1.0"), &v("1.1.1"), Stable)); // 同一版本号的修订（C: 0 → 1）
        assert!(should_update(&v("1.1.0"), &v("1.1.2"), Stable)); // 同一版本号的修订
        assert!(should_update(&v("1.1.0"), &v("1.2.0"), Stable)); // 新的版本号（B: 1 → 2，新主题）
        assert!(should_update(&v("1.1.0"), &v("2.0.0"), Stable)); // 应用位 A 增加
        assert!(!should_update(&v("1.1.0"), &v("1.1.1-alpha"), Stable)); // 预发布不接收
        assert!(!should_update(&v("1.1.0"), &v("1.2.0-beta"), Stable)); // 预发布不接收
        assert!(!should_update(&v("1.1.0"), &v("2.0.0-beta"), Stable));
        // 当前是修订版 1.1.1：只接收比它新的正式版
        assert!(should_update(&v("1.1.1"), &v("1.1.2"), Stable));
        assert!(should_update(&v("1.1.1"), &v("1.2.0"), Stable));
        assert!(!should_update(&v("1.1.1"), &v("1.1.0"), Stable)); // 不降级
        assert!(!should_update(&v("1.1.1"), &v("1.1.1"), Stable));
        // 当前是预发布 1.1.0-alpha（v1.1.0 的测试版）：
        //   · → 1.1.0（同号正式版）：正式版通道接收（转正），测试版通道也接收
        //   · → 1.1.1（同一版本号的修订）：两个通道都接收
        //   · → 1.2.0（新的版本号 / 新主题）：两个通道都接收
        //   · → 1.1.0-beta / 1.1.1-alpha / 1.2.0-beta 这类更高的预发布：只有测试版接收
        assert!(should_update(&v("1.1.0-alpha"), &v("1.1.0"), Stable));
        assert!(should_update(&v("1.1.0-alpha"), &v("1.1.0"), Beta));
        assert!(should_update(&v("1.1.0-alpha"), &v("1.1.0-beta"), Beta));
        assert!(!should_update(&v("1.1.0-alpha"), &v("1.1.0-beta"), Stable));
        assert!(should_update(&v("1.1.0-alpha"), &v("1.1.1"), Stable));
        assert!(should_update(&v("1.1.0-alpha"), &v("1.2.0"), Stable));
        assert!(should_update(&v("1.1.0-alpha"), &v("1.1.1-alpha"), Beta));
        assert!(!should_update(&v("1.1.0-alpha"), &v("1.1.1-alpha"), Stable));
        assert!(should_update(&v("1.1.0-alpha"), &v("1.2.0-beta"), Beta));
        assert!(!should_update(&v("1.1.0-alpha"), &v("1.2.0-beta"), Stable));
        // 当前是测试版 1.2.0-beta：
        //   1.2.0 是 v1.2.0 的测试版；测试期间引入并保留到正式版的变更会写进 1.2.0 的说明
        assert!(should_update(&v("1.2.0-beta"), &v("1.2.0"), Stable)); // 转正
        assert!(should_update(&v("1.2.0-beta"), &v("1.2.1"), Stable)); // 同一版本号的修订
        assert!(should_update(&v("1.2.0-beta"), &v("1.3.0"), Stable)); // 下一个版本号（新主题）
        assert!(!should_update(&v("1.2.0-beta"), &v("1.2.0-rc.1"), Stable));
        assert!(should_update(&v("1.2.0-beta"), &v("1.2.0-rc.1"), Beta));
        // 测试版通道：只要比当前新就更新（含预发布、含修订号更新）
        assert!(should_update(&v("1.1.0"), &v("1.1.1"), Beta));
        assert!(should_update(&v("1.1.0"), &v("1.2.0"), Beta));
        assert!(should_update(&v("1.1.0"), &v("1.1.1-alpha"), Beta));
        assert!(should_update(&v("1.1.0"), &v("1.2.0-beta"), Beta));
        assert!(should_update(&v("1.1.0"), &v("2.0.0"), Beta));
        // 更早的预览 1.0.8-alpha → 1.1.0：两个通道都接收
        for ch in [Stable, Beta] {
            assert!(should_update(&v("1.0.8-alpha"), &v("1.1.0"), ch));
            assert!(should_update(&v("1.0.8-alpha"), &v("1.0.9"), ch));
        }
        // 1.1.0-alpha → 1.0.8-alpha / 1.0.8：更旧，任何通道都不降级
        for ch in [Stable, Beta] {
            assert!(!should_update(&v("1.1.0-alpha"), &v("1.0.8-alpha"), ch));
            assert!(!should_update(&v("1.1.0-alpha"), &v("1.0.8"), ch));
        }
        // 通道默认值与解析：只有 stable / beta 两个合法值；旧 major / minor 已废弃
        assert_eq!(UpdateChannel::default(), Stable);
        assert_eq!(UpdateChannel::DEFAULT, Stable);
        assert_eq!(UpdateChannel::parse("stable"), Some(Stable));
        assert_eq!(UpdateChannel::parse(" BETA "), Some(Beta));
        assert_eq!(UpdateChannel::parse("beta"), Some(Beta));
        assert_eq!(UpdateChannel::parse("major"), None);
        assert_eq!(UpdateChannel::parse("minor"), None);
        assert_eq!(UpdateChannel::parse("nightly"), None);
        assert_eq!(UpdateChannel::parse(""), None);
        assert_eq!(Stable.as_str(), "stable");
        assert_eq!(Beta.as_str(), "beta");
    }

    #[test]
    fn settings_roundtrip_and_defaults() {
        let dir = tempfile::tempdir().unwrap();
        // 文件不存在：默认正式版，托盘最小化与开机自启都关闭
        let d = load_settings(dir.path());
        assert_eq!(d.update_channel, UpdateChannel::Stable);
        assert!(!d.minimize_to_tray);
        assert!(!d.auto_start);
        // 写入后读回（只有正式版 / 测试版两个合法值）
        for ch in [UpdateChannel::Stable, UpdateChannel::Beta] {
            let s = AppSettings {
                update_channel: ch,
                minimize_to_tray: true,
                auto_start: ch == UpdateChannel::Beta,
            };
            save_settings(dir.path(), &s).unwrap();
            assert_eq!(load_settings(dir.path()), s);
            let body = fs::read_to_string(dir.path().join(APP_SETTINGS_FILE)).unwrap();
            assert!(body.contains(ch.as_str()));
        }
        // 文件内容损坏 / 未知通道：退回默认值（正式版），不 panic
        fs::write(dir.path().join(APP_SETTINGS_FILE), "{not json").unwrap();
        assert_eq!(load_settings(dir.path()).update_channel, UpdateChannel::Stable);
        fs::write(dir.path().join(APP_SETTINGS_FILE), r#"{"updateChannel":"nightly"}"#).unwrap();
        assert_eq!(load_settings(dir.path()).update_channel, UpdateChannel::Stable);
        // 旧版的 major / minor 已废弃（无人在用）：读到也不识别，回落到默认正式版
        for old in ["major", "minor"] {
            fs::write(dir.path().join(APP_SETTINGS_FILE), format!(r#"{{"updateChannel":"{}"}}"#, old)).unwrap();
            let legacy = load_settings(dir.path());
            assert_eq!(legacy.update_channel, UpdateChannel::Stable, "旧值 {} 应回落到正式版", old);
            assert!(!legacy.minimize_to_tray);
            assert!(!legacy.auto_start);
        }
        // 旧版文件只有 updateChannel（stable）：新字段取默认关闭
        fs::write(dir.path().join(APP_SETTINGS_FILE), r#"{"updateChannel":"stable"}"#).unwrap();
        let legacy = load_settings(dir.path());
        assert_eq!(legacy.update_channel, UpdateChannel::Stable);
        assert!(!legacy.minimize_to_tray);
        assert!(!legacy.auto_start);
        // 新字段类型不对时也退回默认，不影响其它字段
        fs::write(
            dir.path().join(APP_SETTINGS_FILE),
            r#"{"updateChannel":"beta","minimizeToTray":"yes","autoStart":1}"#,
        )
        .unwrap();
        let bad = load_settings(dir.path());
        assert_eq!(bad.update_channel, UpdateChannel::Beta);
        assert!(!bad.minimize_to_tray);
        assert!(!bad.auto_start);
        // 落盘的 JSON 同时带三个字段（站点端与宿主都按这些名字读）
        let body = fs::read_to_string(dir.path().join(APP_SETTINGS_FILE)).unwrap_or_default();
        assert!(body.contains("updateChannel") && body.contains("minimizeToTray") && body.contains("autoStart"));
        // 没有残留临时文件
        assert!(!dir.path().join(format!("{}.tmp", APP_SETTINGS_FILE)).exists());
    }

    fn release_json(tag: &str, prerelease: bool, draft: bool, assets: Vec<(&str, u64, Option<&str>)>) -> Value {
        serde_json::json!({
            "tag_name": tag,
            "prerelease": prerelease,
            "draft": draft,
            "html_url": format!("https://github.com/{}/releases/tag/{}", UPDATE_REPO, tag),
            "assets": assets.into_iter().map(|(name, size, digest)| {
                let mut v = serde_json::json!({
                    "name": name,
                    "size": size,
                    "browser_download_url": format!("https://github.com/{}/releases/download/{}/{}", UPDATE_REPO, tag, name),
                });
                if let Some(d) = digest {
                    v["digest"] = Value::String(format!("sha256:{}", d));
                }
                v
            }).collect::<Vec<_>>()
        })
    }

    #[test]
    fn picks_latest_applicable_release() {
        let cur = Version::parse("1.0.8-alpha").unwrap();
        let sha = "a".repeat(64);
        let list = vec![
            release_json("v1.0.8-alpha", true, false, vec![("FacesWorld-1.0.8-alpha-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.0.9-beta", true, false, vec![("FacesWorld-1.0.9-beta-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.0.8", false, false, vec![("1.0.8.exe", 100, Some(&sha))]),
        ];
        // 测试版通道：取版本号最高的 Rust 发布 1.0.9-beta（C# 的 1.0.8 被忽略）
        let picked = pick_latest_update(&cur, &list, UpdateChannel::Beta).unwrap();
        assert_eq!(picked.version.to_string(), "1.0.9-beta");
        assert!(picked.prerelease);
        // 正式版通道不接收预发布
        assert!(pick_latest_update(&cur, &list, UpdateChannel::Stable).is_none());

        // 当前是 1.1.0-alpha（v1.1.0 的测试版）：列表里有正式版 v1.1.0 与更高的测试版 v1.1.1-alpha
        let cur = Version::parse("1.1.0-alpha").unwrap();
        let list = vec![
            release_json("v1.1.0-alpha", true, false, vec![("FacesWorld-1.1.0-alpha-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.1.0", false, false, vec![("FacesWorld-1.1.0-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.1.1-alpha", true, false, vec![("FacesWorld-1.1.1-alpha-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.0.8", false, false, vec![("1.0.8.exe", 100, Some(&sha))]),
        ];
        // 测试版通道：取最高的 1.1.1-alpha
        assert_eq!(pick_latest_update(&cur, &list, UpdateChannel::Beta).unwrap().version.to_string(), "1.1.1-alpha");
        // 正式版通道：跳过预发布；列表里的正式版是 1.1.0，与当前同号且高于当前预发布 → 接收（转正）
        assert_eq!(pick_latest_update(&cur, &list, UpdateChannel::Stable).unwrap().version.to_string(), "1.1.0");
        // 一旦发布了正式版 1.1.0，测试版通道收到它（同号预发布 → 正式版）
        let only_stable = vec![
            release_json("v1.1.0-alpha", true, false, vec![("FacesWorld-1.1.0-alpha-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.1.0", false, false, vec![("FacesWorld-1.1.0-windows-x64-rust.exe", 100, Some(&sha))]),
        ];
        assert_eq!(pick_latest_update(&cur, &only_stable, UpdateChannel::Beta).unwrap().version.to_string(), "1.1.0");
        assert_eq!(pick_latest_update(&cur, &only_stable, UpdateChannel::Stable).unwrap().version.to_string(), "1.1.0");
        // 正式版通道同样收到修订版 1.1.1（1.1.0 的修订）与下一个版本号 1.2.0
        let patch_stable = vec![release_json("v1.1.1", false, false, vec![("FacesWorld-1.1.1-windows-x64-rust.exe", 100, Some(&sha))])];
        assert_eq!(pick_latest_update(&cur, &patch_stable, UpdateChannel::Stable).unwrap().version.to_string(), "1.1.1");
        assert_eq!(pick_latest_update(&cur, &patch_stable, UpdateChannel::Beta).unwrap().version.to_string(), "1.1.1");
        let minor_stable = vec![release_json("v1.2.0", false, false, vec![("FacesWorld-1.2.0-windows-x64-rust.exe", 100, Some(&sha))])];
        assert_eq!(pick_latest_update(&cur, &minor_stable, UpdateChannel::Stable).unwrap().version.to_string(), "1.2.0");
        assert_eq!(pick_latest_update(&cur, &minor_stable, UpdateChannel::Beta).unwrap().version.to_string(), "1.2.0");
    }

    #[test]
    fn channels_filter_release_versions() {
        let sha = "e".repeat(64);
        let asset = |v: &str| {
            let name = format!("FacesWorld-{}-windows-x64-rust.exe", v);
            (name, 100u64)
        };
        let mk = |tag: &str, pre: bool| {
            let a = asset(tag.trim_start_matches('v'));
            release_json(tag, pre, false, vec![(a.0.as_str(), a.1, Some(&sha))])
        };
        let cur = Version::parse("1.1.0").unwrap();
        // 修订号 C 变化（1.1.0 → 1.1.1，1.1.0 的修订）：正式版、测试版都更新
        let patch_only = vec![mk("v1.1.1", false)];
        assert_eq!(pick_latest_update(&cur, &patch_only, UpdateChannel::Stable).unwrap().version.to_string(), "1.1.1");
        assert_eq!(pick_latest_update(&cur, &patch_only, UpdateChannel::Beta).unwrap().version.to_string(), "1.1.1");
        // 版本号 B 增加（1.1.0 → 1.2.0，主题更新）：两个通道都更新
        let next_ver = vec![mk("v1.2.0", false)];
        assert_eq!(pick_latest_update(&cur, &next_ver, UpdateChannel::Stable).unwrap().version.to_string(), "1.2.0");
        assert_eq!(pick_latest_update(&cur, &next_ver, UpdateChannel::Beta).unwrap().version.to_string(), "1.2.0");
        // 应用位 A 增加（2.0.0）：两个通道都更新
        let major = vec![mk("v2.0.0", false)];
        for ch in [UpdateChannel::Stable, UpdateChannel::Beta] {
            assert_eq!(pick_latest_update(&cur, &major, ch).unwrap().version.to_string(), "2.0.0");
        }
        // 预发布（1.1.1-beta / 1.2.0-beta / 2.0.0-rc.1）：只有测试版接收
        let pre = vec![mk("v2.0.0-rc.1", true)];
        assert!(pick_latest_update(&cur, &pre, UpdateChannel::Stable).is_none());
        assert_eq!(pick_latest_update(&cur, &pre, UpdateChannel::Beta).unwrap().version.to_string(), "2.0.0-rc.1");
        // 列表里同时有正式版与更高预发布：正式版通道取最高的正式版，测试版取最高版本
        let mixed = vec![mk("v1.2.0", false), mk("v2.0.0-rc.1", true), mk("v1.1.1", false)];
        assert_eq!(pick_latest_update(&cur, &mixed, UpdateChannel::Stable).unwrap().version.to_string(), "1.2.0");
        assert_eq!(pick_latest_update(&cur, &mixed, UpdateChannel::Beta).unwrap().version.to_string(), "2.0.0-rc.1");
        // 再补一个正式版 2.0.0：正式版通道取正式版 2.0.0，测试版取更高的 2.1.0-rc.1
        let mixed2 = vec![mk("v2.0.0", false), mk("v2.1.0-rc.1", true), mk("v1.2.0", false)];
        assert_eq!(pick_latest_update(&cur, &mixed2, UpdateChannel::Stable).unwrap().version.to_string(), "2.0.0");
        assert_eq!(pick_latest_update(&cur, &mixed2, UpdateChannel::Beta).unwrap().version.to_string(), "2.1.0-rc.1");
        // 标记 prerelease 但 tag 没有预发布后缀的（1.2.0 标成 prerelease）：按预发布处理
        let flagged = vec![release_json("v1.2.0", true, false, vec![("FacesWorld-1.2.0-windows-x64-rust.exe", 100, Some(&sha))])];
        assert!(pick_latest_update(&cur, &flagged, UpdateChannel::Stable).is_none());
        assert!(pick_latest_update(&cur, &flagged, UpdateChannel::Beta).is_some());
    }

    #[test]
    fn ignores_csharp_only_releases() {
        let sha = "d".repeat(64);
        // 真实线上情况：当前是正式版 1.1.1；列表里有 C# 稳定版 v1.0.8（只有 1.0.8.exe，被忽略）、
        // 更早的 Rust 预览 v1.0.9-alpha（比当前旧）与自己的旧测试版 v1.1.0-alpha（更名前的测试版，比当前旧）
        // → 没有新版本，什么也不发生。
        let cur = Version::parse(CURRENT_VERSION).unwrap();
        let list = vec![
            release_json("v1.0.9-alpha", true, false, vec![
                ("FacesWorld-1.0.9-alpha-windows-x64-rust.exe", 100, Some(&sha)),
                ("1.0.9-alpha-macos-arm64.zip", 100, Some(&sha)),
                ("1.0.9-alpha-macos-x64.zip", 100, Some(&sha)),
            ]),
            release_json("v1.0.8", false, false, vec![("1.0.8.exe", 100, Some(&sha))]),
            release_json("v1.1.0-alpha", true, false, vec![
                ("FacesWorld-1.1.0-alpha-windows-x64-rust.exe", 100, Some(&sha)),
                ("1.1.0-alpha-macos-arm64.zip", 100, Some(&sha)),
                ("1.1.0-alpha-macos-x64.zip", 100, Some(&sha)),
            ]),
        ];
        assert!(pick_latest_update(&cur, &list, UpdateChannel::Beta).is_none());
        assert!(pick_latest_update(&cur, &list, UpdateChannel::Stable).is_none());
        // 当前正式版 v1.1.1 与更早的 v1.1.0（都已不新于当前）也不算新版本
        let with_same = {
            let mut l = list.clone();
            l.push(release_json("v1.1.0", false, false, vec![("FacesWorld-1.1.0-windows-x64-rust.exe", 100, Some(&sha))]));
            l.push(release_json("v1.1.1", false, false, vec![("FacesWorld-1.1.1-windows-x64-rust.exe", 100, Some(&sha))]));
            l
        };
        assert!(pick_latest_update(&cur, &with_same, UpdateChannel::Beta).is_none());
        assert!(pick_latest_update(&cur, &with_same, UpdateChannel::Stable).is_none());
        // 一旦发布了更高的版本（带 Rust 资产）：正式版通道只收正式版，测试版通道收更高的预发布
        let with_newer = {
            let mut l = list.clone();
            l.push(release_json("v1.1.2", false, false, vec![("FacesWorld-1.1.2-windows-x64-rust.exe", 100, Some(&sha))]));
            l.push(release_json("v1.1.3-alpha", true, false, vec![("FacesWorld-1.1.3-alpha-windows-x64-rust.exe", 100, Some(&sha))]));
            l
        };
        assert_eq!(pick_latest_update(&cur, &with_newer, UpdateChannel::Stable).unwrap().version.to_string(), "1.1.2");
        assert_eq!(pick_latest_update(&cur, &with_newer, UpdateChannel::Beta).unwrap().version.to_string(), "1.1.3-alpha");
    }

    #[test]
    fn no_update_when_current_is_latest_or_ahead() {
        let sha = "b".repeat(64);
        let cur = Version::parse("1.0.8-alpha").unwrap();
        let list = vec![
            release_json("v1.0.8-alpha", true, false, vec![("FacesWorld-1.0.8-alpha-windows-x64-rust.exe", 100, Some(&sha))]),
            release_json("v1.0.7", false, false, vec![("FacesWorld-1.0.7-windows-x64-rust.exe", 100, Some(&sha))]),
        ];
        for ch in [UpdateChannel::Stable, UpdateChannel::Beta] {
            assert!(pick_latest_update(&cur, &list, ch).is_none());
            assert!(pick_latest_update(&cur, &[], ch).is_none());
        }
        let drafts = vec![release_json("v9.9.9", false, true, vec![("FacesWorld-9.9.9-windows-x64-rust.exe", 100, Some(&sha))])];
        assert!(pick_latest_update(&cur, &drafts, UpdateChannel::Beta).is_none());
        // 稳定版当前：正式版通道忽略预发布，测试版接收
        let stable = Version::parse("1.0.8").unwrap();
        let only_pre = vec![release_json("v1.0.9-beta", true, false, vec![("FacesWorld-1.0.9-beta-windows-x64-rust.exe", 100, Some(&sha))])];
        assert!(pick_latest_update(&stable, &only_pre, UpdateChannel::Stable).is_none());
        assert!(pick_latest_update(&stable, &only_pre, UpdateChannel::Beta).is_some());
    }

    #[test]
    fn picks_platform_asset_by_name() {
        let sha = "c".repeat(64);
        let rel = pick_latest_update(
            &Version::parse("1.0.8-alpha").unwrap(),
            &[release_json(
                "v1.0.9",
                false,
                false,
                vec![
                    ("FacesWorld-1.0.9-windows-x64-rust.exe", 1000, Some(&sha)),
                    ("1.0.9-macos-arm64.zip", 2000, Some(&sha)),
                    ("1.0.9-macos-x64.zip", 3000, Some(&sha)),
                    ("1.0.9.exe", 4000, Some(&sha)),
                ],
            )],
            UpdateChannel::Beta,
        )
        .unwrap();
        assert_eq!(select_asset(&rel, Platform::WindowsX64).unwrap().name, "FacesWorld-1.0.9-windows-x64-rust.exe");
        assert_eq!(select_asset(&rel, Platform::MacArm64).unwrap().name, "1.0.9-macos-arm64.zip");
        assert_eq!(select_asset(&rel, Platform::MacX64).unwrap().name, "1.0.9-macos-x64.zip");
    }

    #[test]
    fn picks_linux_asset_by_name_and_ignores_wrong_arch() {
        let sha = "c".repeat(64);
        let rel = pick_latest_update(
            &Version::parse("1.1.0").unwrap(),
            &[release_json(
                "v1.2.0",
                false,
                false,
                vec![
                    ("FacesWorld-1.2.0-windows-x64-rust.exe", 1000, Some(&sha)),
                    ("1.2.0-macos-arm64.zip", 2000, Some(&sha)),
                    ("1.2.0-macos-x64.zip", 3000, Some(&sha)),
                    ("1.2.0-linux-x64.tar.gz", 4000, Some(&sha)),
                    ("1.2.0-linux-arm64.tar.gz", 5000, Some(&sha)),
                ],
            )],
            UpdateChannel::Stable,
        )
        .unwrap();
        assert_eq!(select_asset(&rel, Platform::LinuxX64).unwrap().name, "1.2.0-linux-x64.tar.gz");
        assert_eq!(select_asset(&rel, Platform::LinuxArm64).unwrap().name, "1.2.0-linux-arm64.tar.gz");
        // 只有 Linux 资产的 Rust 发布也应被识别
        let linux_only = ReleaseInfo {
            tag: "v1.2.0".to_string(),
            version: Version::parse("1.2.0").unwrap(),
            prerelease: false,
            html_url: String::new(),
            assets: vec![ReleaseAsset {
                name: "1.2.0-linux-x64.tar.gz".to_string(),
                size: 4000,
                digest_sha256: Some(sha),
                download_url: "https://example.test/1.2.0-linux-x64.tar.gz".to_string(),
            }],
        };
        assert!(is_rust_release(&linux_only));
        assert!(select_asset(&linux_only, Platform::LinuxX64).is_some());
        assert!(select_asset(&linux_only, Platform::WindowsX64).is_none());
        assert!(select_asset(&linux_only, Platform::MacArm64).is_none());
        // 没有摘要 / http 地址：Linux 也不接收
        let mut bad = linux_only.clone();
        bad.assets[0].digest_sha256 = None;
        assert!(select_asset(&bad, Platform::LinuxX64).is_none());
        let mut insecure = linux_only.clone();
        insecure.assets[0].download_url = "http://example.test/1.2.0-linux-x64.tar.gz".to_string();
        assert!(select_asset(&insecure, Platform::LinuxX64).is_none());
    }

    #[test]
    fn rejects_unverifiable_asset() {
        let rel = pick_latest_update(
            &Version::parse("1.0.8-alpha").unwrap(),
            &[release_json(
                "v1.0.9",
                false,
                false,
                vec![
                    ("FacesWorld-1.0.9-windows-x64-rust.exe", 1000, None),
                    ("1.0.9-macos-arm64.zip", 2000, None),
                ],
            )],
            UpdateChannel::Beta,
        )
        .unwrap();
        // 没有 SHA-256 的资产不安装（宁可不更新，也不装无法校验的包）
        assert!(select_asset(&rel, Platform::WindowsX64).is_none());
        assert!(select_asset(&rel, Platform::MacArm64).is_none());
    }

    #[test]
    fn verifies_size_and_digest() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.bin");
        fs::write(&p, b"hello").unwrap();
        let mut h = Sha256::new();
        h.update(b"hello");
        let sha: String = h.finalize().iter().map(|b| format!("{:02x}", b)).collect();
        assert!(verify_download(&p, 5, &sha).is_ok());
        assert!(verify_download(&p, 5, &sha.to_uppercase()).is_ok());
        assert!(verify_download(&p, 6, &sha).is_err());
        assert!(verify_download(&p, 5, &"0".repeat(64)).is_err());
    }

    #[test]
    fn current_binary_version_is_parseable() {
        let v = Version::parse(CURRENT_VERSION).expect("CARGO_PKG_VERSION 应可解析");
        assert_eq!(v.to_string(), CURRENT_VERSION);
    }

    /// 用本地回环 HTTP 服务验证流式下载 + 大小/摘要校验 + 失败清理（不访问外网）。
    #[test]
    fn downloads_and_verifies_from_local_http() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;
        let payload: Vec<u8> = (0u32..50_000).map(|i| (i % 251) as u8).collect();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = payload.clone();
        let server = std::thread::spawn(move || {
            // 处理两次请求：一次完整、一次截断
            for truncate in [false, true] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let data: &[u8] = if truncate { &body[..1000] } else { &body };
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    data.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(data);
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("updates").join("pkg.bin");
        let url = format!("http://{}/pkg.bin", addr);
        let expected_size = payload.len() as u64;
        let (size, digest) = download_and_hash(&url, &dest, expected_size).unwrap();
        assert_eq!(size, expected_size);
        let mut h = Sha256::new();
        h.update(&payload);
        let sha: String = h.finalize().iter().map(|b| format!("{:02x}", b)).collect();
        assert_eq!(digest, sha);
        assert!(verify_download(&dest, expected_size, &sha).is_ok());

        // 截断的响应：大小不符 → 失败并删除半成品
        let dest2 = dir.path().join("updates").join("bad.bin");
        let err = download_and_hash(&url, &dest2, expected_size).unwrap_err();
        assert!(err.contains("大小不符"), "unexpected error: {}", err);
        assert!(!dest2.exists());
        server.join().unwrap();
    }

    /// 联网验证：真实 GitHub Release 列表可解析、真实资产可下载且大小/SHA-256 与 digest 一致。
    /// 默认不跑（`cargo test -- --ignored live_download_roundtrip`）。
    #[test]
    #[ignore]
    fn live_download_roundtrip() {
        let releases = fetch_releases().expect("fetch releases");
        let cur = Version::parse(CURRENT_VERSION).unwrap();
        let latest = pick_latest_update(&cur, &releases, UpdateChannel::Beta);
        println!("current={} latest_applicable={:?}", cur, latest.as_ref().map(|r| r.version.to_string()));
        // 无论当前是否已是最新，都选一个带 macOS arm64 zip 的真实发布来验证下载与摘要
        let target = releases
            .iter()
            .filter_map(|r| {
                let tag = r.get("tag_name")?.as_str()?;
                let version = Version::parse(tag)?;
                let assets = r
                    .get("assets")?
                    .as_array()?
                    .iter()
                    .filter_map(asset_from_json)
                    .collect::<Vec<_>>();
                Some(ReleaseInfo { tag: tag.to_string(), version, prerelease: false, html_url: String::new(), assets })
            })
            .find(|r| r.assets.iter().any(|a| a.name.ends_with("-macos-arm64.zip")))
            .expect("no release with macos arm64 zip");
        let asset = select_asset(&target, Platform::MacArm64).expect("arm64 asset");
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join(&asset.name);
        println!("downloading {} ({} bytes) from {}", asset.name, asset.size, asset.download_url);
        let (size, digest) = download_and_hash(&asset.download_url, &dest, asset.size).expect("download");
        assert_eq!(size, asset.size);
        verify_download(&dest, asset.size, asset.digest_sha256.as_deref().unwrap()).expect("digest");
        assert_eq!(digest, asset.digest_sha256.clone().unwrap());
        println!("verified {} sha256={}", size, digest);
    }

    #[test]
    fn pending_marker_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let ready = ReadyUpdate {
            version: Version::parse("1.0.9").unwrap(),
            asset_name: "pkg".to_string(),
            path: dir.path().join("pkg"),
            sha256: "f".repeat(64),
        };
        mark_install_started(dir.path(), &ready);
        assert!(dir.path().join(PENDING_MARKER).exists());
        // 没有安装记录时读取返回 None
        assert!(last_install_info(dir.path()).is_none());
        note_pending_marker(dir.path());
        assert!(!dir.path().join(PENDING_MARKER).exists());
        // 更新后验证：安装记录被保留到 last-install.json，带 from / to / asset / installedAt
        let info = last_install_info(dir.path()).expect("last-install.json should exist");
        assert_eq!(info["from"], CURRENT_VERSION);
        assert_eq!(info["to"], "1.0.9");
        assert_eq!(info["asset"], "pkg");
        let at = info["installedAt"].as_str().expect("installedAt");
        assert!(at.ends_with('Z') && at.len() == 20, "installedAt={}", at);
    }

    #[test]
    fn update_check_states_and_timestamp() {
        // idle / checking 状态序列化：给站点设置页的状态接口用
        let idle = UpdateCheck::idle();
        let j = idle.to_json();
        assert_eq!(j["state"], "idle");
        assert_eq!(j["current"], CURRENT_VERSION);
        assert!(j["latest"].is_null());
        assert!(j["error"].is_null());
        assert!(j["checkedAt"].is_null());
        let checking = UpdateCheck::checking();
        assert_eq!(checking.state, "checking");
        // 时间戳是 RFC 3339（YYYY-MM-DDTHH:MM:SSZ），长度固定 20
        let now = now_utc_rfc3339();
        assert_eq!(now.len(), 20, "now={}", now);
        assert!(now.ends_with('Z'));
        assert_eq!(&now[4..5], "-");
        assert_eq!(&now[10..11], "T");
        assert!(now[..4].parse::<u32>().unwrap() >= 2024);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_update_script_quotes_paths() {
        let s = mac_update_script(Path::new("/tmp/a b/update.zip"), Path::new("/Applications/Face's World.app")).unwrap();
        assert!(s.contains("'/tmp/a b/update.zip'"));
        assert!(s.contains("'/Applications/Face'\\''s World.app'"));
        assert!(s.contains("ditto -x -k"));
        assert!(s.contains("/usr/bin/open"));
    }

    #[test]
    fn linux_update_script_quotes_paths() {
        let s = linux_update_script(
            Path::new("/tmp/a b/1.2.0-linux-x64.tar.gz"),
            Path::new("/opt/Face's World/FacesWorld"),
        )
        .unwrap();
        assert!(s.starts_with("#!/bin/sh\n"));
        assert!(s.contains("TAR='/tmp/a b/1.2.0-linux-x64.tar.gz'"));
        assert!(s.contains("EXE='/opt/Face'\\''s World/FacesWorld'"));
        assert!(s.contains("DIR='/opt/Face'\\''s World'"));
        assert!(s.contains("tar -xzf \"$TAR\" -C \"$TMP\""));
        assert!(s.contains("NEW=\"$(find \"$TMP\" -maxdepth 2 -type f -name FacesWorld | head -n 1)\""));
        assert!(s.contains("mv -f \"$STAGED\" \"$EXE\""));
        // 不覆盖用户数据目录：脚本里不出现 rm -rf 数据路径，也不碰 resourcepacks / window.json
        assert!(!s.contains("resourcepacks"));
        assert!(!s.contains("window.json"));
        assert!(!s.contains("rm -rf \"$DIR"));
        #[cfg(target_os = "linux")]
        {
        // 用真实 sh 做语法检查（只在 Linux 上执行；Windows 没有 /bin/sh）
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("update.sh");
        fs::write(&path, &s).unwrap();
        let out = std::process::Command::new("/bin/sh").args(["-n"]).arg(&path).output().unwrap();
        assert!(out.status.success(), "sh -n failed: {}", String::from_utf8_lossy(&out.stderr));
        }
    }
}

// 开机自启（共享模块）：把「当前可执行文件路径」登记到各平台的用户级自启位置。
//
//   · Windows：HKCU\Software\Microsoft\Windows\CurrentVersion\Run 下的字符串值 FacesWorld
//   · macOS：  ~/Library/LaunchAgents/cc.gn0.facesworld.autostart.plist（RunAtLoad）
//
// 只用用户级位置：不需要管理员权限，也不改系统级配置。开启/关闭都是幂等的：
// 重复开启只覆盖同一个值/文件；关闭时只删自己的条目，不碰其他程序的登记。
//
// 开关本身存在 state_dir/app-settings.json 的 autoStart 字段（见 update.rs），
// 这里只负责把设置落到系统上。启动时宿主会按设置重新同步一次：
// 可执行文件换了位置（例如从绿色版改装成安装版）时，自启登记会跟着更新。

#[cfg(any(target_os = "macos", test))]
use std::path::Path;

/// Windows：当前用户 Run 键下的值名（也是注册表项里的标识）。
#[cfg(any(target_os = "windows", test))]
pub const WINDOWS_VALUE_NAME: &str = "FacesWorld";
/// macOS：LaunchAgent 的标签与文件名前缀。
#[cfg(any(target_os = "macos", test))]
pub const MAC_LAUNCH_AGENT_LABEL: &str = "cc.gn0.facesworld.autostart";

/// 当前可执行文件的绝对路径（解析符号链接失败时退回原路径）。
pub fn current_exe_path() -> String {
    let exe = std::env::current_exe().unwrap_or_default();
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    exe.to_string_lossy().into_owned()
}

/// Windows 的 Run 值：路径含空格时加引号（Run 项按命令行解析）。
#[cfg(any(target_os = "windows", test))]
pub fn windows_run_command(exe: &str) -> String {
    if exe.contains(' ') && !(exe.starts_with('"') && exe.ends_with('"')) {
        format!("\"{}\"", exe)
    } else {
        exe.to_string()
    }
}

/// macOS LaunchAgent plist。RunAtLoad 让登录时自动启动；ProcessType 用 Interactive
/// 避免 App Nap 限制界面刷新。XML 特殊字符做转义，路径里有 & 或 < 也不会写坏 plist。
#[cfg(any(target_os = "macos", test))]
pub fn launch_agent_plist(exe: &str) -> String {
    fn xml_escape(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        for c in s.chars() {
            match c {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&apos;"),
                _ => out.push(c),
            }
        }
        out
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
    <key>Label</key>\n\
    <string>{label}</string>\n\
    <key>ProgramArguments</key>\n\
    <array>\n\
        <string>{exe}</string>\n\
    </array>\n\
    <key>RunAtLoad</key>\n\
    <true/>\n\
    <key>ProcessType</key>\n\
    <string>Interactive</string>\n\
</dict>\n\
</plist>\n",
        label = MAC_LAUNCH_AGENT_LABEL,
        exe = xml_escape(exe)
    )
}

/// macOS：LaunchAgent 的 plist 路径（用户主目录下）。
#[cfg(any(target_os = "macos", test))]
pub fn mac_launch_agent_path(home: &Path) -> std::path::PathBuf {
    home.join("Library")
        .join("LaunchAgents")
        .join(format!("{}.plist", MAC_LAUNCH_AGENT_LABEL))
}

/// 把开机自启设置落到系统上。enabled=false 时移除登记；本来就不存在也算成功。
#[cfg(target_os = "windows")]
pub fn apply(enabled: bool) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe {
        if enabled {
            let exe = current_exe_path();
            if exe.is_empty() {
                return Err("无法确定可执行文件路径".to_string());
            }
            let value = windows_run_command(&exe);
            let key = wide(RUN_KEY);
            let mut hkey = HKEY::default();
            let r = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(key.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut hkey,
                None,
            );
            if r != ERROR_SUCCESS {
                return Err(format!("打开开机自启注册表项失败（错误 {}）", r.0));
            }
            let name = wide(WINDOWS_VALUE_NAME);
            let data = wide(&value);
            let bytes = std::slice::from_raw_parts(data.as_ptr() as *const u8, data.len() * 2);
            let w = RegSetValueExW(hkey, PCWSTR(name.as_ptr()), None, REG_SZ, Some(bytes));
            let _ = RegCloseKey(hkey);
            if w != ERROR_SUCCESS {
                return Err(format!("写入开机自启注册表值失败（错误 {}）", w.0));
            }
            Ok(())
        } else {
            // 键不存在：本来就没有自启项，算成功
            let key = wide(RUN_KEY);
            let mut hkey = HKEY::default();
            let r = RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(key.as_ptr()),
                None,
                KEY_SET_VALUE,
                &mut hkey,
            );
            if r != ERROR_SUCCESS {
                return Ok(());
            }
            let name = wide(WINDOWS_VALUE_NAME);
            // 值不存在（ERROR_FILE_NOT_FOUND）同样算成功
            let _ = RegDeleteValueW(hkey, PCWSTR(name.as_ptr()));
            let _ = RegCloseKey(hkey);
            Ok(())
        }
    }
}

/// macOS：写 / 删 ~/Library/LaunchAgents 下的 plist。
#[cfg(target_os = "macos")]
pub fn apply(enabled: bool) -> Result<(), String> {
    let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
        return Err("无法确定用户主目录".to_string());
    };
    let plist = mac_launch_agent_path(&home);
    if enabled {
        let exe = current_exe_path();
        if exe.is_empty() {
            return Err("无法确定可执行文件路径".to_string());
        }
        if let Some(dir) = plist.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("创建 LaunchAgents 目录失败：{}", e))?;
        }
        std::fs::write(&plist, launch_agent_plist(&exe))
            .map_err(|e| format!("写入开机自启配置失败：{}", e))?;
        Ok(())
    } else {
        match std::fs::remove_file(&plist) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("移除开机自启配置失败：{}", e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_run_command_quotes_paths_with_spaces() {
        assert_eq!(
            windows_run_command(r"C:\Apps\FacesWorld\FacesWorld.exe"),
            r"C:\Apps\FacesWorld\FacesWorld.exe"
        );
        assert_eq!(
            windows_run_command(r"C:\Program Files\Face's World\FacesWorld.exe"),
            "\"C:\\Program Files\\Face's World\\FacesWorld.exe\""
        );
        // 已经带引号的不重复加
        assert_eq!(windows_run_command("\"C:\\A B\\x.exe\""), "\"C:\\A B\\x.exe\"");
    }

    #[test]
    fn launch_agent_plist_has_run_at_load_and_escapes_xml() {
        let body = launch_agent_plist("/Applications/Face's World.app/Contents/MacOS/FacesWorld");
        assert!(body.contains("<key>RunAtLoad</key>"));
        assert!(body.contains("<true/>"));
        assert!(body.contains(&format!("<string>{}</string>", MAC_LAUNCH_AGENT_LABEL)));
        // 撇号在 XML 里被转义成 &apos;，plist 解析后还原为原来的路径
        assert!(body.contains("/Applications/Face&apos;s World.app/Contents/MacOS/FacesWorld"));
        let tricky = launch_agent_plist("/Users/a&b/<x>/FacesWorld");
        assert!(tricky.contains("/Users/a&amp;b/&lt;x&gt;/FacesWorld"));
        assert!(!tricky.contains("<x>"));
    }

    #[test]
    fn mac_launch_agent_path_is_under_home_library() {
        let p = mac_launch_agent_path(Path::new("/Users/test"));
        assert_eq!(
            p,
            Path::new("/Users/test/Library/LaunchAgents/cc.gn0.facesworld.autostart.plist")
        );
    }
}

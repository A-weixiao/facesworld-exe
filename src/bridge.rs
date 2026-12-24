// 宿主 ↔ 网页的桥：注入脚本常量与主题载荷。

use serde_json::json;

use crate::theme::UiTheme;

/// 从网页读取标题、账户与 CSS 变量。只读不写。
pub const THEME_PROBE_SCRIPT: &str = r#"
(function () {
  try {
    var cs = getComputedStyle(document.documentElement);
    var probeEl = document.createElement('span');
    probeEl.style.display = 'none';
    document.documentElement.appendChild(probeEl);
    function norm(name, fallback) {
      var raw = cs.getPropertyValue(name).trim();
      if (!raw) return fallback;
      try {
        probeEl.style.color = '';
        probeEl.style.color = raw;
        if (!probeEl.style.color) return fallback;
        return getComputedStyle(probeEl).color || fallback;
      } catch (e) {
        return fallback;
      }
    }
    var bg = norm('--bg-nav', 'rgb(26, 26, 26)');
    var text = norm('--text-primary', 'rgb(212, 212, 212)');
    var border = norm('--border-light', 'rgb(42, 42, 42)');
    probeEl.remove();
    var acc = document.querySelector('.account-area .acc-name');
    var av = document.querySelector('.account-area .acc-avatar');
    return JSON.stringify({
      title: document.title || '',
      loggedIn: !!document.querySelector('.account-area .acc-user'),
      name: acc ? acc.textContent.trim() : '',
      avatar: av ? (av.currentSrc || av.src || '') : '',
      theme: { bg: bg, text: text, border: border },
      colorScheme: document.documentElement.getAttribute('data-theme') || ''
    });
  } catch (e) {
    return JSON.stringify({ title: document.title || '' });
  }
})()
"#;

/// 观察主题 / 标题变化，合并 80ms 内的多次变动后通知宿主。
pub const THEME_WATCHER_SCRIPT: &str = r#"
(function () {
  if (window.__fwTitlebarWatcher) return 'exists';
  window.__fwTitlebarWatcher = true;
  var pending = null;
  function notify() {
    if (pending) clearTimeout(pending);
    pending = setTimeout(function () {
      pending = null;
      try { window.chrome.webview.postMessage({ type: 'fw:probe' }); } catch (e) {}
    }, 80);
  }
  new MutationObserver(notify).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'style', 'class']
  });
  var head = document.head || document.documentElement;
  new MutationObserver(notify).observe(head, { childList: true, subtree: true, characterData: true });
  var titleEl = document.querySelector('title');
  if (titleEl) {
    new MutationObserver(notify).observe(titleEl, { childList: true, characterData: true, subtree: true });
  }
  return 'ok';
})()
"#;

/// 等账户区渲染出来再通知宿主（账户区从无到有只报一次）。
pub const ACCOUNT_WATCHER_SCRIPT: &str = r#"
(function () {
  if (window.__fwAccountWatcher) return 'exists';
  window.__fwAccountWatcher = true;
  var timer = null;
  function report() {
    try {
      var user = document.querySelector('.account-area .acc-user');
      var btn = document.querySelector('.account-area .acc-btn');
      if (!user && !btn) return;
      if (window.__fwAccountReported) return;
      window.__fwAccountReported = true;
      window.chrome.webview.postMessage({ type: 'fw:account' });
    } catch (e) {}
  }
  new MutationObserver(function () {
    if (timer) return;
    timer = setTimeout(function () { timer = null; report(); }, 120);
  }).observe(document.body, { childList: true, subtree: true });
  report();
  return 'ok';
})()
"#;

/// 启动时在页面里取头像（fetch 同源图片 → data URI → window.__fwAvatar），
/// 宿主轮询读取。避免 ExecuteScriptAsync 把 Promise 序列化成 {}。
pub const AVATAR_START_SCRIPT: &str = r#"
(function () {
  try {
    var user = window.fw && window.fw.getCurrentUser ? window.fw.getCurrentUser() : null;
    if (!user) {
      window.__fwAvatar = { state: 'none', data: '', diag: 'no-currentUser' };
      return 'started';
    }
    var url = user.avatar_url || '';
    if (!url) {
      var r = window.fw.roles;
      if (r && r.avatarsById && user.id != null) url = r.avatarsById[user.id] || '';
      if (!url && r && r.avatars) url = r.avatars[user.username] || '';
    }
    if (!url) {
      window.__fwAvatar = { state: 'none', data: '', diag: 'roles=' + (window.fw.roles ? 'yes' : 'no') };
      return 'started';
    }
    fetch(url, { credentials: 'same-origin' })
      .then(function (resp) {
        if (!resp.ok) throw new Error('http-' + resp.status);
        return resp.blob();
      })
      .then(function (blob) {
        return new Promise(function (resolve, reject) {
          var fr = new FileReader();
          fr.onload = function () { resolve(fr.result); };
          fr.onerror = function () { reject(new Error('read')); };
          fr.readAsDataURL(blob);
        });
      })
      .then(function (dataUri) { window.__fwAvatar = { state: 'ok', data: dataUri }; })
      .catch(function (e) { window.__fwAvatar = { state: 'err', data: String(e && e.message) }; });
    return 'started';
  } catch (e) {
    window.__fwAvatar = { state: 'err', data: String(e && e.message) };
    return 'started';
  }
})()
"#;

pub const AVATAR_POLL_SCRIPT: &str =
    "(function(){ return JSON.stringify(window.__fwAvatar || {state:'none',data:''}); })()";

/// 点击标题栏账户区时在维基页里执行：已登录进个人主页，未登录弹站点登录框。
pub const ACCOUNT_CLICK_SCRIPT: &str = r#"
(function () {
  try {
    var u = document.querySelector('.account-area .acc-user');
    if (u && u.href) { location.href = u.href; return 'profile'; }
    var login = document.getElementById('accLogin');
    if (login) { login.click(); return 'login'; }
    if (window.fw && window.fw.openAuth) { window.fw.openAuth('login'); return 'login'; }
    return 'none';
  } catch (e) { return 'error:' + e.message; }
})()
"#;

pub const SITE_LOGOUT_SCRIPT: &str = r#"
(function () {
  try {
    if (window.fw && window.fw.logout) { window.fw.logout(); return 'logout'; }
    fetch('/api/account/logout', { method: 'POST', credentials: 'same-origin' })
      .then(function () { location.reload(); });
    return 'fetch';
  } catch (e) { return 'error:' + e.message; }
})()
"#;

/// 关窗前读取编辑器未保存改动数（只认生产包无条件挂载的 __fwHostState）。
pub const DIRTY_COUNT_SCRIPT: &str =
    "(function(){try{var h=window.__fwHostState;if(h) return String(h.dirtyCount||0);var w=window.__fwWorkbench;if(w&&w.workbench) return String(w.workbench.dirtyCount||0);return 'unknown';}catch(e){return 'unknown';}})()";

/// 编辑器消息通道：需要主题 / 打开站点登录框 / 站点退出登录。
pub fn handle_editor_message(raw: &str) -> EditorMessage {
    if raw.contains("fw:need-theme") {
        return EditorMessage::NeedTheme;
    }
    if raw.contains("fw:open-site-auth") {
        let mode = if raw.contains("register") { "register" } else { "login" };
        return EditorMessage::OpenSiteAuth(mode);
    }
    if raw.contains("fw:site-logout") {
        return EditorMessage::SiteLogout;
    }
    if raw.contains("fw:saved") {
        return EditorMessage::Saved;
    }
    EditorMessage::Ignored
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditorMessage {
    NeedTheme,
    OpenSiteAuth(&'static str),
    SiteLogout,
    /// 编辑器刚完成一次保存（用于在自动更新被未保存改动暂缓后，重新尝试安装）。
    Saved,
    Ignored,
}

/// 维基消息通道：主题/标题变化、账户区出现、站点登录完成。
pub fn handle_wiki_message(raw: &str) -> WikiMessage {
    if raw.contains("fw:probe") {
        return WikiMessage::Probe;
    }
    if raw.contains("fw:account") {
        return WikiMessage::Account;
    }
    if raw.contains("fw:site-auth-done") {
        return WikiMessage::SiteAuthDone;
    }
    WikiMessage::Ignored
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WikiMessage {
    Probe,
    Account,
    SiteAuthDone,
    Ignored,
}

/// 推给编辑器的主题载荷：{ bg, bgHover, text, textMuted, border, isLight }，颜色为 #rrggbb。
pub fn theme_payload(theme: &UiTheme) -> String {
    json!({
        "bg": theme.bg.hex(),
        "bgHover": theme.bg_hover.hex(),
        "text": theme.text.hex(),
        "textMuted": theme.text_muted.hex(),
        "border": theme.border.hex(),
        "isLight": theme.is_light_bg,
    })
    .to_string()
}

/// 应用内注入的少量样式：只做美化（隐藏网页右上角账户区），不做布局适配。
pub const APP_STYLES: &str = r#"
/* 隐藏网页右上角的账户区。标题栏已经提供账户入口。 */
.site-header .account-area { display: none !important; }

/* 账户区消失后让 header 标题居中回到视觉中心。 */
.site-header .header-center { margin: 0 auto !important; }
"#;

pub fn app_styles_script() -> String {
    format!(
        "(function(){{var id='__fw_app_styles';var old=document.getElementById(id);if(old)old.remove();var s=document.createElement('style');s.id=id;s.textContent={};document.head.appendChild(s);return 'ok';}})()",
        serde_json::to_string(APP_STYLES).unwrap_or_else(|_| "\"\"".to_string())
    )
}

/// 维基页面文档创建时注入：把本地服务端口与令牌写进 sessionStorage（不放 URL）。
pub fn wiki_bootstrap_script(port: u16, token: &str) -> String {
    format!(
        "(function(){{try{{sessionStorage.setItem('fw:hostPort','{port}');sessionStorage.setItem('fw:hostToken','{token}');}}catch(e){{}}}})();"
    )
}

/// 编辑器页面文档创建时注入：令牌写入 sessionStorage 的 fw:editorToken。
pub fn editor_bootstrap_script(token: &str) -> String {
    format!(
        "(function(){{try{{sessionStorage.setItem('fw:editorToken','{token}');}}catch(e){{}}}})();"
    )
}

/// macOS（WKWebView / wry）兼容层：把 WebView2 的 window.chrome.webview.postMessage
/// 转发到 wry 注入的 window.ipc.postMessage（字符串经 JSON 序列化）。
/// 编辑器前端与站点脚本里既有的 `window.chrome.webview.postMessage({...})` 因此
/// 不需要任何改动即可在 macOS 上工作。
pub const MAC_HOST_SHIM_SCRIPT: &str = r#"
(function () {
  if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) return 'exists';
  try {
    var api = {
      postMessage: function (msg) {
        var text;
        if (typeof msg === 'string') text = msg;
        else {
          try { text = JSON.stringify(msg); } catch (e) { text = String(msg); }
        }
        if (window.ipc && typeof window.ipc.postMessage === 'function') {
          window.ipc.postMessage(text);
        }
      },
      addEventListener: function (type, handler) {
        if (type !== 'message' || typeof handler !== 'function') return;
        window.__fwHostMessageHandler = handler;
      },
      removeEventListener: function (type, handler) {
        if (type === 'message' && window.__fwHostMessageHandler === handler) window.__fwHostMessageHandler = null;
      }
    };
    window.chrome = window.chrome || {};
    window.chrome.webview = api;
    return 'installed';
  } catch (e) { return 'error:' + e.message; }
})();
"#;

/// 站点登录框脚本：先清理上一轮监听，装 authchange 一次性监听，再调 fw.openAuth(mode)。
pub fn open_site_auth_script(token: &str, mode: &str) -> String {
    format!(
        r#"(function () {{
  try {{
    if (!window.fw || !window.fw.openAuth) {{ return 'no-openAuth'; }}
    if (typeof window.__fwAuthCleanup === 'function') {{
      try {{ window.__fwAuthCleanup(); }} catch (e) {{}}
    }}
    window.__fwAuthToken = '{token}';
    function onAuthChange() {{
      if (window.__fwAuthToken !== '{token}') return;
      window.__fwAuthToken = '';
      if (typeof window.__fwAuthCleanup === 'function') {{ window.__fwAuthCleanup(); }}
      try {{ window.chrome.webview.postMessage({{ type: 'fw:site-auth-done' }}); }} catch (e) {{}}
    }}
    window.__fwAuthCleanup = function () {{
      window.removeEventListener('authchange', onAuthChange);
      window.__fwAuthCleanup = null;
    }};
    window.addEventListener('authchange', onAuthChange);
    window.fw.openAuth('{mode}');
    return 'opened';
  }} catch (e) {{ return 'error:' + e.message; }}
}})()"#
    )
}

/// 兜底清理：超时后作废这一轮登录监听。
pub const AUTH_CLEANUP_SCRIPT: &str =
    "(function(){window.__fwAuthToken='';if (typeof window.__fwAuthCleanup === 'function') { window.__fwAuthCleanup(); }})()";

/// 编辑器启动失败 / 维基加载失败时的兜底页面。
pub fn fallback_html(title: &str, message: &str, retry_url: &str) -> String {
    let title = html_encode(title);
    let message = html_encode(message);
    let retry = retry_url.replace('\'', "\\'");
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><style>\
html,body{{height:100%;margin:0}}\
body{{background:#141414;color:#c0c0c0;font-family:'Microsoft YaHei',sans-serif;display:flex;align-items:center;justify-content:center;text-align:center}}\
h1{{font-size:1.2rem;color:#d4d4d4;font-weight:normal;margin:0 0 14px}}\
p{{font-size:.9rem;line-height:1.9;margin:0;white-space:pre-wrap}}\
button{{margin-top:22px;padding:8px 26px;background:#1a1a1a;color:#b0b0b0;border:1px solid #3a3a3a;border-radius:4px;cursor:pointer;font-family:inherit;font-size:.9rem}}\
button:hover{{background:#2d2d2d;color:#e0e0e0}}\
</style></head><body><div><h1>{title}</h1><p>{message}</p>\
<button onclick=\"location.href='{retry}'\">重试</button></div></body></html>"
    )
}

pub fn html_encode(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// 判断 URL 是否属于本应用所服务的站点（含子站）。后缀匹配，防形似域名。
pub fn is_site_url(url: &str, site_host: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or(authority);
    let host = host.split(':').next().unwrap_or(host).to_ascii_lowercase();
    let site = site_host.to_ascii_lowercase();
    host == site || host.ends_with(&format!(".{}", site))
}

/// 从 home URL 推导子站地址（sandbox. / download. / admin. / other.）。
pub fn sub_url(home_url: &str, prefix: &str) -> String {
    let Some((scheme, rest)) = home_url.split_once("://") else {
        return home_url.to_string();
    };
    let (authority, tail) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let mut host = authority.to_string();
    let lower = host.to_ascii_lowercase();
    for p in ["sandbox.", "download.", "admin.", "other."] {
        if lower.starts_with(p) {
            host = host[p.len()..].to_string();
            break;
        }
    }
    format!("{}://{}.{}{}", scheme, prefix, host, tail)
}

/// 站点菜单项：(文案, 动作, 是否当前)。
pub fn site_menu_items(home_url: &str, editor_mode: bool) -> Vec<(&'static str, String, bool)> {
    let host = home_url
        .split_once("://")
        .map(|(_, r)| r.split(['/', '?', '#']).next().unwrap_or(""))
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let current = ["sandbox", "download", "admin", "other"]
        .iter()
        .find(|p| host.starts_with(&format!("{}.", p)))
        .copied()
        .unwrap_or("");
    let base = home_url.trim_end_matches('/');
    vec![
        ("主站", home_url.to_string(), current.is_empty()),
        ("沙盒站", sub_url(home_url, "sandbox"), current == "sandbox"),
        ("下载站", sub_url(home_url, "download"), current == "download"),
        ("职员站", sub_url(home_url, "admin"), current == "admin"),
        ("其他站点", sub_url(home_url, "other"), current == "other"),
        ("页面搜索", format!("{}/search", base), false),
        ("用户搜索", format!("{}/users", base), false),
        (
            if editor_mode { "回到维基" } else { "打开编辑器" },
            String::new(),
            false,
        ),
    ]
}

/// 资源包文件名判定：.zip / .fwpack（忽略查询串与大小写）。
pub fn is_pack_file(path_or_url: &str) -> bool {
    if path_or_url.trim().is_empty() {
        return false;
    }
    let name = path_or_url
        .split(['?', '#'])
        .next()
        .unwrap_or(path_or_url)
        .to_ascii_lowercase();
    name.ends_with(".zip") || name.ends_with(".fwpack")
}

/// 从 URL 末段猜资源包文件名；拿不到就用 pack.zip。
pub fn guess_pack_name(uri: &str) -> String {
    let rest = uri
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(uri);
    let path = rest.split(['?', '#']).next().unwrap_or(rest);
    let path = path.split_once('/').map(|(_, p)| p).unwrap_or(path);
    let name = path.rsplit('/').next().unwrap_or("").trim();
    if name.is_empty() {
        "pack.zip".to_string()
    } else {
        name.to_string()
    }
}

/// 去掉文件名里 Windows 不允许的字符（中文保留），空名回退 pack.zip。
pub fn sanitize_file_name(name: &str) -> String {
    let invalid = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let cleaned: String = name
        .chars()
        .map(|c| {
            if invalid.contains(&c) || (c as u32) < 0x20 {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        "pack.zip".to_string()
    } else {
        cleaned
    }
}

/// 不冲突的落盘路径：name.zip 已存在就用 name (2).zip、name (3).zip…
pub fn unique_pack_path(dir: &std::path::Path, file_name: &str) -> std::path::PathBuf {
    let safe = sanitize_file_name(file_name);
    let candidate = dir.join(&safe);
    if !candidate.exists() {
        return candidate;
    }
    let stem = std::path::Path::new(&safe)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "pack".to_string());
    let ext = std::path::Path::new(&safe)
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for i in 2..1000 {
        let c = dir.join(format!("{} ({}){}", stem, i, ext));
        if !c.exists() {
            return c;
        }
    }
    dir.join(format!("{}-{}{}", stem, timestamp_compact(), ext))
}

#[cfg(windows)]
fn timestamp_compact() -> String {
    let st = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!(
        "{:04}{:02}{:02}{:02}{:02}{:02}",
        st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond
    )
}

/// 非 Windows 平台（macOS）：UTC 时间 YYYYMMDDhhmmss，仅用于下载文件重名时的后缀。
#[cfg(not(windows))]
fn timestamp_compact() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{:04}{:02}{:02}{:02}{:02}{:02}", year, month, d, h, m, s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_site_url_matches_host_and_subdomains_only() {
        let site = "facesworld.gn0.cc";
        assert!(is_site_url("https://facesworld.gn0.cc/wiki", site));
        assert!(is_site_url("https://sandbox.facesworld.gn0.cc/", site));
        assert!(is_site_url("http://FACESWORLD.GN0.CC:8080/x", site));
        assert!(!is_site_url("https://facesworld.gn0.cc.evil.com/", site));
        assert!(!is_site_url("https://evilfacesworld.gn0.cc/", site));
        assert!(!is_site_url("file:///C:/Windows/win.ini", site));
        assert!(!is_site_url("javascript:alert(1)", site));
        assert!(!is_site_url("", site));
    }

    #[test]
    fn sub_url_strips_existing_prefix() {
        assert_eq!(sub_url("https://facesworld.gn0.cc", "sandbox"), "https://sandbox.facesworld.gn0.cc");
        assert_eq!(
            sub_url("https://admin.facesworld.gn0.cc/a?b=1", "download"),
            "https://download.facesworld.gn0.cc/a?b=1"
        );
    }

    #[test]
    fn site_menu_marks_current() {
        let items = site_menu_items("https://facesworld.gn0.cc", false);
        assert_eq!(items.len(), 8);
        assert_eq!(items[0].0, "主站");
        assert!(items[0].2);
        assert_eq!(items[1].1, "https://sandbox.facesworld.gn0.cc");
        assert_eq!(items[5].1, "https://facesworld.gn0.cc/search");
        assert_eq!(items[7].0, "打开编辑器");
        let sandbox = site_menu_items("https://sandbox.facesworld.gn0.cc", true);
        assert!(sandbox[1].2);
        assert!(!sandbox[0].2);
        assert_eq!(sandbox[7].0, "回到维基");
    }

    #[test]
    fn pack_file_detection() {
        assert!(is_pack_file("theme.zip"));
        assert!(is_pack_file("https://facesworld.gn0.cc/dl/x.ZIP?token=1"));
        assert!(is_pack_file("a.fwpack"));
        assert!(!is_pack_file("notes.txt"));
        assert!(!is_pack_file("zip"));
        assert!(!is_pack_file(""));
    }

    #[test]
    fn guess_and_sanitize_names() {
        assert_eq!(guess_pack_name("https://x.test/dl/my%20pack.zip?x=1"), "my%20pack.zip");
        assert_eq!(guess_pack_name("https://x.test/"), "pack.zip");
        assert_eq!(sanitize_file_name("a<b>:c/d\\e|f?g*h.zip"), "a_b__c_d_e_f_g_h.zip");
        assert_eq!(sanitize_file_name("   "), "pack.zip");
        assert_eq!(sanitize_file_name("中文主题.zip"), "中文主题.zip");
    }

    #[test]
    fn unique_pack_path_avoids_collisions() {
        let dir = std::env::temp_dir().join(format!("fw-unique-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("theme.zip"), b"x").unwrap();
        std::fs::write(dir.join("theme (2).zip"), b"x").unwrap();
        let p = unique_pack_path(&dir, "theme.zip");
        assert_eq!(p.file_name().unwrap().to_string_lossy(), "theme (3).zip");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn editor_messages() {
        assert_eq!(handle_editor_message("{\"type\":\"fw:need-theme\"}"), EditorMessage::NeedTheme);
        assert_eq!(
            handle_editor_message("{\"type\":\"fw:open-site-auth\",\"mode\":\"register\"}"),
            EditorMessage::OpenSiteAuth("register")
        );
        assert_eq!(
            handle_editor_message("{\"type\":\"fw:open-site-auth\",\"mode\":\"login\"}"),
            EditorMessage::OpenSiteAuth("login")
        );
        assert_eq!(handle_editor_message("{\"type\":\"fw:site-logout\"}"), EditorMessage::SiteLogout);
    assert_eq!(handle_editor_message("{\"type\":\"fw:saved\"}"), EditorMessage::Saved);
        assert_eq!(handle_editor_message("{}"), EditorMessage::Ignored);
    }

    #[test]
    fn wiki_messages() {
        assert_eq!(handle_wiki_message("{\"type\":\"fw:probe\"}"), WikiMessage::Probe);
        assert_eq!(handle_wiki_message("{\"type\":\"fw:account\"}"), WikiMessage::Account);
        assert_eq!(handle_wiki_message("{\"type\":\"fw:site-auth-done\"}"), WikiMessage::SiteAuthDone);
        assert_eq!(handle_wiki_message("{\"type\":\"other\"}"), WikiMessage::Ignored);
    }

    #[test]
    fn theme_payload_shape() {
        let p = theme_payload(&UiTheme::DARK);
        let v: serde_json::Value = serde_json::from_str(&p).unwrap();
        assert_eq!(v["bg"], "#1a1a1a");
        assert_eq!(v["bgHover"], "#2d2d2d");
        assert_eq!(v["text"], "#d4d4d4");
        assert_eq!(v["textMuted"], "#888888");
        assert_eq!(v["border"], "#3a3a3a");
        assert_eq!(v["isLight"], false);
    }

    #[test]
    fn scripts_embed_token_and_port() {
        let s = wiki_bootstrap_script(12345, "abcd");
        assert!(s.contains("'fw:hostPort','12345'"));
        assert!(s.contains("'fw:hostToken','abcd'"));
        let e = editor_bootstrap_script("abcd");
        assert!(e.contains("'fw:editorToken','abcd'"));
        let a = open_site_auth_script("tok123", "register");
        assert!(a.contains("window.fw.openAuth('register')"));
        assert!(a.contains("'tok123'"));
        assert!(a.contains("fw:site-auth-done"));
    }

    #[test]
    fn dirty_script_checks_production_hook_first() {
        assert!(DIRTY_COUNT_SCRIPT.contains("window.__fwHostState"));
        assert!(DIRTY_COUNT_SCRIPT.contains("window.__fwWorkbench"));
        assert!(DIRTY_COUNT_SCRIPT.contains("'unknown'"));
    }

    #[test]
    fn fallback_html_escapes() {
        let h = fallback_html("<b>t</b>", "a & b", "https://x.test/");
        assert!(h.contains("&lt;b&gt;t&lt;/b&gt;"));
        assert!(h.contains("a &amp; b"));
        assert!(h.contains("location.href='https://x.test/'"));
    }
}

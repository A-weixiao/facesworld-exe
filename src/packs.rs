// 资源包：用户可安装的样式 / 脚本扩展（Rust 版，行为对齐 src/ResourcePacks.cs）
//
// 一个资源包就是一个 zip（或一个目录），根上有 pack.json：
//   { "id", "name", "version", "author", "description",
//     "site": { "css": [...], "js": [...] }, "app": { "css": [...], "js": [...] } }
//
// zip 解压到各平台的用户数据目录 FacesWorld/packs/<包名>-<内容哈希>/，用内容哈希做目录名：
//   Windows：%LOCALAPPDATA%\FacesWorld\packs\
//   macOS：  ~/Library/Application Support/FacesWorld/packs/
//   Linux：  ${XDG_DATA_HOME:-~/.local/share}/FacesWorld/packs/

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PackAssets {
    #[serde(alias = "Css", alias = "CSS", deserialize_with = "null_to_empty_vec")]
    pub css: Vec<String>,
    #[serde(alias = "Js", alias = "JS", deserialize_with = "null_to_empty_vec")]
    pub js: Vec<String>,
}

fn null_to_empty_vec<'de, D>(d: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<String>>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PackManifest {
    #[serde(alias = "Id", alias = "ID")]
    pub id: String,
    #[serde(alias = "Name", alias = "NAME")]
    pub name: String,
    #[serde(alias = "Version", alias = "VERSION")]
    pub version: String,
    #[serde(alias = "Author", alias = "AUTHOR")]
    pub author: String,
    #[serde(alias = "Description", alias = "DESCRIPTION")]
    pub description: String,
    #[serde(alias = "Site", alias = "SITE", deserialize_with = "null_to_default")]
    pub site: PackAssets,
    #[serde(alias = "App", alias = "APP", deserialize_with = "null_to_default")]
    pub app: PackAssets,
}

/// 宽松解析 pack.json：去注释（// 与 /* */）、去尾逗号，大小写不敏感的字段名由 serde alias 处理。
/// 大小写不敏感的字段名、去尾逗号、去注释（宽松 JSON）。
pub fn parse_manifest_lenient(text: &str) -> Option<PackManifest> {
    let cleaned = strip_json_leniency(text);
    serde_json::from_str::<PackManifest>(&cleaned).ok()
}

fn strip_json_leniency(src: &str) -> String {
    // 第一遍：去注释（保留字符串内容）
    let mut no_comments = String::with_capacity(src.len());
    let chars: Vec<char> = src.chars().collect();
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            no_comments.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
            no_comments.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            continue;
        }
        no_comments.push(c);
        i += 1;
    }
    // 第二遍：去尾逗号（逗号后只跟空白再跟 } 或 ]）
    let nc: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(nc.len());
    in_string = false;
    escaped = false;
    for idx in 0..nc.len() {
        let c = nc[idx];
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        if c == '"' {
            in_string = true;
            out.push(c);
            continue;
        }
        if c == ',' {
            let mut j = idx + 1;
            while j < nc.len() && nc[j].is_whitespace() {
                j += 1;
            }
            if j < nc.len() && (nc[j] == '}' || nc[j] == ']') {
                continue; // 丢弃尾逗号
            }
        }
        out.push(c);
    }
    out
}

fn null_to_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Clone)]
pub struct LoadedPack {
    pub manifest: PackManifest,
    pub directory: String,
    pub source_path: String,
    pub error: Option<String>,
    pub content_hash: String,
}

impl LoadedPack {
    pub fn ok(&self) -> bool {
        self.error.is_none()
    }
}

pub struct ResourcePackStore {
    pub packs_dir: PathBuf,
    cache_dir: PathBuf,
    packs: Mutex<Vec<LoadedPack>>,
}

impl ResourcePackStore {
    pub fn new(base_dir: &Path) -> Self {
        let cache_dir = local_app_data().join("FacesWorld").join("packs");
        Self::with_cache_dir(base_dir, cache_dir)
    }

    pub fn with_cache_dir(base_dir: &Path, cache_dir: PathBuf) -> Self {
        Self {
            packs_dir: base_dir.join("resourcepacks"),
            cache_dir,
            packs: Mutex::new(Vec::new()),
        }
    }

    pub fn packs(&self) -> Vec<LoadedPack> {
        self.packs.lock().map(|p| p.clone()).unwrap_or_default()
    }

    pub fn count(&self) -> usize {
        self.packs.lock().map(|p| p.len()).unwrap_or(0)
    }

    /// 重新扫描 resourcepacks 目录。单个包出错不影响其他包。
    pub fn reload(&self) {
        let mut result: Vec<LoadedPack> = Vec::new();
        if fs::create_dir_all(&self.packs_dir).is_err() {
            if let Ok(mut g) = self.packs.lock() {
                g.clear();
            }
            return;
        }

        // 1. 目录形态：resourcepacks/<name>/pack.json
        for entry in safe_read_dir(&self.packs_dir) {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let manifest_path = dir.join("pack.json");
            if !manifest_path.is_file() {
                continue;
            }
            result.push(self.load_from_directory(&dir, &manifest_path));
        }

        // 2. zip 形态：resourcepacks/*.zip
        for entry in safe_read_dir(&self.packs_dir) {
            let file = entry.path();
            if !file.is_file() {
                continue;
            }
            let is_zip = file
                .extension()
                .map(|e| e.to_string_lossy().eq_ignore_ascii_case("zip"))
                .unwrap_or(false);
            if !is_zip {
                continue;
            }
            result.push(self.load_from_zip(&file));
        }

        // 3. 按 id 去重：成功的排前面（稳定排序），同 id 先到的生效。
        let mut ok_packs: Vec<LoadedPack> = result.iter().filter(|p| p.ok()).cloned().collect();
        let err_packs: Vec<LoadedPack> = result.iter().filter(|p| !p.ok()).cloned().collect();
        ok_packs.extend(err_packs);

        let mut deduped: Vec<LoadedPack> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for p in ok_packs {
            let key = if p.manifest.id.is_empty() {
                p.source_path.clone()
            } else {
                p.manifest.id.clone()
            };
            let lower = key.to_lowercase();
            if seen.iter().any(|s| s == &lower) {
                continue;
            }
            seen.push(lower);
            deduped.push(p);
        }

        if let Ok(mut g) = self.packs.lock() {
            *g = deduped;
        }
    }

    fn load_from_directory(&self, dir: &Path, manifest_path: &Path) -> LoadedPack {
        let dir_str = path_string(dir);
        match (|| -> Result<LoadedPack, String> {
            let text = fs::read_to_string(manifest_path).map_err(|e| e.to_string())?;
            let manifest: PackManifest =
                parse_manifest_lenient(&text).ok_or_else(|| "pack.json 解析失败".to_string())?;
            if manifest.id.trim().is_empty() {
                return Err("pack.json 缺少 id".to_string());
            }
            if let Some(bad) = validate_manifest(&manifest, dir) {
                return Err(bad);
            }
            let hash = compute_content_hash(dir, &manifest, manifest_path);
            Ok(LoadedPack {
                manifest,
                directory: dir_str.clone(),
                source_path: dir_str.clone(),
                error: None,
                content_hash: hash,
            })
        })() {
            Ok(p) => p,
            Err(msg) => self.error_pack(dir, dir, &msg),
        }
    }

    fn load_from_zip(&self, zip_path: &Path) -> LoadedPack {
        let result = (|| -> Result<LoadedPack, String> {
            let hash = hash_file(zip_path).map_err(|e| format!("解压失败：{}", e))?;
            let name = zip_path
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let target = self.cache_dir.join(format!("{}-{}", safe_name(&name), hash));
            let manifest_path = target.join("pack.json");
            if !target.is_dir() || !manifest_path.is_file() {
                extract_to(zip_path, &target).map_err(|e| format!("解压失败：{}", e))?;
            }
            let target_str = path_string(&target);
            if !manifest_path.is_file() {
                return Ok(self.error_pack(&target, zip_path, "压缩包根目录缺少 pack.json"));
            }
            let text = match fs::read_to_string(&manifest_path) {
                Ok(t) => t,
                Err(e) => return Ok(self.error_pack(&target, zip_path, &format!("解压失败：{}", e))),
            };
            let manifest: PackManifest = match parse_manifest_lenient(&text) {
                Some(m) => m,
                None => return Ok(self.error_pack(&target, zip_path, "pack.json 解析失败")),
            };
            if manifest.id.trim().is_empty() {
                return Ok(self.error_pack(&target, zip_path, "pack.json 缺少 id"));
            }
            if let Some(bad) = validate_manifest(&manifest, &target) {
                return Ok(self.error_pack(&target, zip_path, &bad));
            }
            Ok(LoadedPack {
                manifest,
                directory: target_str,
                source_path: path_string(zip_path),
                error: None,
                content_hash: hash,
            })
        })();
        match result {
            Ok(p) => p,
            Err(msg) => {
                let target = self.cache_dir.clone();
                self.error_pack(&target, zip_path, &msg)
            }
        }
    }

    fn error_pack(&self, dir: &Path, source: &Path, message: &str) -> LoadedPack {
        let name = source
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        LoadedPack {
            manifest: PackManifest {
                id: name.clone(),
                name,
                ..Default::default()
            },
            directory: path_string(dir),
            source_path: path_string(source),
            error: Some(message.to_string()),
            content_hash: String::new(),
        }
    }

    /// 按 id 取包内文件的真实路径。找不到或越界返回 None。
    pub fn resolve_file(&self, pack_id: &str, relative: &str) -> Option<PathBuf> {
        let pack = {
            let g = self.packs.lock().ok()?;
            g.iter()
                .find(|p| p.ok() && p.manifest.id.eq_ignore_ascii_case(pack_id))
                .cloned()
        }?;
        let rel = relative.replace('/', std::path::MAIN_SEPARATOR_STR);
        if rel.contains("..") {
            return None;
        }
        let root = normalize_path(Path::new(&pack.directory));
        let full = root.join(rel);
        let full = normalize_path(&full);
        if !path_starts_with_ignore_case(&full, &root) {
            return None;
        }
        if !full.is_file() {
            return None;
        }
        Some(full)
    }
}

/// 每用户应用数据根目录：
///   Windows: %LOCALAPPDATA%
///   macOS:   ~/Library/Application Support
///   Linux:   $XDG_DATA_HOME（缺省或非绝对路径时 ~/.local/share）
pub fn local_app_data() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        return home.join("Library").join("Application Support");
    }
    #[cfg(target_os = "linux")]
    {
        return linux_data_home(
            std::env::var_os("XDG_DATA_HOME").map(PathBuf::from),
            std::env::var_os("HOME").map(PathBuf::from),
        );
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    }
}

/// Linux XDG 数据根目录：XDG_DATA_HOME 必须是绝对路径才生效，否则回落到 ~/.local/share。
/// 没有 HOME 时退回当前目录，保证程序仍能启动（与 Windows 缺少 LOCALAPPDATA 时一致）。
#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn linux_data_home(xdg_data_home: Option<PathBuf>, home: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = xdg_data_home {
        if dir.is_absolute() && !dir.as_os_str().is_empty() {
            return dir;
        }
    }
    match home {
        Some(home) if !home.as_os_str().is_empty() => home.join(".local").join("share"),
        _ => PathBuf::from("."),
    }
}

pub fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn path_starts_with_ignore_case(full: &Path, root: &Path) -> bool {
    let root_s = root.to_string_lossy().to_lowercase();
    let full_s = full.to_string_lossy().to_lowercase();
    let prefix = if root_s.ends_with(std::path::MAIN_SEPARATOR) {
        root_s
    } else {
        format!("{}{}", root_s, std::path::MAIN_SEPARATOR)
    };
    full_s.starts_with(&prefix)
}

fn safe_read_dir(dir: &Path) -> Vec<fs::DirEntry> {
    match fs::read_dir(dir) {
        Ok(rd) => {
            let mut v: Vec<fs::DirEntry> = rd.flatten().collect();
            v.sort_by_key(|e| e.file_name());
            v
        }
        Err(_) => Vec::new(),
    }
}

fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut f = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(hex_prefix(&digest, 6))
}

fn hex_prefix(bytes: &[u8], n: usize) -> String {
    let mut s = String::with_capacity(n * 2);
    for b in bytes.iter().take(n) {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn compute_content_hash(dir: &Path, manifest: &PackManifest, manifest_path: &Path) -> String {
    let mut sb = String::new();
    match hash_file(manifest_path) {
        Ok(h) => sb.push_str(&h),
        Err(_) => sb.push_str("nomanifest"),
    }
    let mut declared: Vec<&str> = Vec::new();
    for group in [&manifest.site, &manifest.app] {
        declared.extend(group.css.iter().map(|s| s.as_str()));
        declared.extend(group.js.iter().map(|s| s.as_str()));
    }
    for rel in declared {
        let full = dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if full.is_file() {
            if let Ok(h) = hash_file(&full) {
                sb.push(':');
                sb.push_str(&h);
            }
        }
    }
    let digest = Sha256::digest(sb.as_bytes());
    hex_prefix(&digest, 6)
}

fn safe_name(name: &str) -> String {
    let lower = name.to_lowercase();
    let mut out = String::new();
    let mut last_dash = false;
    for ch in lower.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-' {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    if out.is_empty() {
        "pack".to_string()
    } else {
        out
    }
}

fn validate_manifest(m: &PackManifest, dir: &Path) -> Option<String> {
    // ^[a-z0-9][a-z0-9-]{0,63}$
    let id = &m.id;
    let mut chars = id.chars();
    let first_ok = matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit());
    let rest_ok = chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !first_ok || !rest_ok || id.len() > 64 {
        return Some("id 只能用小写字母、数字和连字符（不能以连字符开头，最长 64）".to_string());
    }
    for (group, assets) in [("site", &m.site), ("app", &m.app)] {
        for rel in assets.css.iter().chain(assets.js.iter()) {
            if rel.trim().is_empty() {
                continue;
            }
            if rel.contains("..") {
                return Some(format!("{} 里的路径不能包含 ..", group));
            }
            let full = dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            if !full.is_file() {
                return Some(format!("{} 里声明的文件不存在：{}", group, rel));
            }
        }
    }
    None
}

fn extract_to(zip_path: &Path, target: &Path) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|e| e.to_string())?;
    // 纯词法规范化：不用 canonicalize，避免 8.3 短路径（如 ADMINI~1）与长路径比较不一致。
    let root = normalize_path(target);
    let root_prefix = {
        let mut s = root.to_string_lossy().into_owned();
        if !s.ends_with(std::path::MAIN_SEPARATOR) {
            s.push(std::path::MAIN_SEPARATOR);
        }
        s
    };
    let file = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let raw_name = entry.name().to_string();
        // 目录条目（以 / 结尾或名字为空）跳过
        let file_name = entry.enclosed_name().map(|p| p.to_path_buf());
        let is_dir_entry = raw_name.is_empty() || raw_name.ends_with('/') || raw_name.ends_with('\\');
        if is_dir_entry {
            continue;
        }
        // 用 zip 2.x 的 enclosed_name 做越界检查：它已经拒绝 .. 与绝对路径。
        // 为了保持与 C# 版一致的行为，还要再检查一次目标路径是否落在 root 内。
        let rel = match file_name {
            Some(p) => p,
            None => return Err(format!("压缩包内含非法路径：{}", raw_name)),
        };
        let rel = sanitize_zip_rel(&raw_name).unwrap_or(rel);
        let dest = target.join(&rel);
        let dest_full = normalize_path(&dest);
        let dest_s = dest_full.to_string_lossy().to_lowercase();
        if !dest_s.starts_with(&root_prefix.to_lowercase()) {
            return Err(format!("压缩包内含非法路径：{}", raw_name));
        }
        if let Some(parent) = dest_full.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = fs::File::create(&dest_full).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        out.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 把 zip 里的相对路径转成安全的相对路径：拒绝盘符、根路径、`..`。
/// 返回 None 时使用 zip crate 自己的 enclosed_name。
fn sanitize_zip_rel(raw: &str) -> Option<PathBuf> {
    let name = raw.replace('\\', "/");
    let name = name.trim_start_matches('/');
    let mut out = PathBuf::new();
    for part in name.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return None;
        }
        out.push(part);
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

/// 规范化路径（不要求路径存在）：处理 `.` 与 `..` 段。
fn normalize_path(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 包内文件列表（相对路径用正斜杠，排序）。
#[allow(dead_code)]
pub fn list_files(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(root, &p, out);
            } else if let Ok(rel) = p.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    walk(dir, dir, &mut out);
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fw-packs-test-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_pack(dir: &Path, id: &str, manifest_extra: &str) {
        fs::create_dir_all(dir).unwrap();
        let manifest = format!(
            r#"{{"id":"{}","name":"测试包","version":"1.2.3","site":{{"css":["site.css"],"js":[]}},"app":{{"css":["app.css"],"js":["app.js"]}}{}}}"#,
            id, manifest_extra
        );
        fs::write(dir.join("pack.json"), manifest).unwrap();
        fs::write(dir.join("site.css"), "body{color:red}").unwrap();
        fs::write(dir.join("app.css"), ".app{}").unwrap();
        fs::write(dir.join("app.js"), "console.log(1)").unwrap();
    }

    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = fs::File::create(path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap();
    }

    #[test]
    fn loads_directory_pack_and_computes_rev() {
        let base = temp_base("dir");
        let store = ResourcePackStore::with_cache_dir(&base, base.join("cache"));
        write_pack(&base.join("resourcepacks").join("my-pack"), "my-pack", "");
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 1);
        assert!(packs[0].ok(), "error: {:?}", packs[0].error);
        assert_eq!(packs[0].manifest.id, "my-pack");
        assert_eq!(packs[0].manifest.version, "1.2.3");
        assert_eq!(packs[0].manifest.site.css, vec!["site.css"]);
        assert_eq!(packs[0].manifest.app.js, vec!["app.js"]);
        assert_eq!(packs[0].content_hash.len(), 12);
        // 改内容后指纹必须变化
        let rev1 = packs[0].content_hash.clone();
        fs::write(base.join("resourcepacks").join("my-pack").join("site.css"), "body{color:blue}").unwrap();
        store.reload();
        assert_ne!(store.packs()[0].content_hash, rev1);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn invalid_packs_are_listed_with_error_without_breaking_others() {
        let base = temp_base("err");
        let store = ResourcePackStore::with_cache_dir(&base, base.join("cache"));
        write_pack(&base.join("resourcepacks").join("good"), "good", "");
        // 坏 JSON
        let bad = base.join("resourcepacks").join("badjson");
        fs::create_dir_all(&bad).unwrap();
        fs::write(bad.join("pack.json"), "{not json").unwrap();
        // 缺文件
        let missing = base.join("resourcepacks").join("missing");
        fs::create_dir_all(&missing).unwrap();
        fs::write(
            missing.join("pack.json"),
            r#"{"id":"missing","site":{"css":["nope.css"],"js":[]},"app":{"css":[],"js":[]}}"#,
        )
        .unwrap();
        // 非法 id
        let badid = base.join("resourcepacks").join("badid");
        fs::create_dir_all(&badid).unwrap();
        fs::write(badid.join("pack.json"), r#"{"id":"Bad_ID","site":{},"app":{}}"#).unwrap();
        // 路径穿越
        let trav = base.join("resourcepacks").join("trav");
        fs::create_dir_all(&trav).unwrap();
        fs::write(trav.join("pack.json"), r#"{"id":"trav","site":{"css":["../good/site.css"],"js":[]}}"#).unwrap();
        // 没有 pack.json 的目录被忽略
        fs::create_dir_all(base.join("resourcepacks").join("empty")).unwrap();
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 5, "good + 4 bad, empty ignored");
        let good = packs.iter().find(|p| p.manifest.id == "good").unwrap();
        assert!(good.ok());
        let badjson = packs.iter().find(|p| p.manifest.id == "badjson").unwrap();
        assert_eq!(badjson.error.as_deref(), Some("pack.json 解析失败"));
        let missing = packs.iter().find(|p| p.manifest.id == "missing").unwrap();
        assert!(missing.error.as_deref().unwrap().contains("nope.css"));
        // 出错的包与 C# 的 ErrorPack 一致：id 退回为来源名（目录名），错误原因保留
        let badid = packs.iter().find(|p| p.manifest.id == "badid").unwrap();
        assert!(badid.error.as_deref().unwrap().contains("id 只能"));
        let trav = packs.iter().find(|p| p.manifest.id == "trav").unwrap();
        assert!(trav.error.as_deref().unwrap().contains(".."));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn directory_wins_over_zip_with_same_id() {
        let base = temp_base("dedupe");
        let store = ResourcePackStore::with_cache_dir(&base, base.join("cache"));
        let rp = base.join("resourcepacks");
        write_pack(&rp.join("dup"), "dup", "");
        let manifest = r#"{"id":"dup","name":"zip版","site":{"css":["site.css"],"js":[]},"app":{"css":[],"js":[]}}"#;
        make_zip(&rp.join("dup.zip"), &[("pack.json", manifest.as_bytes()), ("site.css", b"x")]);
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0].manifest.name, "测试包");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn zip_pack_extracts_to_cache_and_serves_files() {
        let base = temp_base("zip");
        let cache = base.join("cache");
        let store = ResourcePackStore::with_cache_dir(&base, cache.clone());
        let rp = base.join("resourcepacks");
        fs::create_dir_all(&rp).unwrap();
        let manifest = r#"{"id":"zip-pack","name":"ZIP 包","version":"0.1.0","site":{"css":["site.css"],"js":[]},"app":{"css":[],"js":[]}}"#;
        make_zip(&rp.join("zip-pack.zip"), &[("pack.json", manifest.as_bytes()), ("site.css", b"body{}"), ("sub/extra.txt", b"hi")]);
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 1);
        assert!(packs[0].ok(), "{:?}", packs[0].error);
        assert!(Path::new(&packs[0].directory).starts_with(&cache));
        let file = store.resolve_file("zip-pack", "sub/extra.txt").expect("resolved");
        assert_eq!(fs::read_to_string(file).unwrap(), "hi");
        // 大小写不敏感
        assert!(store.resolve_file("ZIP-PACK", "site.css").is_some());
        // 越界与不存在
        assert!(store.resolve_file("zip-pack", "../zip-pack.zip").is_none());
        assert!(store.resolve_file("zip-pack", "nope.css").is_none());
        assert!(store.resolve_file("nope", "site.css").is_none());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn zip_slip_entry_is_rejected() {
        let base = temp_base("slip");
        let cache = base.join("cache");
        let store = ResourcePackStore::with_cache_dir(&base, cache.clone());
        let rp = base.join("resourcepacks");
        fs::create_dir_all(&rp).unwrap();
        let manifest = r#"{"id":"evil","site":{"css":[],"js":[]},"app":{"css":[],"js":[]}}"#;
        make_zip(&rp.join("evil.zip"), &[("pack.json", manifest.as_bytes()), ("../../escaped.txt", b"pwned")]);
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 1);
        assert!(!packs[0].ok());
        assert!(packs[0].error.as_deref().unwrap().contains("解压失败"));
        assert!(!base.join("escaped.txt").exists(), "must not write outside cache");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn zip_without_manifest_reports_error() {
        let base = temp_base("nomanifest");
        let store = ResourcePackStore::with_cache_dir(&base, base.join("cache"));
        let rp = base.join("resourcepacks");
        fs::create_dir_all(&rp).unwrap();
        make_zip(&rp.join("empty.zip"), &[("readme.txt", b"hello")]);
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0].error.as_deref(), Some("压缩包根目录缺少 pack.json"));
        assert_eq!(packs[0].manifest.id, "empty");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn manifest_accepts_comments_trailing_commas_and_case() {
        // 与 C# 版 JsonOpts 的宽松解析对齐：大小写不敏感 + 尾逗号 + 注释
        let base = temp_base("lenient");
        let store = ResourcePackStore::with_cache_dir(&base, base.join("cache"));
        let dir = base.join("resourcepacks").join("lenient");
        fs::create_dir_all(&dir).unwrap();
        let manifest = "{\n  // 注释\n  \"Id\": \"lenient\",\n  \"Name\": \"宽松\",\n  \"Site\": { \"Css\": [\"site.css\",], \"Js\": [] },\n  \"App\": { \"Css\": [], \"Js\": [] },\n}";
        fs::write(dir.join("pack.json"), manifest).unwrap();
        fs::write(dir.join("site.css"), "x").unwrap();
        store.reload();
        let packs = store.packs();
        assert_eq!(packs.len(), 1);
        assert!(packs[0].ok(), "{:?}", packs[0].error);
        assert_eq!(packs[0].manifest.id, "lenient");
        assert_eq!(packs[0].manifest.name, "宽松");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn missing_directory_yields_empty_store() {
        let base = temp_base("missingdir");
        let store = ResourcePackStore::with_cache_dir(&base.join("does-not-exist"), base.join("cache"));
        store.reload();
        assert!(store.packs().is_empty());
        assert!(store.packs_dir.is_dir());
        let _ = fs::remove_dir_all(&base);
    }
}

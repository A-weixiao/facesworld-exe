// 构建脚本：
//   1. 把 editor/src/dist 下的编辑器产物生成成一个内嵌资源表
//      （HTML/JS/CSS 全部打进 exe，不落盘）。
//   2. Windows GNU 目标下把 WebView2Loader.dll 复制到可执行文件旁边。
//      Linux 同样内嵌编辑器资源，但 WebKitGTK 由系统提供，不需要附带 DLL。

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn find_loader() -> Option<PathBuf> {
    let cargo_home = env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join(".cargo")))?;
    let src = cargo_home.join("registry").join("src");
    let entries = fs::read_dir(&src).ok()?;
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").ok()?.as_str() {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "x86",
        _ => return None,
    };
    for index in entries.flatten() {
        let index_path = index.path();
        let crates = match fs::read_dir(&index_path) {
            Ok(c) => c,
            Err(_) => continue,
        };
        for krate in crates.flatten() {
            let name = krate.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("webview2-com-sys-") {
                let candidate = krate.path().join(arch).join("WebView2Loader.dll");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn collect_assets(dir: &Path, root: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let p = e.path();
        if p.is_dir() {
            collect_assets(&p, root, out);
        } else if let Ok(rel) = p.strip_prefix(root) {
            let key = rel.to_string_lossy().replace('\\', "/");
            out.push((key, fs::canonicalize(&p).unwrap_or(p.clone())));
        }
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    // 仓库根就是 crate 根：编辑器产物在 <根>/editor/src/dist。
    let dist = manifest_dir.join("editor").join("src").join("dist");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", dist.display());

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    // ---- 内嵌编辑器资源 ----
    let mut assets: Vec<(String, PathBuf)> = Vec::new();
    if dist.join("index.html").is_file() {
        collect_assets(&dist, &dist, &mut assets);
    } else {
        println!("cargo:warning=editor/src/dist/index.html 缺失：请先在 editor/ 下运行 npm run build，否则编辑器视图无法打开");
    }
    let mut code = String::new();
    code.push_str("// 由 build.rs 生成：内嵌的编辑器产物（路径相对 dist，正斜杠）。\n");
    code.push_str("pub static EMBEDDED_ASSETS: &[(&str, &[u8])] = &[\n");
    for (key, path) in &assets {
        code.push_str(&format!(
            "    ({:?}, include_bytes!({:?})),\n",
            key,
            path.to_string_lossy()
        ));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("embedded_assets.rs"), code).unwrap();

    // ---- Windows GNU 目标的 WebView2Loader.dll ----
    // Linux GNU 目标（target_env = "gnu"）不需要也不能复制 Windows 的加载器。
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
    {
        if let Some(dll) = find_loader() {
            // OUT_DIR = target/<profile>/build/<pkg>-<hash>/out，profile 目录是第 4 级祖先
            let profile_dir = out_dir.ancestors().nth(4).map(|p| p.to_path_buf());
            if let Some(profile_dir) = profile_dir {
                let _ = fs::copy(&dll, profile_dir.join("WebView2Loader.dll"));
                let deps = profile_dir.join("deps");
                if deps.is_dir() {
                    let _ = fs::copy(&dll, deps.join("WebView2Loader.dll"));
                }
            }
        }
    }
}

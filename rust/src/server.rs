// Face's World 编辑器 —— 本地资源服务与接口转发（Rust 版，行为对齐 src/EditorServer.cs）
//
// 只监听 127.0.0.1 的随机端口：
//   GET /__editor/...   内嵌编辑器资源（不落盘，不需要令牌）
//   GET /__packs.json   资源包清单（需要令牌；顺带触发重新扫描）
//   GET /__packs/...    资源包内文件（需要令牌）
//   *   /api/...        反向代理到线上站点，带代理自己的会话 Cookie（需要令牌）
//   *   其他路径        302 重定向到线上站点
//
// 令牌每次启动随机生成，经 WebView2 在文档创建时注入 sessionStorage；
// 也接受 X-FW-Token 请求头或 ?__fw_token= 查询参数（给 <link>/<script> 用）。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::json;
use sha2::Sha256;
use sha2::Digest;

use crate::log;
use crate::packs::ResourcePackStore;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub const EDITOR_PREFIX: &str = "/__editor/";
pub const PACKS_PREFIX: &str = "/__packs/";

struct EmbeddedAsset {
    bytes: &'static [u8],
    mime: &'static str,
}

pub struct EditorServer {
    site_origin: String,
    pub port: u16,
    pub token: String,
    packs: Arc<ResourcePackStore>,
    assets: HashMap<String, EmbeddedAsset>,
    cookies: Mutex<Vec<(String, String)>>,
    http: reqwest::blocking::Client,
    stop: Arc<AtomicBool>,
}

impl EditorServer {
    pub fn new(site_origin: &str, packs: Arc<ResourcePackStore>) -> Result<Arc<Self>, String> {
        let origin = site_origin.trim_end_matches('/').to_string();

        // 与 C# 版一样：先由系统分配一个空闲端口，再让监听器绑定它。
        let port = {
            let probe = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
            probe.local_addr().map_err(|e| e.to_string())?.port()
        };
        let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
        let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();

        let mut token = [0u8; 16];
        getrandom::getrandom(&mut token).map_err(|e| e.to_string())?;
        let token_hex: String = token.iter().map(|b| format!("{:02x}", b)).collect();

        let mut assets = HashMap::new();
        for (key, bytes) in EMBEDDED_ASSETS {
            assets.insert(
                (*key).to_string(),
                EmbeddedAsset {
                    bytes,
                    mime: mime_for(key),
                },
            );
        }

        let http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .user_agent(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 FacesWorldEditor/1.0",
            )
            .build()
            .map_err(|e| e.to_string())?;

        let server = Arc::new(Self {
            site_origin: origin,
            port: actual_port,
            token: token_hex,
            packs,
            assets,
            cookies: Mutex::new(Vec::new()),
            http,
            stop: Arc::new(AtomicBool::new(false)),
        });

        let srv = server.clone();
        thread::Builder::new()
            .name("fw-http".to_string())
            .spawn(move || srv.accept_loop(listener))
            .map_err(|e| e.to_string())?;

        log::info(&format!("本地服务已启动：http://127.0.0.1:{}/__editor/", actual_port));
        Ok(server)
    }

    /// 把站点会话 Cookie 同步进代理（先清空再写入，语义是"当前会话快照"）。
    pub fn set_session_cookies(&self, pairs: Vec<(String, String)>) {
        let mut added = 0usize;
        let mut jar = self.cookies.lock().unwrap_or_else(|p| p.into_inner());
        jar.clear();
        for (name, value) in pairs {
            if name.trim().is_empty() {
                continue;
            }
            // Cookie 名不能含分隔符；值里不能有换行（会破坏 HTTP 头）。
            if name.contains([';', '=', '\r', '\n', ' ']) || value.contains(['\r', '\n']) {
                continue;
            }
            jar.push((name, value));
            added += 1;
        }
        log::info(&format!("已同步 {} 个会话 Cookie 给编辑器代理", added));
    }

    pub fn clear_session_cookies(&self) {
        let mut jar = self.cookies.lock().unwrap_or_else(|p| p.into_inner());
        jar.clear();
        log::info("已清空编辑器代理的会话 Cookie");
    }

    fn accept_loop(self: Arc<Self>, listener: TcpListener) {
        for stream in listener.incoming() {
            if self.stop.load(Ordering::SeqCst) {
                break;
            }
            match stream {
                Ok(stream) => {
                    let srv = self.clone();
                    let _ = thread::spawn(move || {
                        let _ = srv.handle_connection(stream);
                    });
                }
                Err(_) => {
                    if self.stop.load(Ordering::SeqCst) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                }
            }
        }
    }

    fn handle_connection(self: &Arc<Self>, stream: TcpStream) -> std::io::Result<()> {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
        let _ = stream.set_nodelay(true);

        let mut reader = BufReader::new(stream.try_clone()?);
        let req = match read_request(&mut reader)? {
            Some(r) => r,
            None => return Ok(()),
        };
        let mut out = stream;
        let _ = self.dispatch(&req, &mut out);
        let _ = out.flush();
        Ok(())
    }

    fn dispatch(self: &Arc<Self>, req: &Request, out: &mut TcpStream) -> std::io::Result<()> {
        let method = req.method.as_str();
        let path = req.path.as_str();
        let origin = req.header("origin").map(|s| s.to_string());

        // 预检：不做鉴权
        if method == "OPTIONS" {
            return write_response(
                out,
                204,
                "text/plain; charset=utf-8",
                &cors_headers(origin.as_deref()),
                &[],
            );
        }

        // 编辑器静态资源：不需要令牌
        if path.len() >= EDITOR_PREFIX.len()
            && path[..EDITOR_PREFIX.len()].eq_ignore_ascii_case(EDITOR_PREFIX)
        {
            let rel = &path[EDITOR_PREFIX.len()..];
            return self.serve_editor_asset(rel, out);
        }

        // 以下都需要令牌
        if !self.check_token(req) {
            return write_response(
                out,
                403,
                "text/plain; charset=utf-8",
                &cors_headers(origin.as_deref()),
                "缺少或无效的访问令牌".as_bytes(),
            );
        }

        // 资源包清单（放在内容路由之前，避免与名为 json 的包重名）
        if path.eq_ignore_ascii_case("/__packs.json") {
            if method == "GET" {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.packs.reload()));
            }
            return self.serve_packs_manifest(origin.as_deref(), out);
        }

        if path.len() >= PACKS_PREFIX.len()
            && path[..PACKS_PREFIX.len()].eq_ignore_ascii_case(PACKS_PREFIX)
        {
            let rel = &path[PACKS_PREFIX.len()..];
            return self.serve_pack_file(rel, origin.as_deref(), out);
        }

        if path.len() >= 5 && path[..5].eq_ignore_ascii_case("/api/") {
            return self.proxy(req, origin.as_deref(), out);
        }

        // 其余路径重定向到线上站点
        let location = format!("{}{}", self.site_origin, req.target);
        let headers = vec![
            ("Location".to_string(), location),
            ("Cache-Control".to_string(), "no-store".to_string()),
        ];
        write_response(out, 302, "text/plain; charset=utf-8", &headers, &[])
    }

    fn check_token(&self, req: &Request) -> bool {
        let provided = req
            .header("x-fw-token")
            .map(|s| s.to_string())
            .or_else(|| query_param(&req.target, "__fw_token"))
            .unwrap_or_default();
        if provided.is_empty() {
            return false;
        }
        constant_time_eq(provided.as_bytes(), self.token.as_bytes())
    }

    fn serve_editor_asset(&self, rel: &str, out: &mut TcpStream) -> std::io::Result<()> {
        let mut rel = rel.trim_start_matches('/').to_string();
        if rel.is_empty() {
            rel = "index.html".to_string();
        }
        if rel.contains("..") {
            return write_response(out, 400, "text/plain; charset=utf-8", &[], &[]);
        }
        match self.assets.get(&rel) {
            Some(asset) => {
                let headers = vec![
                    ("Cache-Control".to_string(), "no-cache".to_string()),
                    ("X-Content-Type-Options".to_string(), "nosniff".to_string()),
                ];
                write_response(out, 200, asset.mime, &headers, asset.bytes)
            }
            None => write_response(
                out,
                404,
                "text/plain; charset=utf-8",
                &[],
                format!("资源不存在：{}", rel).as_bytes(),
            ),
        }
    }

    fn serve_packs_manifest(&self, origin: Option<&str>, out: &mut TcpStream) -> std::io::Result<()> {
        let packs = self.packs.packs();
        let list: Vec<serde_json::Value> = packs
            .iter()
            .map(|p| {
                let name = if p.manifest.name.trim().is_empty() {
                    p.manifest.id.clone()
                } else {
                    p.manifest.name.clone()
                };
                let source = std::path::Path::new(&p.source_path)
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default();
                json!({
                    "id": p.manifest.id,
                    "name": name,
                    "version": p.manifest.version,
                    "author": p.manifest.author,
                    "description": p.manifest.description,
                    "site": { "css": p.manifest.site.css, "js": p.manifest.site.js },
                    "app": { "css": p.manifest.app.css, "js": p.manifest.app.js },
                    "error": p.error,
                    "source": source,
                    "rev": p.content_hash,
                })
            })
            .collect();
        let body = serde_json::to_string_pretty(&json!({ "host": "app", "packs": list }))
            .unwrap_or_else(|_| "{\"host\":\"app\",\"packs\":[]}".to_string());
        let mut headers = cors_headers(origin);
        headers.push(("Cache-Control".to_string(), "no-store".to_string()));
        headers.push(("X-Content-Type-Options".to_string(), "nosniff".to_string()));
        write_response(out, 200, "application/json; charset=utf-8", &headers, body.as_bytes())
    }

    fn serve_pack_file(&self, rel: &str, origin: Option<&str>, out: &mut TcpStream) -> std::io::Result<()> {
        let rel = rel.trim_start_matches('/');
        let Some(slash) = rel.find('/') else {
            return write_response(out, 404, "text/plain; charset=utf-8", &cors_headers(origin), &[]);
        };
        if slash == 0 || slash == rel.len() - 1 {
            return write_response(out, 404, "text/plain; charset=utf-8", &cors_headers(origin), &[]);
        }
        let pack_id = &rel[..slash];
        let inner = &rel[slash + 1..];
        let Some(file) = self.packs.resolve_file(pack_id, inner) else {
            return write_response(
                out,
                404,
                "text/plain; charset=utf-8",
                &cors_headers(origin),
                format!("资源包文件不存在：{}", rel).as_bytes(),
            );
        };
        match std::fs::read(&file) {
            Ok(bytes) => {
                let mut headers = cors_headers(origin);
                headers.push(("Cache-Control".to_string(), "no-cache".to_string()));
                headers.push(("X-Content-Type-Options".to_string(), "nosniff".to_string()));
                write_response(out, 200, mime_for(inner), &headers, &bytes)
            }
            Err(e) => write_response(
                out,
                500,
                "text/plain; charset=utf-8",
                &[],
                format!("读取失败：{}", e).as_bytes(),
            ),
        }
    }

    fn proxy(&self, req: &Request, origin: Option<&str>, out: &mut TcpStream) -> std::io::Result<()> {
        let target = format!("{}{}", self.site_origin, req.target);
        let method = reqwest::Method::from_bytes(req.method.as_bytes()).unwrap_or(reqwest::Method::GET);
        let mut builder = self.http.request(method, &target);

        // 转发请求头：跳过由客户端/代理自己管理的头
        let skip = [
            "host", "connection", "content-length", "transfer-encoding", "accept-encoding",
            "cookie", "x-fw-token", "origin",
        ];
        for (name, value) in &req.headers {
            if skip.contains(&name.to_lowercase().as_str()) {
                continue;
            }
            builder = builder.header(name.as_str(), value.as_str());
        }
        // CSRF：站点校验 Origin 必须是自己的域名；编辑器页面的源是 127.0.0.1。
        builder = builder.header("Origin", self.site_origin.as_str());
        // 会话 Cookie 由代理的 jar 统一管理
        {
            let jar = self.cookies.lock().unwrap_or_else(|p| p.into_inner());
            if !jar.is_empty() {
                let cookie = jar
                    .iter()
                    .map(|(n, v)| format!("{}={}", n, v))
                    .collect::<Vec<_>>()
                    .join("; ");
                builder = builder.header("Cookie", cookie);
            }
        }
        if !req.body.is_empty() {
            builder = builder.body(req.body.clone());
        }

        let resp = match builder.send() {
            Ok(r) => r,
            Err(e) => {
                log::warn_detail("转发到站点失败", &e.to_string());
                return write_response(
                    out,
                    502,
                    "text/plain; charset=utf-8",
                    &cors_headers(origin),
                    format!("转发失败：{}", e).as_bytes(),
                );
            }
        };
        let status = resp.status().as_u16();
        let mut headers: Vec<(String, String)> = cors_headers(origin);
        let mut set_cookies: Vec<String> = Vec::new();
        for (name, value) in resp.headers() {
            let lower = name.as_str().to_lowercase();
            if matches!(
                lower.as_str(),
                "transfer-encoding" | "content-encoding" | "connection" | "content-length" | "set-cookie"
            ) {
                continue;
            }
            if let Ok(v) = value.to_str() {
                headers.push((name.as_str().to_string(), v.to_string()));
            }
        }
        for value in resp.headers().get_all(reqwest::header::SET_COOKIE).iter() {
            if let Ok(v) = value.to_str() {
                set_cookies.push(v.to_string());
            }
        }
        // 更新代理的会话 Cookie（Set-Cookie 里的 Domain 去掉，让 Cookie 落在本地回环）
        self.absorb_set_cookies(&set_cookies);
        for c in &set_cookies {
            headers.push(("Set-Cookie".to_string(), strip_domain(c)));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        let body = match resp.bytes() {
            Ok(b) => b,
            Err(e) => {
                return write_response(
                    out,
                    502,
                    "text/plain; charset=utf-8",
                    &cors_headers(origin),
                    format!("读取上游响应失败：{}", e).as_bytes(),
                );
            }
        };
        write_response(out, status, &content_type, &headers, &body)
    }

    fn absorb_set_cookies(&self, set_cookies: &[String]) {
        let mut jar = self.cookies.lock().unwrap_or_else(|p| p.into_inner());
        for raw in set_cookies {
            let first = raw.split(';').next().unwrap_or("").trim();
            let Some((name, value)) = first.split_once('=') else { continue };
            let name = name.trim();
            if name.is_empty() {
                continue;
            }
            let value = value.trim();
            let expired = raw.split(';').skip(1).any(|attr| {
                let attr = attr.trim().to_lowercase();
                attr.starts_with("max-age=0") || attr == "max-age=-1"
            }) || value.is_empty();
            jar.retain(|(n, _)| n != name);
            if !expired {
                jar.push((name.to_string(), value.to_string()));
            }
        }
    }
}

fn cors_headers(origin: Option<&str>) -> Vec<(String, String)> {
    let mut h = vec![
        (
            "Access-Control-Allow-Origin".to_string(),
            origin.unwrap_or("*").to_string(),
        ),
        (
            "Access-Control-Allow-Headers".to_string(),
            "X-FW-Token, Content-Type".to_string(),
        ),
        (
            "Access-Control-Allow-Methods".to_string(),
            "GET, POST, OPTIONS".to_string(),
        ),
        ("Access-Control-Max-Age".to_string(), "600".to_string()),
    ];
    if origin.is_some() {
        h.push(("Access-Control-Allow-Credentials".to_string(), "true".to_string()));
    }
    h.push(("Vary".to_string(), "Origin".to_string()));
    h
}

fn strip_domain(set_cookie: &str) -> String {
    set_cookie
        .split(';')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !s.to_lowercase().starts_with("domain="))
        .collect::<Vec<_>>()
        .join("; ")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn mime_for(path: &str) -> &'static str {
    let ext = std::path::Path::new(path)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "ttf" => "font/ttf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn query_param(target: &str, key: &str) -> Option<String> {
    let query = target.split_once('?')?.1;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(percent_decode(v));
        }
    }
    None
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    out.push((hi * 16 + lo) as u8);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub struct Request {
    pub method: String,
    pub target: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn read_request(reader: &mut BufReader<TcpStream>) -> std::io::Result<Option<Request>> {
    let mut head: Vec<u8> = Vec::with_capacity(4096);
    let mut byte = [0u8; 1];
    // 读到 \r\n\r\n 为止（上限 64 KB）
    loop {
        let n = reader.read(&mut byte)?;
        if n == 0 {
            if head.is_empty() {
                return Ok(None);
            }
            break;
        }
        head.push(byte[0]);
        if head.len() > 64 * 1024 {
            return Ok(None);
        }
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&head);
    let mut lines = text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    if method.is_empty() {
        return Ok(None);
    }
    let path = target.split(['?', '#']).next().unwrap_or("/").to_string();
    let mut headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }

    // 请求体
    let mut body: Vec<u8> = Vec::new();
    let chunked = headers
        .iter()
        .any(|(n, v)| n.eq_ignore_ascii_case("transfer-encoding") && v.to_lowercase().contains("chunked"));
    if chunked {
        loop {
            let mut size_line = String::new();
            reader.read_line(&mut size_line)?;
            let size_hex = size_line.trim().split(';').next().unwrap_or("0");
            let size = usize::from_str_radix(size_hex, 16).unwrap_or(0);
            if size == 0 {
                // 吃掉 trailer 直到空行
                loop {
                    let mut trailer = String::new();
                    let n = reader.read_line(&mut trailer)?;
                    if n == 0 || trailer == "\r\n" || trailer == "\n" {
                        break;
                    }
                }
                break;
            }
            let mut chunk = vec![0u8; size];
            reader.read_exact(&mut chunk)?;
            body.extend_from_slice(&chunk);
            let mut crlf = [0u8; 2];
            let _ = reader.read_exact(&mut crlf);
        }
    } else if let Some(len) = headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
    {
        if len > 0 && len <= 64 * 1024 * 1024 {
            body.resize(len, 0);
            reader.read_exact(&mut body)?;
        }
    }

    Ok(Some(Request {
        method,
        target,
        path,
        headers,
        body,
    }))
}

fn write_response(
    out: &mut TcpStream,
    status: u16,
    content_type: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        302 => "Found",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "OK",
    };
    let mut head = format!("HTTP/1.1 {} {}\r\n", status, reason);
    head.push_str(&format!("Content-Type: {}\r\n", content_type));
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    head.push_str("Connection: close\r\n");
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("content-length") || name.eq_ignore_ascii_case("content-type") {
            continue;
        }
        // 防头注入：值里不允许 CR/LF
        if value.contains(['\r', '\n']) {
            continue;
        }
        head.push_str(&format!("{}: {}\r\n", name, value));
    }
    head.push_str("\r\n");
    out.write_all(head.as_bytes())?;
    out.write_all(body)?;
    Ok(())
}

// 供测试与外部引用：生成与 C# 同格式的哈希前缀（保留 sha2 依赖的使用）
#[allow(dead_code)]
pub fn short_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().take(6).map(|b| format!("{:02x}", b)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_compare_is_exact() {
        assert!(constant_time_eq(b"abcd", b"abcd"));
        assert!(!constant_time_eq(b"abcd", b"abce"));
        assert!(!constant_time_eq(b"abcd", b"abc"));
        assert!(!constant_time_eq(b"", b"a"));
    }

    #[test]
    fn mime_types_match_csharp() {
        assert_eq!(mime_for("index.html"), "text/html; charset=utf-8");
        assert_eq!(mime_for("app.JS"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for("ui.css"), "text/css; charset=utf-8");
        assert_eq!(mime_for("x.map"), "application/json; charset=utf-8");
        assert_eq!(mime_for("font.woff2"), "font/woff2");
        assert_eq!(mime_for("codicon.ttf"), "font/ttf");
        assert_eq!(mime_for("a.svg"), "image/svg+xml");
        assert_eq!(mime_for("a.png"), "image/png");
        assert_eq!(mime_for("a.jpg"), "image/jpeg");
        assert_eq!(mime_for("a.ico"), "image/x-icon");
        assert_eq!(mime_for("a.bin"), "application/octet-stream");
    }

    #[test]
    fn query_param_decodes() {
        assert_eq!(query_param("/__packs.json?__fw_token=abc123", "__fw_token").as_deref(), Some("abc123"));
        assert_eq!(query_param("/x?a=1&__fw_token=a%2Bb%20c", "__fw_token").as_deref(), Some("a+b c"));
        assert_eq!(query_param("/x", "__fw_token"), None);
        assert_eq!(query_param("/x?a=1", "__fw_token"), None);
    }

    #[test]
    fn strip_domain_removes_domain_attribute_only() {
        assert_eq!(
            strip_domain("sid=abc; Domain=.facesworld.gn0.cc; Path=/; HttpOnly; Secure"),
            "sid=abc; Path=/; HttpOnly; Secure"
        );
        assert_eq!(strip_domain("a=1;domain=x;b=2"), "a=1; b=2");
        assert_eq!(strip_domain("a=1;Path=/"), "a=1; Path=/");
    }

    #[test]
    fn embedded_editor_assets_are_present() {
        // dist 存在时（已 npm run build），内嵌资源表必须包含入口与三个 Worker
        if std::path::Path::new("../editor/src/dist/index.html").is_file() {
            let keys: Vec<&str> = EMBEDDED_ASSETS.iter().map(|(k, _)| *k).collect();
            for need in ["index.html", "app.js", "app.css", "ui.css", "worker/css.js", "worker/editor.js", "worker/html.js"] {
                assert!(keys.contains(&need), "missing embedded asset {need}");
            }
            assert!(EMBEDDED_ASSETS.iter().all(|(_, b)| !b.is_empty()));
        }
    }

    #[test]
    fn short_hash_is_twelve_hex_chars() {
        let h = short_sha256(b"hello");
        assert_eq!(h.len(), 12);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
    }
}

// 网站图标验证：确认只引用 SVG，且真的能渲染
//
// 用法：node check-site-icons.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(__dirname, '..', '..', 'facesworld');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

// ============================================================
// 1. 静态检查：HTML 里不该再有图标硬编码
// ============================================================
function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === 'tests') continue;
      walk(full, out);
    } else if (ent.name.endsWith('.html')) {
      out.push(full);
    }
  }
  return out;
}

const htmlFiles = walk(SITE, []);
let hardcoded = [];

for (const f of htmlFiles) {
  const text = fs.readFileSync(f, 'utf8');
  // 只找 rel="icon" 与 apple-touch-icon，manifest 不算
  const m = text.match(/<link[^>]*rel="(?:icon|apple-touch-icon)"[^>]*>/g);
  if (m) {
    hardcoded.push({ file: path.relative(SITE, f), tags: m });
  }
}

check(
  '所有 HTML 都不再硬编码图标',
  hardcoded.length === 0,
  hardcoded.length ? hardcoded.map((h) => h.file).slice(0, 3).join(', ') : htmlFiles.length + ' 个文件',
);

// ============================================================
// 2. meta.js 只注入 SVG（+ iOS 强制的 apple-touch-icon）
// ============================================================
const metaSrc = fs.readFileSync(path.join(SITE, 'functions', '_lib', 'meta.js'), 'utf8');

check('meta.js 注入了 svg favicon', metaSrc.indexOf('image/svg+xml') !== -1);
check('meta.js 不再注入 png favicon', !/rel="icon"[^>]*image\/png/.test(metaSrc), '');
check('meta.js 不再注入 ico favicon', !/rel="icon"[^>]*image\/x-icon/.test(metaSrc), '');

// ============================================================
// 3. 站点目录里不该再有旧格式图标
// ============================================================
for (const old of ['favicon.ico', 'favicon-16x16.png', 'favicon-32x32.png']) {
  check('已移除旧图标 ' + old, !fs.existsSync(path.join(SITE, old)));
}

check('favicon.svg 存在', fs.existsSync(path.join(SITE, 'favicon.svg')));

// ============================================================
// 4. 真浏览器里渲染一次 SVG
// ============================================================
const server = http.createServer(function (req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const f = path.join(SITE, rel);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404);
    res.end('nf');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});

await new Promise(function (r) {
  server.listen(0, '127.0.0.1', r);
});
const port = server.address().port;

const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage();

const svgResp = await page.goto('http://127.0.0.1:' + port + '/favicon.svg');
const ctype = svgResp.headers()['content-type'] || '';
check('SVG 的 MIME 正确', ctype.indexOf('image/svg+xml') !== -1, ctype);

const svgOk = await page.evaluate(function () {
  var svg = document.querySelector('svg');
  return {
    found: !!svg,
    viewBox: svg ? svg.getAttribute('viewBox') : null,
    hasFace: !!document.querySelector('path'),
  };
});

check('SVG 能被解析渲染', svgOk.found && svgOk.hasFace, JSON.stringify(svgOk));

await page.screenshot({ path: 'screenshots/site-icon-svg.png', clip: { x: 0, y: 0, width: 200, height: 200 } });

await browser.close();
server.close();

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) {
  console.log('失败项：');
  failed.forEach(function (f) {
    console.log('  - ' + f.name);
  });
  process.exitCode = 1;
}

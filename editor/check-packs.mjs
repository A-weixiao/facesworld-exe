// 资源包端到端验证
//
// 分两段：
//   A. 站点加载器：在"假装是应用"的页面里，验证 host-detect 与
//      resourcepacks 真的把包的 CSS/JS 插进了页面。
//   B. 浏览器隔离：没有 __fw_host 参数时，加载器必须完全不动手。
//
// 需要一个正在跑的本地服务端口（应用提供的 /__packs.json）。
//
// 用法：node check-packs.mjs <端口>

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'facesworld');

const port = process.argv[2];
if (!port) {
  console.error('用法：node check-packs.mjs <本地服务端口>');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

// 极简站点页：只加载本站脚本，用来观察加载器行为。
// 走真实 boot.js 预设太重（会拉一堆业务模块），这里直接引两个文件。
const PAGE = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<title>pack test</title>
<link rel="stylesheet" href="/css/common.css">
</head>
<body>
<div class="region-content"><div class="page-title">资源包测试页</div>
<a href="/x">链接</a></div>
<script src="/js/host-detect.js"></script>
<script src="/js/resourcepacks.js"></script>
</body>
</html>`;

const server = http.createServer(function (req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  let rel = decodeURIComponent(u.pathname);
  if (rel === '/pack-test') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  if (rel === '/') rel = '/index.html';
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('nf');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

server.listen(0, '127.0.0.1', async function () {
  const sitePort = server.address().port;
const browser = await chromium.launch(
  process.platform === 'linux' ? { args: ['--no-sandbox'] } : { channel: 'msedge' },
);

  // ============================================================
  // A. 带 __fw_host：应判定为应用并注入
  // ============================================================
  console.log('\n[A] 应用内（带 __fw_host）');
  const appPage = await browser.newPage();
  const appErrors = [];
  appPage.on('pageerror', function (e) {
    appErrors.push(String(e));
  });

  await appPage.goto(
    'http://127.0.0.1:' + sitePort + '/pack-test?__fw_host=' + port,
    { waitUntil: 'load' },
  );
  // 等探测 + 注入完成
  await appPage.waitForTimeout(2500);

  const detected = await appPage.evaluate(function () {
    return window.fwHost && window.fwHost.detectPort ? window.fwHost.detectPort() : null;
  });
  check('识别出应用端口', String(detected) === String(port), String(detected));

  // 诊断：把探测结果本身也打出来，失败时能立刻定位是探测还是注入的问题
  const probeDiag = await appPage.evaluate(async function () {
    if (!window.fwHost) return { error: 'no fwHost' };
    const pr = await window.fwHost.probeAsync();
    return {
      isApp: pr.isApp,
      packsBase: pr.packsBase,
      packCount: pr.manifest ? (pr.manifest.packs || []).length : null,
      links: Array.from(document.querySelectorAll('link[data-fw-pack]')).map(function (l) {
        return l.getAttribute('href');
      }),
      state: typeof window.fwResourcePacks,
    };
  });
  console.log('  诊断：' + JSON.stringify(probeDiag));

  const injectedCss = await appPage.evaluate(function () {
    return Array.from(document.querySelectorAll('link[data-fw-pack]')).map(function (l) {
      return l.getAttribute('href');
    });
  });
  check(
    '站点 CSS 已注入',
    injectedCss.some(function (h) {
      return h.indexOf('/__packs/sample-mono/site.css') !== -1;
    }),
    JSON.stringify(injectedCss),
  );

  // 样式真的生效了吗。
  //
  // 不能读 link.sheet.cssRules —— 样式表来自 127.0.0.1:<应用端口>，与页面
  // 不同源，浏览器按同源策略拒绝读取规则内容（这是正常的，不是缺陷）。
  // 改为检查 link 已加载完成（sheet 对象存在），再用 computedStyle 确认
  // 包里的规则确实作用到了元素上。
  const cssApplied = await appPage.evaluate(function () {
    const link = document.querySelector('link[data-fw-pack]');
    if (!link) return { ok: false, reason: 'no link' };

    // sheet 存在即表示 CSS 已被解析并应用（跨源也能应用，只是不能读规则）
    const sheetLoaded = !!link.sheet;

    // 示例包给 .sb-badge / .tag-chip 上了 grayscale；这里用更通用的
    // 检查：包里的规则若生效，某个元素的计算样式会带上 filter: grayscale
    const probe = document.createElement('span');
    probe.className = 'sb-badge';
    probe.textContent = 'x';
    document.body.appendChild(probe);
    const filter = getComputedStyle(probe).filter;
    probe.remove();

    return {
      ok: sheetLoaded,
      sheetLoaded: sheetLoaded,
      filterApplied: filter && filter !== 'none',
      filter: filter,
    };
  });
  check('CSS 已加载并应用', cssApplied.ok, JSON.stringify(cssApplied));
  check('包内规则确实命中元素', cssApplied.filterApplied, cssApplied.filter || '');

  const state = await appPage.evaluate(function () {
    return window.fwResourcePacks
      ? { loaded: window.fwResourcePacks.loaded, failed: window.fwResourcePacks.failed }
      : null;
  });
  check(
    '加载器记录了已加载的包',
    !!state && state.loaded.indexOf('sample-mono') !== -1,
    JSON.stringify(state),
  );

  check('无脚本错误', appErrors.length === 0, appErrors.slice(0, 2).join(' | '));

  await appPage.screenshot({ path: 'screenshots/packs-site.png' });
  await appPage.close();

  // ============================================================
  // B. 不带参数：必须完全不动手
  // ============================================================
  console.log('\n[B] 普通浏览器（无 __fw_host）');
  const webPage = await browser.newPage();
  const webRequests = [];
  webPage.on('request', function (r) {
    if (r.url().indexOf('__packs') !== -1) webRequests.push(r.url());
  });

  await webPage.goto('http://127.0.0.1:' + sitePort + '/pack-test', { waitUntil: 'load' });
  await webPage.waitForTimeout(2200);

  const webLinks = await webPage.evaluate(function () {
    return document.querySelectorAll('link[data-fw-pack]').length;
  });
  check('没有注入任何资源包样式', webLinks === 0, String(webLinks));
  check('没有发出任何 __packs 请求', webRequests.length === 0, JSON.stringify(webRequests));

  const webState = await webPage.evaluate(function () {
    return typeof window.fwResourcePacks;
  });
  check('加载器未建立状态（提前返回）', webState === 'undefined', webState);

  await webPage.close();

  // ============================================================
  // C. 端口打不通（应用已退出）：不能卡住页面
  // ============================================================
  console.log('\n[C] 端口失效（应用已退出）');
  const deadPage = await browser.newPage();
  const t0 = Date.now();
  await deadPage.goto('http://127.0.0.1:' + sitePort + '/pack-test?__fw_host=1', {
    waitUntil: 'load',
  });
  await deadPage.waitForTimeout(2000);
  const elapsed = Date.now() - t0;

  const deadLinks = await deadPage.evaluate(function () {
    return document.querySelectorAll('link[data-fw-pack]').length;
  });
  check('端口 1 不存在时安静跳过', deadLinks === 0, String(deadLinks));
  check('页面未被拖慢（< 6s）', elapsed < 6000, elapsed + 'ms');
  await deadPage.close();

  await browser.close();
  server.close();

  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) process.exitCode = 1;
});

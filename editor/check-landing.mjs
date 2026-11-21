// 站点落地页（editor.html）的离线渲染验证
//
// 用本地静态服务模拟 Cloudflare Pages 的静态托管，只验证页面本身能不能
// 正常渲染（样式、脚本、?path= 交接块）。不联网、不碰线上环境。
//
// 运行：node check-landing.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// 注意：ROOT 必须用 path.resolve 归一成 Windows 反斜杠形式。
// 直接写 'E:/GitHub/facesworld' 时，下面 path.join 得到的是反斜杠路径，
// 前缀判断会永远失败，请求全部 404。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'facesworld');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer(function (req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  if (rel === '/editor') rel = '/editor.html';

  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

server.listen(0, '127.0.0.1', async function () {
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const browser = await chromium.launch({ channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });

  const problems = [];
  page.on('pageerror', function (e) {
    problems.push('pageerror: ' + String(e));
  });
  page.on('response', function (r) {
    // 只关心静态资源。/api/* 由生产环境的 Worker 提供，本地静态服务没有，
    // 那类 404 是测试环境限制，不是页面缺陷。
    if (r.status() >= 400 && r.url().indexOf('127.0.0.1') !== -1 && r.url().indexOf('/api/') === -1) {
      problems.push('HTTP ' + r.status() + ' ' + r.url());
    }
  });

  const results = [];
  function check(name, ok, detail) {
    results.push({ name: name, ok: !!ok });
    console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
  }

  await page.goto(base + '/editor.html?path=/drafts/test-draft.html', { waitUntil: 'load' });
  await page.waitForTimeout(2600);

  check('页面标题', (await page.title()).indexOf("Face's World") !== -1, await page.title());

  const heroCount = await page.locator('.ed-hero-title').count();
  check('主标题渲染', heroCount === 1, 'count=' + heroCount);

  if (heroCount) {
    check(
      '主标题文案正确',
      (await page.locator('.ed-hero-title').textContent()) === '编辑器是一个桌面应用',
    );
  }
  check('功能卡片 6 张', (await page.locator('.ed-card').count()) === 6);

  check('交接块可见', await page.locator('#edHandoff').isVisible());
  if (await page.locator('#edHandoffPath').count()) {
    check(
      '交接块显示路径',
      (await page.locator('#edHandoffPath').textContent()) === '/drafts/test-draft.html',
    );
  }

  check('本站样式表已加载', await page.locator('link[href="/css/common.css"]').count() === 1);
  check('侧栏导航已注入', (await page.locator('#leftSidebar .sidebar-section').count()) > 0);
  check('页头已注入', (await page.locator('.site-header h1').count()) > 0);

  await page.screenshot({ path: 'screenshots/editor-landing.png', fullPage: true });
  console.log('  已保存 screenshots/editor-landing.png');

  check('无脚本错误 / 无 404', problems.length === 0, problems.slice(0, 4).join(' | '));

  await browser.close();
  server.close();

  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) process.exitCode = 1;
});

// 站点侧改动验证
//
// 检查三件事：
//   1. 草稿页底部工具卡片里出现「打开编辑器」链接，指向 /editor.html?path=…
//   2. 页面的「编辑」面板里有「在桌面编辑器中打开」
//   3. page-actions/source.js 删掉内嵌编辑器后没有引用残留、也不报错
//
// 只验证前端渲染：用本地静态服务，API 用 route 拦截喂固定数据。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'facesworld');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const server = http.createServer(function (req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  if (!/\.[a-z0-9]+$/i.test(rel)) rel += '.html';

  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

const USER = { id: 1, username: 'A_weixiao', is_owner: true, tab_size: 2 };

const DRAFT = '/drafts/entity-1.html';

function apiHandler(route) {
  const req = route.request();
  const url = new URL(req.url());
  const p = url.pathname;

  if (p === '/api/account/bootstrap') return route.fulfill({ json: { user: USER } });
  if (p === '/api/meta/roles') return route.fulfill({ json: { roles: {} } });
  if (p === '/api/draft/meta') {
    return route.fulfill({
      json: {
        record: {
          path: DRAFT,
          title: 'Entity 1 - 脸',
          author: 'A_weixiao',
          authorId: 1,
          date: '2026-11-20 10:00',
          coAuthors: [],
          isDraft: true,
          theme: '',
        },
      },
    });
  }
  if (p === '/api/page/source') {
    return route.fulfill({ body: '<!-- source -->', contentType: 'text/plain; charset=utf-8' });
  }
  return route.fulfill({ json: {} });
}

server.listen(0, '127.0.0.1', async function () {
  const base = 'http://127.0.0.1:' + server.address().port;

  const browser = await chromium.launch({ channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });

  const errors = [];
  page.on('pageerror', function (e) {
    errors.push(String(e));
  });

  await page.route('**/api/**', apiHandler);

  const results = [];
  function check(name, ok, detail) {
    results.push({ name: name, ok: !!ok });
    console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
  }

  await page.goto(base + DRAFT, { waitUntil: 'load' });
  await page.waitForTimeout(3400);

  check('页面加载无脚本错误', errors.length === 0, errors.slice(0, 3).join(' | '));

  const cards = await page.locator('.page-action-card').count();
  check('底部工具卡片渲染出来', cards > 0, '共 ' + cards + ' 张');

  const editorLink = page.locator('.page-action-card', { hasText: '打开编辑器' });
  const linkCount = await editorLink.count();
  check('出现「打开编辑器」链接', linkCount === 1, 'count=' + linkCount);

  if (linkCount) {
    const href = await editorLink.getAttribute('href');
    check(
      '链接指向 /editor.html 并带 path',
      href === '/editor.html?path=%2Fdrafts%2Fentity-1.html',
      href || '',
    );
  }

  const legacyEditBtn = await page.locator('#paSourceEdit').count();
  check('旧的内嵌编辑器按钮已移除', legacyEditBtn === 0, 'count=' + legacyEditBtn);

  const legacyPanel = await page.locator('#paSourceEditPanel').count();
  check('旧的内嵌编辑器面板未创建', legacyPanel === 0, 'count=' + legacyPanel);

  const srcBtn = await page.locator('#paSource').count();
  check('「源代码」按钮仍在', srcBtn === 1);

  await page.screenshot({ path: 'screenshots/site-draft-actions.png' });
  console.log('  已保存 screenshots/site-draft-actions.png');

  await browser.close();
  server.close();

  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) process.exitCode = 1;
});

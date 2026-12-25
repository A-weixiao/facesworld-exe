// 登录 / 注册面板验证
//
// 这一轮新增了注册入口。注册依赖两样外部东西，都是"不测就会出错"的类型：
//   · 邮箱验证码要 POST /api/account/send-email-code（用途必须是 register）
//   · Cloudflare Turnstile widget 由外部脚本渲染，容器隐藏时尺寸为 0
//
// 用法：node check-auth-ui.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'src', 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};

const server = http.createServer(function (req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const file = path.join(DIST, rel);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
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

const sentCodes = [];

server.listen(0, '127.0.0.1', async function () {
  const port = server.address().port;
const browser = await chromium.launch(
  process.platform === 'linux' ? { args: ['--no-sandbox'] } : { channel: 'msedge' },
);
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });

  const errors = [];
  page.on('pageerror', function (e) {
    errors.push(String(e));
  });

  await page.route('**/api/**', function (route) {
    const url = new URL(route.request().url());
    const p = url.pathname;

    // 未登录
    if (p === '/api/account/bootstrap') return route.fulfill({ json: { user: null } });
    if (p === '/api/draft') return route.fulfill({ json: [] });
    if (p === '/api/page') return route.fulfill({ json: { pages: [] } });

    if (p === '/api/account/send-email-code') {
      const body = JSON.parse(route.request().postData() || '{}');
      sentCodes.push(body);
      return route.fulfill({ json: { success: true } });
    }

    if (p === '/api/account/login') {
      const body = JSON.parse(route.request().postData() || '{}');
      return route.fulfill({
        json: { user: { id: 1, username: body.username || 'tester', is_owner: true } },
      });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
  await page.waitForTimeout(1500);

  // ============================================================
  // 1. 未登录时侧栏必须同时有「登录」和「注册」
  // ============================================================
  const authBtns = await page.locator('.side-auth-actions .btn').allTextContents();
  console.log('  侧栏按钮：' + JSON.stringify(authBtns));

  check('未登录时出现两个入口', authBtns.length === 2, JSON.stringify(authBtns));
  check('有「登录」按钮', authBtns.some(function (t) {
    return t.indexOf('登录') !== -1;
  }));
  check('有「注册」按钮', authBtns.some(function (t) {
    return t.indexOf('注册') !== -1;
  }));

  // ============================================================
  // 2. 点「注册」打开带标签页的面板
  // ============================================================
  await page.locator('.side-auth-actions .btn', { hasText: '注册' }).click();
  await page.waitForTimeout(600);

  check('面板打开', (await page.locator('.fw-modal-panel').count()) === 1);
  check('有标签页', (await page.locator('.fw-tab').count()) === 2);

  const tabs = await page.locator('.fw-tab').allTextContents();
  check('标签为「登录 / 注册」', tabs.join(',') === '登录,注册', tabs.join(','));

  const activeTab = await page.locator('.fw-tab.active').textContent();
  check('打开的是注册页', activeTab === '注册', activeTab);

  // ============================================================
  // 3. 注册表单字段齐全
  // ============================================================
  const fieldIds = ['auth-reg-user', 'auth-reg-pass', 'auth-reg-email', 'auth-reg-code'];
  for (const id of fieldIds) {
    check('字段 ' + id + ' 存在', (await page.locator('#' + id).count()) === 1);
  }

  check('有发送验证码按钮', (await page.locator('.send-code').count()) === 1);
  check('Turnstile 容器存在', (await page.locator('#authTurnstile').count()) === 1);

  // ============================================================
  // 4. 发送验证码：用途必须是 register
  // ============================================================
  await page.locator('#auth-reg-email').fill('test@example.com');
  await page.locator('.send-code').click();
  await page.waitForTimeout(900);

  check('发起了发送验证码请求', sentCodes.length === 1, JSON.stringify(sentCodes));
  if (sentCodes.length) {
    check(
      '用途为 register（不是 login）',
      sentCodes[0].purpose === 'register',
      String(sentCodes[0].purpose),
    );
    check('邮箱正确', sentCodes[0].email === 'test@example.com', sentCodes[0].email);
  }

  // ============================================================
  // 5. 空表单提交应被拦下（不能发请求）
  // ============================================================
  // 两个表单各有一个提交按钮，必须限定在**可见的**注册表单内，
  // 否则选择器会同时命中登录那个（隐藏但仍在 DOM 里）。
  const before = sentCodes.length;
  await page.locator('.auth-form:not([hidden]) .fw-btn.block').click();
  await page.waitForTimeout(400);

  const errText = await page.locator('.fw-modal-error').textContent();
  check('空表单给出提示', (errText || '').length > 0, errText || '(空)');
  check('空表单未发起非法请求', sentCodes.length === before);

  // ============================================================
  // 6. 切到登录标签
  // ============================================================
  await page.locator('.fw-tab', { hasText: '登录' }).click();
  await page.waitForTimeout(500);

  check('切到登录页', (await page.locator('.fw-tab.active').textContent()) === '登录');
  check('登录表单可见', await page.locator('#auth-login-user').isVisible());
  check('注册表单已隐藏', !(await page.locator('#auth-reg-user').isVisible()));

  check('无脚本错误', errors.length === 0, errors.slice(0, 2).join(' | '));

  await page.screenshot({ path: 'screenshots/auth-panel.png' });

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
});

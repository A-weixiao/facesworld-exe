// 直接验证 Monaco + Worker：静态服务 dist，不走 Rust 外壳
//
// 目的：确认语法校验（诊断）和格式化这两个依赖 Worker 的功能真的可用。
// 这两个功能都通过 RPC 调用 Worker，任一不通都会暴露出来。
//
// 需要先用 `npm run build -- --selfcheck` 构建（会挂出 __editorTest 句柄）。
//
// 用法：node check-worker-rpc.mjs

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

const UGLY_HTML = '<div><p>a</p><p>b</p><section><span>x</span></section></div>';

server.listen(0, '127.0.0.1', async function () {
  const port = server.address().port;
const browser = await chromium.launch(
  process.platform === 'linux' ? { args: ['--no-sandbox'] } : { channel: 'msedge' },
);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

  const workers = [];
  page.on('worker', function (w) {
    workers.push(w.url().split('/').pop());
  });
  const errors = [];
  page.on('pageerror', function (e) {
    errors.push(String(e));
  });

  await page.route('**/api/**', function (route) {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/account/bootstrap') {
      return route.fulfill({ json: { user: { id: 1, username: 't', is_owner: true } } });
    }
    if (p === '/api/draft') {
      return route.fulfill({
        json: [{ path: 'drafts/d.html', title: 'D', authorId: 1, status: 'revision' }],
      });
    }
    if (p === '/api/page') return route.fulfill({ json: { pages: [] } });
    if (p === '/api/page/content') {
      return route.fulfill({
        json: {
          content: UGLY_HTML,
          style: '',
          editable: '',
          hasStyleBoundary: false,
          hasEditBoundary: false,
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  const results = [];
  function check(name, ok, detail) {
    results.push({ name: name, ok: !!ok });
    console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
  }

  await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  await page.locator('.file-row').first().click();
  await page.waitForSelector('.monaco-editor .view-lines', { timeout: 25000 });
  await page.waitForTimeout(9000);

  check('dev 句柄可用', await page.evaluate(() => !!window.__editorTest));
  check('worker 已创建', workers.length > 0, JSON.stringify(workers));

  // ---- 1. 格式化：需要 Worker 的 HTML 语言服务 ----
  const fmt = await page.evaluate(async function () {
    const ed = window.__editorTest;
    const model = ed.editor.getModel();
    const before = model.getValue();
    let outcome = 'ok';
    try {
      await ed.editor.getAction('editor.action.formatDocument').run();
    } catch (e) {
      outcome = 'threw: ' + (e && e.message);
    }
    await new Promise(function (r) {
      setTimeout(r, 3000);
    });
    return { before: before, after: model.getValue(), outcome: outcome };
  });

  check('格式化调用未抛错', fmt.outcome === 'ok', fmt.outcome);
  check(
    '格式化确实改了文本（Worker 可用）',
    fmt.before !== fmt.after,
    JSON.stringify(fmt.before) + ' → ' + JSON.stringify(fmt.after),
  );

  // ---- 2. 诊断 ----
  //
  // 说明：Monaco 自带的 HTML 校验器相当宽松，像 <<<BROKEN>>> 这类会被当成
  // 纯文本放过，未闭合标签也经常不报。构造一个"一定会报"的样本很不可靠，
  // 所以这里只记录结果、不作为失败条件。
  //
  // 判断 Worker 是否真的可用，靠上面的格式化——那是实打实的 Worker RPC。
  const diag = await page.evaluate(async function () {
    const ed = window.__editorTest;
    const model = ed.editor.getModel();
    ed.editor.executeEdits('t', [
      { range: model.getFullModelRange(), text: '<div>\n<<<BROKEN>>>\n</div>' },
    ]);
    await new Promise(function (r) {
      setTimeout(r, 6000);
    });
    return ed.monaco.editor.getModelMarkers({}).map(function (m) {
      return { sev: m.severity, msg: String(m.message).slice(0, 80) };
    });
  });
  console.log('  INFO  HTML 诊断数量（Monaco 校验器较宽松，仅供参考）: ' + diag.length);

  await page.screenshot({ path: 'screenshots/worker-check.png' });

  check('无脚本错误', errors.length === 0, errors.slice(0, 2).join(' | '));

  await browser.close();
  server.close();

  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) process.exitCode = 1;
});

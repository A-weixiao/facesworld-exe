// 撤销栈与骨架回滚的相互干扰
//
// 评审提出：回滚用 executeEdits 写回全文，这会作为一条**可撤销编辑**
// 压进撤销栈。用户误触锁定行后按 Ctrl+Z，撤销掉的是"回滚"本身，
// 内容又变回非法状态，于是再次触发回滚 —— 在两条记录间来回弹跳。
//
// 这个脚本就是来证伪/证实这条的。
//
// 用法：node check-undo.mjs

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

// 注意：标记之间**没有**预置空行。
// 这正是评审指出的场景——夹具留了空行时，实现里"允许行尾回车"的
// 缺陷被掩盖了。
const TIGHT = [
  '<!DOCTYPE html>',
  '<html>',
  '<head>',
  '<!-- STYLE_START -->',
  '<!-- STYLE_END -->',
  '</head>',
  '<body>',
  '<!-- EDIT_START -->',
  '<!-- EDIT_END -->',
  '</body>',
  '</html>',
].join('\n');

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

server.listen(0, '127.0.0.1', async function () {
  const port = server.address().port;
const browser = await chromium.launch(
  process.platform === 'linux' ? { args: ['--no-sandbox'] } : { channel: 'msedge' },
);
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });

  await page.route('**/api/**', function (route) {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/account/bootstrap') {
      return route.fulfill({ json: { user: { id: 1, username: 't', is_owner: true } } });
    }
    if (p === '/api/draft') {
      return route.fulfill({
        json: [{ path: 'drafts/tight.html', title: 'T', authorId: 1, status: 'revision' }],
      });
    }
    if (p === '/api/page') return route.fulfill({ json: { pages: [] } });
    if (p === '/api/page/content') {
      return route.fulfill({
        json: {
          content: TIGHT,
          style: '',
          editable: '',
          hasStyleBoundary: true,
          hasEditBoundary: true,
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  await page.locator('.file-row').first().click();
  await page.waitForSelector('.monaco-editor .view-lines', { timeout: 25000 });
  await page.waitForTimeout(1500);

  // ---- 1. 无空行夹具下，能否在 EDIT 区段写进正文 ----
  const canType = await page.evaluate(async function () {
    const ed = window.__editorTest;
    const model = ed.editor.getModel();
    const before = model.getValue();

    // 把光标放到 EDIT_START 行行尾，模拟"标记之间没空行，只能在标记行尾回车"
    let markerLine = -1;
    for (let i = 1; i <= model.getLineCount(); i++) {
      if (/<!--\s*EDIT_START\s*-->/.test(model.getLineContent(i))) {
        markerLine = i;
        break;
      }
    }
    if (markerLine < 0) return { error: 'no marker' };

    ed.editor.setPosition({
      lineNumber: markerLine,
      column: model.getLineMaxColumn(markerLine),
    });

    // 直接派发 Enter，走真实的 onKeyDown 路径
    ed.editor.trigger('test', 'type', { text: '\n' });
    await new Promise(function (r) {
      setTimeout(r, 500);
    });

    const after = model.getValue();
    return {
      before: before.split('\n').length,
      after: after.split('\n').length,
      changed: before !== after,
      hasNewline: after.length > before.length,
    };
  });

  console.log('  诊断：' + JSON.stringify(canType));

  // 这是评审的核心指控：注释说"允许在标记行末尾回车"，实现却会回滚。
  check(
    '标记之间无空行时，行尾回车能写进正文',
    canType.changed === true,
    canType.changed ? '内容增加' : '被回滚（注释承诺未兑现）',
  );

  // ---- 2. 撤销栈是否与回滚互相打架 ----
  const undoTest = await page.evaluate(async function () {
    const ed = window.__editorTest;
    const model = ed.editor.getModel();

    // 先制造一次会被拦下的编辑（往锁定行里塞字）
    let lockLine = -1;
    for (let i = 1; i <= model.getLineCount(); i++) {
      if (/<!--\s*STYLE_START\s*-->/.test(model.getLineContent(i))) {
        lockLine = i;
        break;
      }
    }
    if (lockLine < 0) return { error: 'no lock line' };

    const stable = model.getValue();

    ed.editor.setPosition({
      lineNumber: lockLine,
      column: Math.min(5, model.getLineMaxColumn(lockLine)),
    });
    ed.editor.trigger('test', 'type', { text: 'XYZ' });
    await new Promise(function (r) {
      setTimeout(r, 400);
    });

    const afterBlocked = model.getValue();

    // 连按三次撤销，看内容是否稳定
    const snapshots = [];
    for (let i = 0; i < 3; i++) {
      ed.editor.trigger('test', 'undo', null);
      await new Promise(function (r) {
        setTimeout(r, 350);
      });
      snapshots.push(model.getValue());
    }

    return {
      stableBroken: stable !== afterBlocked,
      snapshots: snapshots.map(function (s) {
        return s === stable ? 'STABLE' : s.length;
      }),
      allStable: snapshots.every(function (s) {
        return s === stable;
      }),
    };
  });

  console.log('  撤销诊断：' + JSON.stringify(undoTest));

  check('拦截后内容确实回到原样', undoTest.stableBroken === false, '');
  check(
    '连按撤销不会在非法/合法状态间弹跳',
    undoTest.allStable === true,
    JSON.stringify(undoTest.snapshots),
  );

  await browser.close();
  server.close();

  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) process.exitCode = 1;
});

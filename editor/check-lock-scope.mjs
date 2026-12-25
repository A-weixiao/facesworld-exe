// 骨架锁定的正反两面
//
// 修了"标记行行尾回车"之后，必须确认没有把锁打开——两类行为要同时成立：
//
//   允许：在锁定行行尾之后换行（正文写进标记之间）
//   禁止：改动锁定行自身的任何字符
//
// 用法：node check-lock-scope.mjs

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

const DOC = [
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
        json: [{ path: 'drafts/t.html', title: 'T', authorId: 1, status: 'revision' }],
      });
    }
    if (p === '/api/page') return route.fulfill({ json: { pages: [] } });
    if (p === '/api/page/content') {
      return route.fulfill({
        json: {
          content: DOC,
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

  // 通用探针：在指定行的指定列做一次插入，返回内容是否变了
  async function probeInsert(lineText, offsetFromStart, text) {
    return await page.evaluate(
      async function (args) {
        const ed = window.__editorTest;
        const model = ed.editor.getModel();
        const before = model.getValue();

        let target = -1;
        for (let i = 1; i <= model.getLineCount(); i++) {
          if (model.getLineContent(i).indexOf(args.needle) !== -1) {
            target = i;
            break;
          }
        }
        if (target < 0) return { error: 'line not found: ' + args.needle };

        const maxCol = model.getLineMaxColumn(target);
        const col = Math.max(1, Math.min(args.col, maxCol));
        ed.editor.setPosition({ lineNumber: target, column: col });
        ed.editor.trigger('test', 'type', { text: args.text });
        await new Promise(function (r) {
          setTimeout(r, 400);
        });

        return { changed: model.getValue() !== before, line: target, col: col };
      },
      { needle: lineText, col: offsetFromStart, text: text },
    );
  }

  // ---- 应允许 ----
  const allow1 = await probeInsert('<!-- EDIT_START -->', 999, '\n正文');
  check(
    '允许在 EDIT_START 行尾换行写正文',
    allow1.changed === true,
    JSON.stringify(allow1),
  );

  const allow2 = await probeInsert('<!-- STYLE_END -->', 999, '\n.x{}');
  check(
    '允许在 STYLE_END 行尾换行写样式',
    allow2.changed === true,
    JSON.stringify(allow2),
  );

  // ---- 应禁止 ----
  // 行首：col=1 落在锁定行范围内
  const deny1 = await probeInsert('<!-- EDIT_START -->', 1, 'X');
  check('禁止在标记行行首插入', deny1.changed === false, JSON.stringify(deny1));

  // 行中
  const deny2 = await probeInsert('<!-- STYLE_START -->', 8, 'X');
  check('禁止在标记行中间插入', deny2.changed === false, JSON.stringify(deny2));

  // DOCTYPE 行尾插入（这不是"写正文"，但按规则行尾放行；
  // 记录实际行为，如果是放行则说明规则边界就是这样，不是缺陷）
  const doctype = await probeInsert('<!DOCTYPE html>', 999, '\n<!-- 注释 -->');
  console.log('  INFO  DOCTYPE 行尾插入 => ' + (doctype.changed ? '放行' : '拦截'));

  // 删掉标记行的字符
  const deny3 = await page.evaluate(async function () {
    const ed = window.__editorTest;
    const model = ed.editor.getModel();
    const before = model.getValue();

    let target = -1;
    for (let i = 1; i <= model.getLineCount(); i++) {
      if (model.getLineContent(i).indexOf('<!-- STYLE_START -->') !== -1) {
        target = i;
        break;
      }
    }
    if (target < 0) return { error: 'no marker' };

    // 选中整行内容后删除
    ed.editor.setSelection({
      startLineNumber: target,
      startColumn: 1,
      endLineNumber: target,
      endColumn: model.getLineMaxColumn(target),
    });
    ed.editor.trigger('test', 'type', { text: '' });
    await new Promise(function (r) {
      setTimeout(r, 450);
    });
    return { changed: model.getValue() !== before };
  });
  check('禁止删除标记行内容', deny3.changed === false, JSON.stringify(deny3));

  // 标记必须仍然完整
  const stillIntact = await page.evaluate(function () {
    const text = window.__editorTest.editor.getModel().getValue();
    return {
      style: /<!--\s*STYLE_START\s*-->/.test(text) && /<!--\s*STYLE_END\s*-->/.test(text),
      edit: /<!--\s*EDIT_START\s*-->/.test(text) && /<!--\s*EDIT_END\s*-->/.test(text),
    };
  });
  check('四个标记仍然完整', stillIntact.style && stillIntact.edit, JSON.stringify(stillIntact));

  // ============================================================
  // 组件库插入：光标停在锁定行上时不能静默失败，也不能插到区段外
  // ============================================================
  //
  // 这一组的由来：直接"挪到锁定行之后"看似安全，但光标停在 EDIT_END 上时
  // 内容会落到区段外面 —— 保存只提交 style/editable 两段，那块内容会被
  // 悄悄丢掉。用户以为插进去了，其实什么都没存下来。
  //
  // 所以断言不能只看"内容变了"，要看"变在区段里面"。

  const insertAtMarker = async function (marker, componentId) {
    return await page.evaluate(
      async function (args) {
        const ed = window.__editorTest;
        const model = ed.editor.getModel();

        let target = -1;
        for (let i = 1; i <= model.getLineCount(); i++) {
          if (model.getLineContent(i).indexOf(args.marker) !== -1) {
            target = i;
            break;
          }
        }
        if (target < 0) return { error: 'marker not found: ' + args.marker };

        // 光标放在标记行行首 —— 最坏情况
        ed.editor.setPosition({ lineNumber: target, column: 1 });
        ed.editor.focus();
        await new Promise(function (r) {
          setTimeout(r, 100);
        });

        const before = model.getValue();
        const ok = ed.insert('<div class="marker-probe-' + args.tag + '"></div>\n', {
          cursor: 'after',
        });
        await new Promise(function (r) {
          setTimeout(r, 400);
        });

        const after = model.getValue();

        // 区段内 / 区段外各是什么
        const lines = after.split('\n');
        let s = -1;
        let e = -1;
        for (let i = 0; i < lines.length; i++) {
          if (/<!--\s*EDIT_START\s*-->/.test(lines[i])) s = i;
          if (/<!--\s*EDIT_END\s*-->/.test(lines[i])) e = i;
        }
        const inside = lines.slice(s + 1, e).join('\n');
        const probe = 'marker-probe-' + args.tag;

        return {
          ok: ok,
          changed: after !== before,
          inserted: after.indexOf(probe) !== -1,
          insideRegion: inside.indexOf(probe) !== -1,
          markersIntact:
            /<!--\s*EDIT_START\s*-->/.test(after) && /<!--\s*EDIT_END\s*-->/.test(after),
        };
      },
      { marker: marker, tag: componentId },
    );
  };

  const atStart = await insertAtMarker('<!-- EDIT_START -->', 'at-start');
  check(
    '光标在 EDIT_START 上插入：落在区段内',
    atStart.ok && atStart.changed && atStart.insideRegion && atStart.markersIntact,
    JSON.stringify(atStart),
  );

  const atEnd = await insertAtMarker('<!-- EDIT_END -->', 'at-end');
  check(
    '光标在 EDIT_END 上插入：落在区段内（不插到区段外）',
    atEnd.ok && atEnd.changed && atEnd.insideRegion && atEnd.markersIntact,
    JSON.stringify(atEnd),
  );

  // 正向：区段内正常位置插入，光标按 anchor 落位
  const insideOk = await page.evaluate(async function () {
    const ed = window.__editorTest;
    const model = ed.editor.getModel();
    let insideLine = -1;
    for (let i = 1; i <= model.getLineCount(); i++) {
      if (/marker-probe-at-start|正文/.test(model.getLineContent(i))) {
        insideLine = i;
        break;
      }
    }
    if (insideLine < 0) return { error: 'no inside line' };

    ed.editor.setPosition({ lineNumber: insideLine, column: 1 });
    ed.editor.focus();
    await new Promise(function (r) {
      setTimeout(r, 100);
    });

    const ok = ed.insert('<h2>章节标题</h2>\n', { cursor: 'inside', anchor: '章节标题' });
    await new Promise(function (r) {
      setTimeout(r, 300);
    });

    const sel = ed.editor.getSelection();
    return {
      ok: ok,
      selected: model.getValueInRange(sel),
      hasTag: model.getValue().indexOf('<h2>章节标题</h2>') !== -1,
    };
  });
  check(
    '区段内插入：选中占位文字',
    insideOk.ok && insideOk.hasTag && insideOk.selected === '章节标题',
    JSON.stringify(insideOk),
  );

  await browser.close();
  server.close();

  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) process.exitCode = 1;
});

// 编辑器离线自测
//
// 不连真实站点：用 Playwright 的 route 拦截 /api/*，喂固定数据。
// 目的是验证 UI、骨架锁定、保存载荷、标签切换这些纯前端行为，
// 不碰生产环境。
//
// 运行：
//   node run-selfcheck.mjs
//
// 依赖应用自己的静态服务（见下面 startServer），因此可以脱离 Rust 外壳跑。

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
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};

function startServer() {
  return new Promise(function (resolve) {
    const server = http.createServer(function (req, res) {
      let rel = decodeURIComponent(req.url.split('?')[0]);
      if (rel === '/' || rel === '') rel = '/index.html';

      const file = path.join(DIST, rel);
      if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', function () {
      resolve({ server: server, port: server.address().port });
    });
  });
}

// ============================================================
// 测试夹具
// ============================================================

// avatar_url 用 data URI：测试里不联网，也不能依赖站点图片。
// 一个 1×1 的透明 PNG 就够验证"卡片渲染了 img 元素"这条。
const USER = {
  id: 1,
  username: 'A_weixiao',
  is_owner: true,
  tab_size: 2,
  avatar_url:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
};

const DRAFT_HTML = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <title>测试草稿</title>
  <!-- STYLE_START -->

  <!-- STYLE_END -->
</head>
<body>
  <div class="wiki-wrapper">
    <main class="page-container">
      <div class="region-content">
        <div class="page-title">测试草稿</div>
        <!-- EDIT_START -->
        原始正文
        <!-- EDIT_END -->
      </div>
    </main>
  </div>
</body>
</html>`;

const SAVED_PAYLOADS = [];

function makeApiHandler() {
  return async function (route) {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;

    route.fulfill.bind(route);

    // ---------- GET ----------
    if (req.method() === 'GET') {
      if (p === '/api/account/bootstrap') {
        return route.fulfill({ json: { user: USER } });
      }
      if (p === '/api/draft') {
        return route.fulfill({
          json: [
            {
              path: 'drafts/test-draft.html',
              title: '测试草稿',
              tags: [],
              date: '2026-11-20 10:00',
              status: 'revision',
              author: 'A_weixiao',
              authorId: 1,
            },
          ],
        });
      }
      if (p === '/api/page') {
        return route.fulfill({
          json: { pages: [{ path: '/entity-1.html', title: 'Entity 1', authorId: 1, tags: [] }] },
        });
      }
      if (p === '/api/page/content') {
        return route.fulfill({
          json: {
            path: url.searchParams.get('path'),
            content: DRAFT_HTML,
            style: '',
            editable: '原始正文',
            hasStyleBoundary: true,
            hasEditBoundary: true,
          },
        });
      }
      if (p === '/api/page/history') {
        return route.fulfill({
          json: {
            revisions: [
              {
                sha: 'abcdef1234567890',
                action: 'Edit drafts/test-draft.html',
                user: 'A_weixiao',
                committedAt: new Date().toISOString(),
              },
            ],
          },
        });
      }
      if (p === '/api/page/revision-content') {
        return route.fulfill({ json: { content: '<html><!-- 历史版本 --></html>' } });
      }
      return route.fulfill({ json: {} });
    }

    // ---------- POST ----------
    if (p === '/api/page/content') {
      SAVED_PAYLOADS.push(JSON.parse(req.postData() || '{}'));
      return route.fulfill({ json: { success: true, path: '/drafts/test-draft.html' } });
    }
    return route.fulfill({ json: { success: true } });
  };
}

// ============================================================
// 测试步骤
// ============================================================

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok, detail: detail || '' });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

/** 关掉可能挡路的对话框，并把它的内容记下来，便于定位是谁弹的 */
async function dismissModals(page, where) {
  for (let i = 0; i < 4; i++) {
    const overlay = page.locator('.fw-modal-overlay');
    if ((await overlay.count()) === 0) return null;
    const title = await page
      .locator('.fw-modal-title')
      .first()
      .textContent()
      .catch(function () {
        return '';
      });
    const body = await page
      .locator('.fw-modal-body')
      .first()
      .textContent()
      .catch(function () {
        return '';
      });
    console.log('  [对话框@' + where + '] ' + title + ' :: ' + (body || '').slice(0, 120));
    const cancel = page.locator('.fw-modal-actions .fw-btn').first();
    if ((await cancel.count()) > 0) await cancel.click();
    await page.waitForTimeout(250);
  }
  return null;
}

async function run() {
  const { server, port } = await startServer();
  const base = 'http://127.0.0.1:' + port + '/';
  console.log('静态服务：' + base);

  // 用系统 Edge 而不是 Playwright 自带的 Chromium：
  // 应用运行在 WebView2 里，WebView2 就是 Edge 的 Chromium 内核，
  // 用同内核验证才能反映真实表现。
  // Linux 没有系统 Edge：使用 Playwright 自带的 Chromium（需先 npx playwright install chromium）。
  const browser = await chromium.launch(
    process.platform === 'linux'
      ? { args: ['--no-sandbox'] }
      : { channel: 'msedge', args: ['--disable-features=msEdgeSidebarV2'] },
  );
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

  const errors = [];
  page.on('pageerror', function (e) {
    errors.push(String(e));
  });
  // 记录哪些请求 404 了。Chromium 的 "Failed to load resource" 控制台消息
  // 不带 URL，没法靠文本过滤；改为先记录 404 的 URL，再在断言时排除已知的
  // 预期项（__packs.json 由应用外壳提供，纯静态服务下必然 404）。
  const notFound = [];
  page.on('response', function (r) {
    if (r.status() === 404) notFound.push(r.url());
  });

  page.on('console', function (msg) {
    if (msg.type() === 'error') errors.push('console: ' + msg.text());
  });

  await page.route('**/api/**', makeApiHandler());

  console.log('\n[1] 加载编辑器');
  await page.goto(base, { waitUntil: 'load' });

  await page.waitForSelector('#welcome', { timeout: 20000 });
  // Monaco 是 4.5 MB 的 bundle，首次解析要一会儿，等它真正挂上再断言
  await page
    .waitForSelector('.monaco-editor', { timeout: 25000 })
    .catch(function () {
      return null;
    });
  await page.waitForTimeout(500);

  check('界面渲染出来', await page.locator('#actbar').isVisible());
  // 此时还没打开文件，Monaco 用一个空 model 挂在编辑区。
  // 节点数断言放在这里不可靠（空编辑器在欢迎页下面可能被裁掉），
  // 真正验证放到 [3] 打开文件之后。
  check('欢迎页出现', await page.locator('#welcome').isVisible());
  // 账户现在渲染成卡片（.account-chip），不再是纯文字的 .status-item.user。
  // 卡片里有头像 + 用户名，与标题栏、站点右上角保持同一套视觉。
  check(
    '已识别登录用户（账户卡片）',
    (await page.locator('.account-chip').count()) > 0,
    (
      await page
        .locator('.account-chip-name')
        .textContent()
        .catch(function () {
          return '';
        })
    ) || '',
  );
  check(
    '账户卡片显示了头像',
    (await page.locator('.account-chip-avatar img').count()) > 0,
  );

  console.log('\n[2] 文件树');
  await page.waitForTimeout(600);
  const fileRows = await page.locator('.file-row').count();
  check('文件树列出了草稿与页面', fileRows >= 2, '共 ' + fileRows + ' 项');

  console.log('\n[3] 打开草稿');
  await page.locator('.file-row').first().click();
  await page.waitForSelector('.monaco-editor .view-lines', { timeout: 15000 });
  await page.waitForTimeout(900);

  check('打开后出现标签页', (await page.locator('.tab').count()) > 0);
  check(
    'Monaco 编辑器真正渲染',
    (await page.locator('.monaco-editor .view-lines').count()) > 0,
    'monaco 节点 ' + (await page.locator('.monaco-editor').count()),
  );
  const tabLabel = await page.locator('.tab.active .tab-label').textContent();
  check('标签页显示文件名', tabLabel === 'test-draft.html', tabLabel || '');

  const statusPath = await page.locator('.status-item.path').textContent().catch(function () {
    return '';
  });
  check('状态栏显示路径', (statusPath || '').indexOf('test-draft') !== -1, statusPath || '');

  check('锁定行已标记', (await page.locator('.fw-locked-line').count()) > 0);
  const lockBadge = await page.locator('.status-item.lock').textContent().catch(function () {
    return '';
  });
  check('状态栏显示骨架行数', /骨架\s*\d+/.test(lockBadge || ''), lockBadge || '');

  console.log('\n[4] 骨架锁定：改标记行应被拒绝');
  // 光标定位到 EDIT_START 这一行（锁定行）
  const lockTest = await page.evaluate(async function () {
    const ed = window.__editorTest;
    if (!ed) return { skipped: true };
    const model = ed.editor.getModel();
    const total = model.getLineCount();
    let markerLine = -1;
    for (let i = 1; i <= total; i++) {
      if (/<!--\s*EDIT_START\s*-->/.test(model.getLineContent(i))) {
        markerLine = i;
        break;
      }
    }
    if (markerLine < 0) return { skipped: true };

    const before = model.getValue();
    // 把光标放到标记行行尾，模拟"直接在标记行上打字"
    ed.editor.setPosition({ lineNumber: markerLine, column: model.getLineMaxColumn(markerLine) });
    ed.editor.trigger('test', 'type', { text: 'XXX' });
    await new Promise(function (r) {
      setTimeout(r, 350);
    });
    const after = model.getValue();
    return {
      skipped: false,
      markerLine: markerLine,
      changed: before !== after,
      stillHasMarker: /<!--\s*EDIT_START\s*-->/.test(after),
    };
  });

  if (lockTest.skipped) {
    check('骨架锁定（无法探针）', false, '未暴露测试句柄');
  } else {
    check(
      '在标记行上打字被拦下',
      lockTest.changed === false,
      lockTest.changed ? '内容被改动了（锁定失效）' : '内容未变',
    );
    check('标记仍完整', lockTest.stillHasMarker === true);
  }

  console.log('\n[5] 正常编辑正文应成功');
  const editTest = await page.evaluate(async function () {
    const ed = window.__editorTest;
    if (!ed) return { skipped: true };
    const model = ed.editor.getModel();
    let editLine = -1;
    for (let i = 1; i <= model.getLineCount(); i++) {
      if (model.getLineContent(i).trim() === '原始正文') {
        editLine = i;
        break;
      }
    }
    if (editLine < 0) return { skipped: true };

    ed.editor.setPosition({ lineNumber: editLine, column: 1 });
    ed.editor.trigger('test', 'type', { text: '新增内容。' });
    await new Promise(function (r) {
      setTimeout(r, 300);
    });
    return { skipped: false, text: model.getValue(), editLine: editLine };
  });

  check(
    '正文可以被编辑',
    !editTest.skipped && String(editTest.text).indexOf('新增内容') !== -1,
    editTest.skipped ? '未找到正文行' : '',
  );

  const dirtyCount = await page.locator('.tab-dirty').count();
  check('标签显示未保存标记', dirtyCount > 0, String(dirtyCount));

  console.log('\n[6] 保存：只提交区段');
  SAVED_PAYLOADS.length = 0;
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(1500);

  const payload = SAVED_PAYLOADS[0];
  check('发起了保存请求', !!payload, String(SAVED_PAYLOADS.length) + ' 次');
  if (payload) {
    check('载荷带 path', typeof payload.path === 'string', payload.path);
    check('载荷只含 style/editable（不含整篇 content）', payload.content === undefined);
    check('editable 含新内容', String(payload.editable || '').indexOf('新增内容') !== -1);
    check(
      'editable 不含页面骨架',
      String(payload.editable || '').indexOf('<!DOCTYPE') === -1 &&
        String(payload.editable || '').indexOf('<html') === -1,
    );
  }

  // 保存成功会弹一个确认框；先关掉，后续步骤才点得到
  await dismissModals(page, '保存成功');
  check('保存成功提示已关闭', (await page.locator('.fw-modal-overlay').count()) === 0);

  console.log('\n[7] 历史版本');
  await dismissModals(page, '保存后');
  await page.locator('.actbar-btn[data-view="history"]').click();
  await page.waitForTimeout(900);
  check('历史列表出现', (await page.locator('.hist-row').count()) > 0);

  await page.locator('.hist-row').first().click();
  await page.waitForTimeout(900);
  await dismissModals(page, '打开历史后');
  const tabCount = await page.locator('.tab').count();
  check('历史版本以只读标签打开', tabCount >= 2, '标签数 ' + tabCount);
  const modeText = await page.locator('.status-item.mode').textContent().catch(function () {
    return '';
  });
  check('只读标签显示「只读」', (modeText || '').indexOf('只读') !== -1, modeText || '');

  console.log('\n[8] 标签切换不丢内容（回归）');
  // 之前这里有个 bug：切标签时把 text 当空串传下去，导致内容被清空。
  const switchTest = await page.evaluate(function () {
    const ed = window.__editorTest;
    const st = window.__fwState;
    if (!ed || !st) return { skipped: true };
    const draftTab = st.tabs.find(function (t) {
      return t.path.indexOf('test-draft') !== -1 && !t.virtual;
    });
    const historyTab = st.tabs.find(function (t) {
      return t.virtual;
    });
    if (!draftTab || !historyTab) return { skipped: true };

    const before = ed.editor.getModel() ? null : null;
    void before;

    // 先记下草稿内容，切到历史，再切回来比对
    return { skipped: false, draftPath: draftTab.path, historyPath: historyTab.path };
  });

  if (!switchTest.skipped) {
    // 先明确切到草稿标签，再取内容当基准。
    // （前面步骤可能停在历史标签上，不先切会拿错文件的快照。）
    const draftIdx = await page.evaluate(function (p) {
      return window.__fwState.tabs.findIndex(function (t) {
        return t.path === p;
      });
    }, switchTest.draftPath);
    const historyIdx = await page.evaluate(function (p) {
      return window.__fwState.tabs.findIndex(function (t) {
        return t.path === p;
      });
    }, switchTest.historyPath);

    await page.locator('.tab').nth(draftIdx).click();
    await page.waitForTimeout(600);

    const beforeText = await page.evaluate(function () {
      return window.__editorTest.editor.getModel().getValue();
    });

    // 切到历史，再切回草稿
    await page.locator('.tab').nth(historyIdx).click();
    await page.waitForTimeout(600);
    await page.locator('.tab').nth(draftIdx).click();
    await page.waitForTimeout(600);

    const afterText = await page.evaluate(function () {
      return window.__editorTest.editor.getModel().getValue();
    });

    check(
      '切走再切回，内容仍在',
      beforeText.length > 100 && beforeText === afterText,
      beforeText.length + ' → ' + afterText.length + ' 字符',
    );
  } else {
    check('切走再切回，内容仍在', false, '未找到两个标签');
  }

  console.log('\n[9] 命令面板（Ctrl+Shift+P）');
  // 命令面板是重构后新增的核心入口：所有动作都从这里可达
  await page.keyboard.press('Control+Shift+P');
  await page.waitForTimeout(300);

  const paletteOpen = await page.evaluate(function () {
    const el = document.querySelector('.fw-command-palette');
    return !!el && !el.hidden;
  });
  check('命令面板能打开', paletteOpen);

  const paletteItems = await page.locator('.fw-command-item').count();
  check('面板列出命令', paletteItems > 10, paletteItems + ' 条');

  // 快捷键反查：保存命令应当显示 Ctrl+S
  const saveKey = await page.evaluate(function () {
    const rows = Array.from(document.querySelectorAll('.fw-command-item'));
    const row = rows.find(function (r) {
      return (r.getAttribute('data-command') || '') === 'workbench.action.files.save';
    });
    if (!row) return '';
    const key = row.querySelector('.fw-command-key');
    return key ? key.textContent : '';
  });
  check('面板显示命令快捷键', /Ctrl\+S/.test(saveKey || ''), saveKey || '');

  // 搜索过滤
  await page.locator('#commandPaletteInput').fill('主题');
  await page.waitForTimeout(250);
  const filteredCount = await page.locator('.fw-command-item').count();
  check('搜索能过滤命令', filteredCount > 0 && filteredCount < paletteItems, filteredCount + ' 条');

  // Esc 关闭
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const paletteClosed = await page.evaluate(function () {
    const el = document.querySelector('.fw-command-palette');
    return !el || el.hidden;
  });
  check('Esc 能关闭面板', paletteClosed);

  console.log('\n[10] 命令服务与快捷键注册表');
  const arch = await page.evaluate(function () {
    const wb = window.__fwWorkbench;
    if (!wb) return { error: 'no __fwWorkbench' };

    const commands = wb.commands;
    const keybindings = wb.keybindings;

    const ids = commands.listCommands().map(function (c) {
      return c.id;
    });

    return {
      commandCount: ids.length,
      hasSave: ids.indexOf('workbench.action.files.save') !== -1,
      hasClose: ids.indexOf('workbench.action.closeTab') !== -1,
      hasPalette: ids.indexOf('workbench.action.showCommands') !== -1,
      saveBinding: keybindings.lookupKeybinding('workbench.action.files.save'),
      bindings: keybindings.listBindings().length,
      serviceCount: wb.services.accessor.instantiatedIds.length,
    };
  });

  if (arch.error) {
    check('命令服务可访问', false, arch.error);
  } else {
    check(
      '命令已集中注册',
      arch.hasSave && arch.hasClose && arch.hasPalette,
      arch.commandCount + ' 条命令',
    );
    check('快捷键可反查', arch.saveBinding === 'Ctrl+S', arch.saveBinding || '(空)');
    check('快捷键注册表有绑定', arch.bindings >= 8, arch.bindings + ' 条');
    check('服务容器已装配', arch.serviceCount >= 5, arch.serviceCount + ' 个服务');
  }

  console.log('\n[11] 事件驱动的状态同步');
  // 这批断言验证"改状态 → 事件 → 界面自动跟"这条链。
  // 改造前靠各处手动调 renderXxx()，这里直接改服务，看界面是否自己变。
  const reactive = await page.evaluate(async function () {
    const wb = window.__fwWorkbench;
    if (!wb) return { error: 'no __fwWorkbench' };

    const workbench = wb.workbench;
    const tabsBefore = document.querySelectorAll('.tab').length;

    // 直接往工作台服务里塞一个标签，不碰 DOM
    workbench.open('/drafts/reactive-probe.html', { kind: 'readonly', virtual: true });
    await new Promise(function (r) {
      setTimeout(r, 150);
    });
    const tabsAfter = document.querySelectorAll('.tab').length;

    // 收尾：删掉这个探针标签
    workbench.close('/drafts/reactive-probe.html');
    await new Promise(function (r) {
      setTimeout(r, 150);
    });
    const tabsRestored = document.querySelectorAll('.tab').length;

    return {
      tabsBefore: tabsBefore,
      tabsAfter: tabsAfter,
      tabsRestored: tabsRestored,
    };
  });

  if (reactive.error) {
    check('状态变化自动驱动界面', false, reactive.error);
  } else {
    check(
      '状态变化自动驱动界面',
      reactive.tabsAfter === reactive.tabsBefore + 1 &&
        reactive.tabsRestored === reactive.tabsBefore,
      reactive.tabsBefore + ' → ' + reactive.tabsAfter + ' → ' + reactive.tabsRestored,
    );
  }

  console.log('\n[12] 认证复用站点（不再自带登录 UI）');
  // 这一组守的是"编辑器不要再长出一套自己的登录注册面板"。
  // 曾经编辑器自带 AuthView（288 行），与站点 js/account.js 重复演进：
  // 站点有邮箱登录、协议勾选、邮箱可用性校验，编辑器只有用户名 + 密码。
  const authArch = await page.evaluate(function () {
    const wb = window.__fwWorkbench;
    if (!wb) return { error: 'no __fwWorkbench' };

    const commands = wb.commands;
    const ids = commands.listCommands().map(function (c) {
      return c.id;
    });

    // 活动栏里不应再有 login/logout/auth 这类按钮
    const actbarKeys = Array.from(document.querySelectorAll('.actbar-btn')).map(function (b) {
      return b.getAttribute('data-view') || b.getAttribute('data-action') || '';
    });

    // 编辑器页面里不应出现自定义认证表单
    const hasAuthForm =
      !!document.querySelector('.auth-form') ||
      !!document.querySelector('.auth-turnstile') ||
      !!document.getElementById('authEmail');

    return {
      actbarKeys: actbarKeys,
      hasAuthForm: hasAuthForm,
      hasLoginCmd: ids.indexOf('workbench.action.login') !== -1,
      hasLogoutCmd: ids.indexOf('workbench.action.logout') !== -1,
    };
  });

  if (authArch.error) {
    check('认证架构可检查', false, authArch.error);
  } else {
    check(
      '活动栏没有登录/退出按钮',
      authArch.actbarKeys.indexOf('login') === -1 &&
        authArch.actbarKeys.indexOf('logout') === -1 &&
        authArch.actbarKeys.indexOf('auth') === -1,
      authArch.actbarKeys.join(','),
    );
    check('编辑器页面不含自建认证表单', authArch.hasAuthForm === false);
    // 命令仍保留（供状态栏卡片与命令面板使用），但实现是委托给站点
    check('登录命令仍然存在（委托站点）', authArch.hasLoginCmd && authArch.hasLogoutCmd);
  }

  // 登记一条断言：登录命令的实现必须是"委托宿主"，而不是自己弹面板。
  //
  // 直接看源码比在页面里反射服务标识可靠：IHostBridgeService 是 Symbol，
  // 从 Playwright 的 evaluate 里拿不到。
  const commandsSrc = fs.readFileSync(
    path.join(__dirname, 'src', 'web', 'workbench', 'commands.js'),
    'utf8',
  );
  const bridgeSrc = fs.readFileSync(
    path.join(__dirname, 'src', 'web', 'services', 'host-bridge.js'),
    'utf8',
  );

  check(
    '登录命令委托给站点（requestSiteAuth）',
    /requestSiteAuth/.test(commandsSrc) && /fw:open-site-auth/.test(bridgeSrc),
  );
  check(
    '退出登录委托给站点（requestSiteLogout）',
    /requestSiteLogout/.test(commandsSrc) && /fw:site-logout/.test(bridgeSrc),
  );
  check(
    '编辑器不再包含自建认证视图',
    !fs.existsSync(path.join(__dirname, 'src', 'web', 'workbench', 'auth-view.js')),
  );

  console.log('\n[13] 组件库');

  // 组件库补的是 VS Code 插件里那个 openComponentLibrary 的功能缺口。
  // 要验四件事：侧栏能切过去、组件按组列出、点击能真的插进编辑器、
  // 只读标签里插不进去（但列表仍然可见）。
  {
    // 前面的步骤可能停在只读的历史标签上，这里显式切回可编辑的草稿。
    // 断言不该依赖上一步留下的状态——那是最难查的一类测试脆弱性。
    await page.evaluate(function () {
      const st = window.__fwState;
      const draft = st.tabs.find(function (t) {
        return t.path.indexOf('test-draft') !== -1 && !t.virtual;
      });
      if (draft) window.__fwWorkbench.commands.executeCommand('workbench.action.activateTab', draft.path);
    });
    await page.waitForTimeout(500);

    // 把光标放到 EDIT 区段第一行的行首，让插入位置可预测。
    // 不去找「原始正文」这个字符串——前面的步骤已经改过那一行，
    // 拿内容做定位会让这条断言跟着上一步的实现细节碎。
    const caretPlaced = await page.evaluate(function () {
      const ed = window.__editorTest;
      if (!ed) return false;
      const model = ed.editor.getModel();
      for (let i = 1; i <= model.getLineCount(); i++) {
        if (/^\s*<!--\s*EDIT_START\s*-->\s*$/.test(model.getLineContent(i))) {
          const line = Math.min(i + 1, model.getLineCount());
          ed.editor.setPosition({ lineNumber: line, column: 1 });
          ed.editor.focus();
          return true;
        }
      }
      return false;
    });
    check('组件库测试前已定位插入点', caretPlaced);

    await page.locator('.actbar-btn[data-view="components"]').click();
    await page.waitForTimeout(400);

    const compView = await page.evaluate(function () {
      return {
        rows: document.querySelectorAll('.comp-row').length,
        groups: Array.from(document.querySelectorAll('.side-head-title')).map(function (n) {
          return n.textContent;
        }),
        title: (document.getElementById('sidebarTitle') || {}).textContent || '',
        disabled: document.querySelectorAll('.comp-row:disabled').length,
        hasH2: !!document.querySelector('.comp-row[data-component="h2"]'),
        hasRating: !!document.querySelector('.comp-row[data-component="rating-region"]'),
      };
    });

    check('组件库视图可切换', compView.title === '组件库', compView.title);
    check('组件按组列出', compView.rows >= 20, compView.rows + ' 个组件');
    check('分组标题正常', compView.groups.length >= 6, compView.groups.slice(0, 4).join(' / '));
    check('可编辑标签下组件可点击', compView.disabled === 0, compView.disabled + ' 个禁用');
    check('覆盖标题与评级卡两类', compView.hasH2 && compView.hasRating);

    // 筛选框要能过滤组件（按名字），清空后恢复全部。
    // 同时验证"换视图会清掉上一个视图的筛选词"——不清的话从资源管理器
    // 搜过的词会带过来，把组件库过滤成空白。
    await page.locator('#fileFilter').fill('评级卡');
    await page.waitForTimeout(300);
    const filtered = await page.evaluate(function () {
      return {
        rows: document.querySelectorAll('.comp-row').length,
        names: Array.from(document.querySelectorAll('.comp-name')).map(function (n) {
          return n.textContent;
        }),
      };
    });
    check(
      '筛选框能过滤组件',
      filtered.rows > 0 && filtered.rows < 29 && filtered.names.every(function (n) {
        return n.indexOf('评级卡') !== -1;
      }),
      filtered.rows + ' 个：' + filtered.names.join(' / '),
    );

    await page.locator('#fileFilter').fill('');
    await page.waitForTimeout(300);

    // 去别的视图再回来，筛选框应该是空的
    await page.locator('.actbar-btn[data-view="files"]').click();
    await page.locator('#fileFilter').fill('nonexistent-xyz');
    await page.locator('.actbar-btn[data-view="components"]').click();
    await page.waitForTimeout(300);
    const afterSwitch = await page.evaluate(function () {
      return {
        value: (document.getElementById('fileFilter') || {}).value,
        rows: document.querySelectorAll('.comp-row').length,
      };
    });
    check(
      '换视图会清掉上一个视图的筛选词',
      afterSwitch.value === '' && afterSwitch.rows === 29,
      'value=' + JSON.stringify(afterSwitch.value) + ' rows=' + afterSwitch.rows,
    );

    // 点击「章节标题」并在编辑器里确认插入了 <h2>
    const before = await page.evaluate(function () {
      return window.__editorTest.editor.getModel().getValue();
    });

    await page.locator('.comp-row[data-component="h2"]').click();
    await page.waitForTimeout(400);

    const after = await page.evaluate(function () {
      return window.__editorTest.editor.getModel().getValue();
    });

    check('点击组件后内容变长', after.length > before.length, before.length + ' → ' + after.length);
    check('插入了 h2 标签', /<h2>章节标题<\/h2>/.test(after));

    // 插入后应选中占位文字（「章节标题」），用户直接打字就替换掉它。
    // 这比"光标停在某处"更好用，也是判断锚点有没有生效的依据。
    const caret = await page.evaluate(function () {
      const ed = window.__editorTest.editor;
      const sel = ed.getSelection();
      const model = ed.getModel();
      return {
        selected: model.getValueInRange(sel),
        empty: sel.isEmpty(),
        lineText: model.getLineContent(sel.startLineNumber),
      };
    });
    check(
      '插入后选中占位文字',
      caret.selected === '章节标题' && caret.empty === false,
      JSON.stringify(caret.selected) + ' @ ' + JSON.stringify(caret.lineText.slice(0, 40)),
    );

    // 直接打字应该替换掉占位文字，而不是拼在它旁边
    await page.keyboard.type('全新标题');
    await page.waitForTimeout(300);
    const typed = await page.evaluate(function () {
      return window.__editorTest.editor.getModel().getValue();
    });
    check('直接打字替换占位文字', /<h2>全新标题<\/h2>/.test(typed));

    // 撤销：插入与随后的打字是两次编辑，撤两次应回到插入前。
    // （不要求"一次撤销撤回整个插入"——那是 executeEdits 本身的行为，
    //   已经在 check-undo.mjs 里单独验过。）
    await page.evaluate(function () {
      const ed = window.__editorTest.editor;
      ed.trigger('test', 'undo', null);
      ed.trigger('test', 'undo', null);
    });
    await page.waitForTimeout(300);
    const undone = await page.evaluate(function () {
      return window.__editorTest.editor.getModel().getValue();
    });
    check(
      '撤销可撤回插入与打字',
      undone.indexOf('<h2>') === -1,
      'h2 剩余 ' + (undone.match(/<h2>/g) || []).length,
    );

    // 只读标签：列表仍然可见，但点不动
    const readOnlyState = await page.evaluate(function () {
      const st = window.__fwState;
      const hist = st.tabs.find(function (t) {
        return t.virtual;
      });
      if (hist) window.__fwWorkbench.commands.executeCommand('workbench.action.activateTab', hist.path);
      return !!hist;
    });
    if (readOnlyState) {
      await page.waitForTimeout(500);
      const ro = await page.evaluate(function () {
        return {
          rows: document.querySelectorAll('.comp-row').length,
          disabled: document.querySelectorAll('.comp-row:disabled').length,
          hint: Array.from(document.querySelectorAll('.side-hint')).map(function (n) {
            return n.textContent;
          }),
        };
      });
      check(
        '只读标签里组件列表仍可见但禁用',
        ro.rows > 0 && ro.disabled === ro.rows,
        ro.rows + ' 个 / 禁用 ' + ro.disabled,
      );
      check(
        '只读标签给出了说明',
        ro.hint.some(function (h) {
          return h.indexOf('只读') !== -1;
        }),
        ro.hint.join(' | '),
      );
    } else {
      check('只读标签里组件列表仍可见但禁用', false, '没有只读标签可测');
    }

    // 收尾：切回可编辑草稿，后面的步骤要在这个标签上工作
    await page.evaluate(function () {
      const st = window.__fwState;
      const draft = st.tabs.find(function (t) {
        return t.path.indexOf('test-draft') !== -1 && !t.virtual;
      });
      if (draft) window.__fwWorkbench.commands.executeCommand('workbench.action.activateTab', draft.path);
    });
    await page.waitForTimeout(400);
  }

  console.log('\n[14] 主题切换');
  const themeBefore = await page.evaluate(function () {
    return document.documentElement.getAttribute('data-theme');
  });
  await page.locator('.actbar-btn[data-view="files"]').click();
  await page.keyboard.press('Control+Shift+T');
  await page.waitForTimeout(400);
  const themeAfter = await page.evaluate(function () {
    return document.documentElement.getAttribute('data-theme');
  });
  check('深浅色切换生效', themeBefore !== themeAfter, themeBefore + ' → ' + themeAfter);

  // 切回深色再截图
  if (themeAfter !== 'dark') {
    await page.keyboard.press('Control+Shift+T');
    await page.waitForTimeout(400);
  }

  console.log('\n[15] 截图');
  await page.locator('.actbar-btn[data-view="files"]').click();
  await page.locator('.tab').first().click();
  await page.waitForTimeout(1000);
  const shotDir = path.join(__dirname, 'screenshots');
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, 'editor-main.png') });
  console.log('  已保存 screenshots/editor-main.png');

  console.log('\n[16] 控制台错误');
  // 只把"预期之内"的 404 对应到控制台错误上排除掉。
  //
  // 判据：如果所有 404 都落在 __packs.json（本自测没有应用外壳，必然 404），
  // 那么这条 "Failed to load resource" 就是它引起的，不算缺陷。
  const unexpected404 = notFound.filter(function (u) {
    return u.indexOf('__packs.json') === -1;
  });

  const realErrors = errors.filter(function (e) {
    if (e.indexOf('favicon') !== -1) return false;
    // 抽象的资源加载失败消息：只有在我们确认 404 全是预期项时才放过
    if (
      e.indexOf('Failed to load resource') !== -1 &&
      unexpected404.length === 0
    ) {
      return false;
    }
    return true;
  });
  check('无未捕获错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
  check('没有意外的 404', unexpected404.length === 0, unexpected404.slice(0, 3).join(' | '));

  await browser.close();
  server.close();

  // ---- 汇总 ----
  const failed = results.filter(function (r) {
    return !r.ok;
  });
  console.log('\n========================================');
  console.log('通过 ' + (results.length - failed.length) + ' / ' + results.length);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach(function (f) {
      console.log('  - ' + f.name + (f.detail ? '  (' + f.detail + ')' : ''));
    });
    process.exitCode = 1;
  }
}

run().catch(function (e) {
  console.error('自测崩溃：', e);
  process.exitCode = 1;
});

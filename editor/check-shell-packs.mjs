// 真实外壳链路验证（离线版）
//
// 前面 check-packs.mjs 用自制页面测加载器逻辑；这里用**真实的应用外壳**
// 驱动，只是把站点换成本地静态服务（线上还没部署新文件）。
//
// 验证的正是上线后会发生的事：
//   应用打开站点 → URL 带 __fw_host → 站点脚本认出应用 → 拉本地包并注入
//
// 用法：node check-shell-packs.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_ROOT = path.resolve(__dirname, '..', '..', 'facesworld');
// Linux 可执行文件没有 .exe 后缀；Windows 保持原路径。
const EXE = path.resolve(
  __dirname,
  '..',
  'target',
  'release',
  process.platform === 'win32' ? 'FacesWorld.exe' : 'FacesWorld',
);

const CDP_PORT = 9666;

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

// 首页：跟真实站点结构一致的最小版本。
// 直接复用站点 index.html 会依赖一堆接口，离线跑不通。
const HOME = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<title>Face's World 离线测试</title>
<link rel="stylesheet" href="/css/common.css">
</head>
<body>
<aside class="left-sidebar" id="leftSidebar"></aside>
<div class="wiki-wrapper">
  <header class="site-header"></header>
  <main class="page-container">
    <div class="region-content">
      <div class="page-title">资源包链路测试</div>
      <p>这个页面用来验证：应用打开站点时会带上宿主端口，站点据此加载本地资源包。</p>
      <span class="sb-badge">badge</span>
    </div>
  </main>
  <footer class="site-footer"></footer>
</div>
<script src="/js/host-detect.js"></script>
<script src="/js/resourcepacks.js"></script>
</body>
</html>`;

const server = http.createServer(function (req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const rel = decodeURIComponent(u.pathname);

  if (rel === '/' || rel === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HOME);
    return;
  }

  const file = path.join(SITE_ROOT, rel);
  if (!file.startsWith(SITE_ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('not found');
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

if (!fs.existsSync(EXE)) {
  console.error('找不到可执行文件：' + EXE + '\n请先在仓库根运行 cargo build --release。');
  process.exit(1);
}

// 装一个临时包，验证完删掉。
//
// 为什么测试要自己装：resourcepacks 出厂是空目录（自带内容不放在那儿），
// 所以测试不能假设里面已经有包。用 examples/sample-mono 作素材，
// 复制成 _test-pack 再清理，不污染用户的目录。
const EXAMPLES = path.resolve(__dirname, '..', 'examples', 'sample-mono');
// 资源包目录：Windows 在可执行文件旁；Linux / macOS 在每用户数据目录的 FacesWorld/resourcepacks。
const packsRoot =
  process.platform === 'linux'
    ? path.join(
        process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
          ? process.env.XDG_DATA_HOME
          : path.join(process.env.HOME || '', '.local', 'share'),
        'FacesWorld',
        'resourcepacks',
      )
    : path.resolve(EXE, '..', 'resourcepacks');
const testPackDir = path.join(packsRoot, '_test-pack');

function installTestPack() {
  fs.mkdirSync(testPackDir, { recursive: true });
  for (const f of fs.readdirSync(EXAMPLES)) {
    fs.copyFileSync(path.join(EXAMPLES, f), path.join(testPackDir, f));
  }
}

function removeTestPack() {
  try {
    fs.rmSync(testPackDir, { recursive: true, force: true });
  } catch (e) {}
}

installTestPack();

await new Promise(function (resolve) {
  server.listen(0, '127.0.0.1', resolve);
});
const sitePort = server.address().port;
console.log('本地站点：http://127.0.0.1:' + sitePort);

// 启动应用，指向本地站点，并开远程调试
const child = execFile(
  EXE,
  ['http://127.0.0.1:' + sitePort + '/'],
  {
    env: Object.assign({}, process.env, {
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + CDP_PORT,
    }),
  },
  function () {},
);

// 等 WebView2 起来并完成首次加载。
//
// 轮询而不是固定 sleep：应用冷启动时间受机器负载影响很大（首次解压 WebView2
// 运行时、杀软扫描都可能拖到十几秒）。固定等待要么不够、要么白等。
let browser = null;
const deadline = Date.now() + 40000;
while (Date.now() < deadline) {
  await new Promise(function (r) {
    setTimeout(r, 1500);
  });
  try {
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
    break;
  } catch (e) {
    // 还没起来，继续等
  }
}

if (!browser) {
  console.log('  FAIL  连不上应用调试端口（等待 40s 超时）');
  console.log('  提示：端口 ' + CDP_PORT + ' 可能被上一次残留的进程占用。');
  child.kill();
  server.close();
  removeTestPack();
  process.exit(1);
}

let page = null;
for (const ctx of browser.contexts()) {
  for (const p of ctx.pages()) page = p;
}

check('连上应用内页面', !!page, page ? page.url() : '无页面');

if (page) {
  await page.waitForTimeout(2500);
  console.log('  URL：' + page.url());

  check('URL 携带 __fw_host', /__fw_host=\d+/.test(page.url()), page.url());

  const diag = await page.evaluate(async function () {
    const out = {
      hasFwHost: typeof window.fwHost === 'object',
      isApp: null,
      links: Array.from(document.querySelectorAll('link[data-fw-pack]')).map(function (l) {
        return l.getAttribute('href');
      }),
      loaded: window.fwResourcePacks ? window.fwResourcePacks.loaded : null,
      failed: window.fwResourcePacks ? window.fwResourcePacks.failed : null,
    };
    if (window.fwHost) {
      const pr = await window.fwHost.probeAsync();
      out.isApp = pr.isApp;
      out.packsBase = pr.packsBase;
    }
    return out;
  });

  console.log('  诊断：' + JSON.stringify(diag));

  check('站点脚本已加载', diag.hasFwHost);
  check('认出这是应用', diag.isApp === true, String(diag.isApp));
  check('CSS 已注入页面', diag.links.length > 0, JSON.stringify(diag.links));
  check(
    '记录了已加载的包',
    !!diag.loaded && diag.loaded.indexOf('sample-mono') !== -1,
    JSON.stringify(diag.loaded),
  );

  // 样式真的生效：包给 .sb-badge 上了 grayscale
  const styleApplied = await page.evaluate(function () {
    const el = document.querySelector('.sb-badge');
    if (!el) return null;
    return getComputedStyle(el).filter;
  });
  check(
    '包内样式命中元素',
    styleApplied && styleApplied !== 'none',
    String(styleApplied),
  );

  await page.screenshot({ path: 'screenshots/packs-real-shell.png' });
  console.log('  已保存 screenshots/packs-real-shell.png');
}

await browser.close();
child.kill();
server.close();
removeTestPack();

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) process.exitCode = 1;

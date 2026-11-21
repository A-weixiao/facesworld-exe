// 真实应用内验证：维基视图是否真的加载了资源包
//
// 连应用的远程调试端口，直接在跑着的维基页面里查：
//   1. URL 上有没有 __fw_host
//   2. host-detect 有没有认出应用
//   3. 资源包的 CSS 有没有插进 head
//
// 这是最接近用户实测的一条验证——前面 check-packs.mjs 用的是自制页面，
// 这里用的是真实的线上站点 + 真实的应用外壳。
//
// 用法：node check-packs-live.mjs <CDP 端口>

import { chromium } from 'playwright';

const cdp = process.argv[2];
if (!cdp) {
  console.error('用法：node check-packs-live.mjs <CDP 端口>');
  process.exit(1);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

const browser = await chromium.connectOverCDP('http://127.0.0.1:' + cdp);

let page = null;
for (const ctx of browser.contexts()) {
  for (const p of ctx.pages()) {
    if (p.url().indexOf('__editor') === -1) page = p;
  }
}

if (!page) {
  console.log('  FAIL  找不到维基页面');
  await browser.close();
  process.exit(1);
}

console.log('页面：' + page.url());

const errors = [];
page.on('pageerror', function (e) {
  errors.push(String(e));
});

// 等站点脚本跑完（线上站点资源多，给足时间）
await page.waitForTimeout(6000);

check('URL 携带 __fw_host', /__fw_host=\d+/.test(page.url()), page.url());

const diag = await page.evaluate(async function () {
  const out = {
    hasFwHost: typeof window.fwHost === 'object',
    port: window.fwHost && window.fwHost.detectPort ? window.fwHost.detectPort() : null,
    isApp: null,
    packLinks: Array.from(document.querySelectorAll('link[data-fw-pack]')).map(function (l) {
      return l.getAttribute('href');
    }),
    state: typeof window.fwResourcePacks,
    loaded: window.fwResourcePacks ? window.fwResourcePacks.loaded : null,
    failed: window.fwResourcePacks ? window.fwResourcePacks.failed : null,
  };

  if (window.fwHost) {
    const pr = await window.fwHost.probeAsync();
    out.isApp = pr.isApp;
  }
  return out;
});

console.log('  诊断：' + JSON.stringify(diag));

check('站点发现有 host-detect', diag.hasFwHost);
check('站点认出这是应用', diag.isApp === true, String(diag.isApp));
check(
  '资源包 CSS 已注入到维基页面',
  diag.packLinks.length > 0,
  JSON.stringify(diag.packLinks),
);
check(
  '加载器记录了已加载的包',
  !!diag.loaded && diag.loaded.indexOf('sample-mono') !== -1,
  JSON.stringify(diag.loaded),
);
check('没有加载失败的文件', !!diag.failed && diag.failed.length === 0, JSON.stringify(diag.failed));
check('无脚本错误', errors.length === 0, errors.slice(0, 2).join(' | '));

await page.screenshot({ path: 'screenshots/packs-live-wiki.png' });
console.log('  已保存 screenshots/packs-live-wiki.png');

await browser.close();

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) process.exitCode = 1;

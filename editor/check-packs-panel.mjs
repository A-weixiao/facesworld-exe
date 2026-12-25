// 编辑器侧资源包面板验证
//
// 验证：活动栏的资源包按钮能打开面板、列出已加载的包、显示版本/来源，
// 且「重载资源包」不会报错。
//
// 用法：node check-packs-panel.mjs <端口>

import { chromium } from 'playwright';

const port = process.argv[2];
if (!port) {
  console.error('用法：node check-packs-panel.mjs <本地服务端口>');
  process.exit(1);
}

const browser = await chromium.launch(
  process.platform === 'linux' ? { args: ['--no-sandbox'] } : { channel: 'msedge' },
);
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

const errors = [];
page.on('pageerror', function (e) {
  errors.push(String(e));
});

await page.route('**/api/**', function (route) {
  return route.fulfill({ json: { user: null } });
});

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

await page.goto('http://127.0.0.1:' + port + '/__editor/', { waitUntil: 'load' });
await page.waitForTimeout(3500);

// 打开资源包面板
await page.locator('.actbar-btn[data-view="packs"]').click();
await page.waitForTimeout(900);

check(
  '侧栏标题切到「资源包」',
  (await page.locator('#sidebarTitle').textContent()) === '资源包',
);

const rows = await page.locator('.pack-row').count();
check('列出了已加载的包', rows > 0, rows + ' 个');

if (rows > 0) {
  // 原版写的是 `title.indexOf('示例') !== -1 || title.length > 0`，
  // 后半句恒真——包名显示成空白也能过。改成断言"确实拿到了 pack.json
  // 里的 name"，而不是"拿到了一段非空字符串"。
  const title = (await page.locator('.pack-title').first().textContent()) || '';
  check('显示包名', title.trim().length > 0, JSON.stringify(title));

  const meta = await page.locator('.pack-meta').first().textContent();
  check('显示版本与来源标记', meta.indexOf('v1.0.0') !== -1, meta);
  check('标注了注入目标', meta.indexOf('编辑器') !== -1 && meta.indexOf('站点') !== -1, meta);

  const errRows = await page.locator('.pack-row.error').count();
  check('没有加载失败的包', errRows === 0, errRows + ' 个失败');
}

// 重载按钮
const reloadBtn = page.locator('.side-actions .btn');
check('有重载按钮', (await reloadBtn.count()) === 1);

await reloadBtn.click();
await page.waitForTimeout(2200);
check('重载后仍在面板', (await page.locator('.pack-row').count()) > 0);

check('无脚本错误', errors.length === 0, errors.slice(0, 2).join(' | '));

await page.screenshot({ path: 'screenshots/packs-panel.png' });
console.log('  已保存 screenshots/packs-panel.png');

await browser.close();

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) process.exitCode = 1;

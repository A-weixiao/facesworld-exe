// 自绘标题栏与网页版面适配的验证
//
// 覆盖四件容易回归的事：
//   1. 注入样式确实生效（账户区被隐藏）
//   2. 左侧栏不再压住正文（这是本轮最严重的 bug）
//   3. 侧栏顶部让出了标题栏高度
//   4. 标题栏配色跟随网页主题（深 → 浅 → 深）
//
// 用法：node check-titlebar.mjs <CDP 端口>
//
// 需要应用以 --remote-debugging-port 启动。

import { chromium } from 'playwright';

const cdp = process.argv[2];
if (!cdp) {
  console.error('用法：node check-titlebar.mjs <CDP 端口>');
  process.exit(1);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

const browser = await chromium.connectOverCDP('http://127.0.0.1:' + cdp);

// 轮询等维基页面就绪。
//
// 应用冷启动时先有一个 about:blank，WebView2 初始化完才开始加载站点，
// 线上站点本身也要几秒。固定 sleep 容易在慢机器上失败。
let page = null;
const deadline = Date.now() + 40000;
while (Date.now() < deadline) {
  page = null;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      const u = p.url();
      if (u.indexOf('facesworld') !== -1) page = p;
    }
  }
  if (page) break;
  await new Promise(function (r) {
    setTimeout(r, 800);
  });
}

if (!page) {
  console.log('  FAIL  找不到维基页面（等待 40s 超时）');
  await browser.close();
  process.exit(1);
}

// 再等注入样式与首次同步跑完
await page.waitForTimeout(3000);

const layout = await page.evaluate(function () {
  var sb = document.querySelector('.left-sidebar');
  var wrapper = document.querySelector('.wiki-wrapper');
  var acc = document.querySelector('.account-area');
  var style = document.getElementById('__fw_app_styles');

  return {
    styleInjected: !!style,
    accDisplay: acc ? getComputedStyle(acc).display : 'missing',
    sidebarRight: sb ? sb.getBoundingClientRect().right : null,
    sidebarPaddingTop: sb ? parseFloat(getComputedStyle(sb).paddingTop) : null,
    wrapperLeft: wrapper ? wrapper.getBoundingClientRect().left : null,
    // 侧栏右缘 - 正文左缘：正数表示重叠
    overlap: sb && wrapper ? sb.getBoundingClientRect().right - wrapper.getBoundingClientRect().left : null,
  };
});

console.log('  布局：' + JSON.stringify(layout));

check('应用内样式已注入', layout.styleInjected);
check(
  '网页账户区被隐藏',
  layout.accDisplay === 'none',
  layout.accDisplay,
);
check(
  '侧栏没有压住正文',
  layout.overlap !== null && layout.overlap <= 0,
  '重叠 ' + (layout.overlap === null ? 'N/A' : Math.round(layout.overlap) + 'px'),
);
check(
  '侧栏顶部让出了标题栏高度',
  layout.sidebarPaddingTop !== null && layout.sidebarPaddingTop >= 36,
  (layout.sidebarPaddingTop || 0) + 'px',
);

// ---- 主题跟随 ----
// 标题栏本身是 WinForms 控件，网页里看不到；这里验证的是
// "网页确实把新色值暴露出来了"，Rust 外壳读的就是这些变量。
async function readTheme() {
  return await page.evaluate(function () {
    var cs = getComputedStyle(document.documentElement);
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      nav: cs.getPropertyValue('--bg-nav').trim(),
      text: cs.getPropertyValue('--text-primary').trim(),
    };
  });
}

const darkA = await readTheme();
await page.evaluate(function () {
  document.documentElement.setAttribute('data-theme', 'light');
});
await page.waitForTimeout(1200);
const light = await readTheme();
await page.evaluate(function () {
  document.documentElement.setAttribute('data-theme', 'dark');
});
await page.waitForTimeout(1200);
const darkB = await readTheme();

console.log('  主题：dark=' + JSON.stringify(darkA) + ' light=' + JSON.stringify(light));

check(
  '浅色主题下 CSS 变量确实变化',
  light.nav !== darkA.nav && light.text !== darkA.text,
  darkA.nav + ' → ' + light.nav,
);
check(
  '切回深色后还原',
  darkB.nav === darkA.nav,
  darkB.nav,
);
check(
  '色值是十六进制格式（标题栏解析器必须认）',
  /^#[0-9a-f]{3,8}$/i.test(darkA.nav),
  darkA.nav,
);
check(
  '主题观察器已安装',
  await page.evaluate(function () {
    return !!window.__fwTitlebarWatcher;
  }),
);

await browser.close();

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) process.exitCode = 1;

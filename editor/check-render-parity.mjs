// 应用内渲染 == 浏览器渲染（一致性测试）
//
// 这一轮的核心教训：应用**不应该**用自己的 CSS 去"适配"站点布局。
//
// 站点已经把响应式做完了（侧栏折叠、窄屏收起、正文字号…），应用再叠
// 一层 margin/padding，等于两套布局规则打架：
//
//   · 侧栏展开 → 正文被额外压缩
//   · 侧栏折叠 → 左边空一条
//   · 窄屏/宽屏 → 又是另一套表现
//
// 正确做法是让 WebView 的视口从标题栏下沿开始（靠控件停靠顺序），
// 然后网页按原生方式渲染，应用不注入任何布局规则。
//
// 这个脚本断言：应用内的几何位置与浏览器一致。
//
// 用法：node check-render-parity.mjs <应用 CDP 端口>

import { chromium } from 'playwright';

const cdp = process.argv[2];
if (!cdp) {
  console.error('用法：node check-render-parity.mjs <CDP 端口>');
  process.exit(1);
}

const W = 1200;
const H = 820;
const TITLEBAR_H = 40;

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

const PROBE = function () {
  var sb = document.querySelector('.left-sidebar');
  var wrapper = document.querySelector('.wiki-wrapper');
  var toggle = document.querySelector('.sidebar-toggle');

  function box(el) {
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width) };
  }

  return {
    vh: window.innerHeight,
    sidebar: box(sb),
    wrapper: box(wrapper),
    toggle: box(toggle),
    collapsed: document.documentElement.classList.contains('sidebar-collapsed'),
  };
};

// ============================================================
// A. 浏览器原生
// ============================================================
const browser = await chromium.launch(
  process.platform === 'linux' ? { args: ['--no-sandbox'] } : { channel: 'msedge' },
);
const ref = await browser.newPage({ viewport: { width: W, height: H } });
await ref.goto('https://facesworld.gn0.cc/', { waitUntil: 'load', timeout: 45000 });
await ref.waitForTimeout(3500);
const native = await ref.evaluate(PROBE);
await browser.close();

console.log('  浏览器：' + JSON.stringify(native));

// ============================================================
// B. 应用内
// ============================================================
const app = await chromium.connectOverCDP('http://127.0.0.1:' + cdp);

let page = null;
const deadline = Date.now() + 40000;
while (Date.now() < deadline) {
  for (const ctx of app.contexts()) {
    for (const p of ctx.pages()) {
      if (p.url().indexOf('facesworld') !== -1) page = p;
    }
  }
  if (page) break;
  await new Promise(function (r) {
    setTimeout(r, 800);
  });
}

if (!page) {
  console.log('  FAIL  找不到维基页面');
  await app.close();
  process.exit(1);
}

await page.waitForTimeout(3500);
const inApp = await page.evaluate(PROBE);
console.log('  应用内：' + JSON.stringify(inApp));

// ============================================================
// 断言
// ============================================================

// 1. WebView 视口必须比窗口矮 —— 少掉的部分正是标题栏。
//    如果相等，说明 WebView 铺满了整个客户区、标题栏浮在上面，
//    网页顶部会被永久盖住（汉堡按钮只剩一条横线就是这个症状）。
check(
  'WebView 视口让出了标题栏高度',
  inApp.vh <= native.vh - TITLEBAR_H + 2,
  '浏览器 vh=' + native.vh + ' 应用 vh=' + inApp.vh + '（差 ' + (native.vh - inApp.vh) + 'px）',
);

// 2. 正文水平位置必须与浏览器一致 —— 应用没有注入额外边距
check(
  '正文左边距与浏览器一致',
  Math.abs(inApp.wrapper.l - native.wrapper.l) <= 2,
  '浏览器=' + native.wrapper.l + ' 应用=' + inApp.wrapper.l,
);

// 3. 正文宽度一致 —— 说明没有把主栏压窄
check(
  '正文宽度与浏览器一致',
  Math.abs(inApp.wrapper.w - native.wrapper.w) <= 4,
  '浏览器=' + native.wrapper.w + ' 应用=' + inApp.wrapper.w,
);

// 4. 正文顶部垂直位置一致（相对 WebView 视口，两边都应是 40 左右）
check(
  '正文顶部位置与浏览器一致',
  Math.abs(inApp.wrapper.t - native.wrapper.t) <= 2,
  '浏览器=' + native.wrapper.t + ' 应用=' + inApp.wrapper.t,
);

// 5. 侧栏折叠状态与浏览器一致（折叠状态存在 localStorage，两边可能不同，
//    所以只断言"应用里侧栏的位置与同状态下浏览器一致"，不比较状态本身）
const sameCollapsed = inApp.collapsed === native.collapsed;
if (sameCollapsed) {
  check(
    '侧栏位置与浏览器一致',
    Math.abs((inApp.sidebar ? inApp.sidebar.l : 0) - (native.sidebar ? native.sidebar.l : 0)) <= 2,
    '浏览器=' + (native.sidebar && native.sidebar.l) + ' 应用=' + (inApp.sidebar && inApp.sidebar.l),
  );
} else {
  console.log(
    '  INFO  折叠状态不同（浏览器=' + native.collapsed + ' 应用=' + inApp.collapsed + '），跳过侧栏位置比对',
  );
}

// 6. 汉堡按钮必须完整可见（顶部不被裁）
check(
  '汉堡按钮完整可见（顶部未被裁）',
  inApp.toggle !== null && inApp.toggle.t >= 8 && inApp.toggle.t + 40 <= inApp.vh,
  'toggle.t=' + (inApp.toggle && inApp.toggle.t) + ' vh=' + inApp.vh,
);

await app.close();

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

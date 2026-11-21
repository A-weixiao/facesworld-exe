// 应用内版面与账户区（用户实际反馈问题的回归测试）
//
// 这一轮修的四件事，每件都写死成断言，避免以后再犯：
//
//   1. 主栏左侧不该出现大片空白（侧栏折叠时 wrapper 要收回）
//   2. 网页顶部不该被标题栏裁掉
//   3. 标题栏要能拿到账户信息（网页登录了却显示"登录"是错的）
//   4. 头像要能取到真实像素，而不是隐藏元素的空白转绘
//
// 用法：node check-app-layout.mjs <CDP 端口>

import { chromium } from 'playwright';

const cdp = process.argv[2];
if (!cdp) {
  console.error('用法：node check-app-layout.mjs <CDP 端口>');
  process.exit(1);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

const browser = await chromium.connectOverCDP('http://127.0.0.1:' + cdp);

// 等维基页面就绪
let page = null;
const deadline = Date.now() + 40000;
while (Date.now() < deadline) {
  page = null;
  for (const ctx of browser.contexts()) {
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
  await browser.close();
  process.exit(1);
}

// 等注入样式 + 账户区渲染
await page.waitForTimeout(4000);

// ============================================================
// 1 & 2. 版面
// ============================================================
const layout = await page.evaluate(function () {
  var wrapper = document.querySelector('.wiki-wrapper');
  var sb = document.querySelector('.left-sidebar');
  var body = document.body;

  var collapsed = document.documentElement.classList.contains('sidebar-collapsed');
  var sbStyle = sb ? getComputedStyle(sb) : null;

  return {
    collapsed: collapsed,
    sidebarWidth: sb ? Math.round(sb.getBoundingClientRect().width) : 0,
    sidebarTransform: sbStyle ? sbStyle.transform : '',
    wrapperLeft: wrapper ? Math.round(wrapper.getBoundingClientRect().left) : null,
    wrapperTop: wrapper ? Math.round(wrapper.getBoundingClientRect().top) : null,
    bodyPadTop: parseFloat(getComputedStyle(body).paddingTop) || 0,
    viewportW: window.innerWidth,
  };
});

console.log('  版面：' + JSON.stringify(layout));

// 侧栏是否真的在屏幕外（transform 有负值，或宽度为 0）
const sidebarHidden =
  layout.sidebarWidth === 0 ||
  /matrix\([^)]*,\s*-\d+/.test(layout.sidebarTransform) ||
  layout.sidebarTransform.indexOf('-') !== -1;

if (layout.collapsed || sidebarHidden) {
  // 侧栏不可见时，wrapper 必须贴左边（"大片空白"就是这个回归）
  check(
    '侧栏折叠时正文不留大片空白',
    layout.wrapperLeft !== null && layout.wrapperLeft <= 60,
    'wrapperLeft=' + layout.wrapperLeft,
  );
} else {
  // 侧栏可见时，wrapper 必须让开它的宽度（"被压住"就是这个回归）
  check(
    '侧栏展开时正文不被压住',
    layout.wrapperLeft !== null && layout.wrapperLeft >= layout.sidebarWidth,
    'wrapperLeft=' + layout.wrapperLeft + ' sidebarWidth=' + layout.sidebarWidth,
  );
}

// 顶部：网页视口已从标题栏下沿开始（WebView 只占标题栏以下的区域），
// 所以 body 不该再有额外的 40px 内边距 —— 有了反而多一条空白。
//
// 这条断言的形式和之前相反：早先是"必须 >= 36"（因为 WebView 铺满全窗口，
// 网页被标题栏盖住，得靠 padding 让开）。现在停靠顺序修好了，正确的期望
// 是 body 保持站点自己的 20px。
check(
  '网页顶部没有被额外的标题栏占位',
  layout.bodyPadTop < 36,
  'bodyPaddingTop=' + layout.bodyPadTop,
);
check(
  '正文顶部可见（不被窗口边缘裁切）',
  layout.wrapperTop !== null && layout.wrapperTop >= 10,
  'wrapperTop=' + layout.wrapperTop,
);

// ============================================================
// 3. 账户区
// ============================================================
const account = await page.evaluate(function () {
  var user = document.querySelector('.account-area .acc-user');
  var name = document.querySelector('.account-area .acc-name');
  var av = document.querySelector('.account-area .acc-avatar');
  var area = document.querySelector('.account-area');

  return {
    hasUser: !!user,
    name: name ? name.textContent.trim() : '',
    avatarSrc: av ? av.getAttribute('src') : '',
    avatarNatural: av ? av.naturalWidth : 0,
    areaDisplay: area ? getComputedStyle(area).display : 'missing',
    // 关键：元素被我们隐藏了，所以布局尺寸是 0 —— 这正是
    // 用 canvas 转绘会得到空白的原因
    avatarRectW: av ? Math.round(av.getBoundingClientRect().width) : 0,
  };
});

console.log('  账户：' + JSON.stringify(account));

check('网页账户区被隐藏', account.areaDisplay === 'none', account.areaDisplay);
check(
  '网页仍持有登录用户（标题栏据此渲染）',
  account.hasUser,
  account.name || '(未登录)',
);

if (account.hasUser) {
  check('能读到用户名', account.name.length > 0, account.name);
  check('头像图片本身已加载', account.avatarNatural > 0, account.avatarNatural + 'px');
  check(
    '头像元素确实被隐藏（记录这个特性，防止误用 canvas）',
    account.avatarRectW === 0,
    'rectWidth=' + account.avatarRectW,
  );

  // 验证"用 fetch 取字节"这条路能拿到真实图片数据
  const fetched = await page.evaluate(async function () {
    try {
      var av = document.querySelector('.account-area .acc-avatar');
      if (!av) return { ok: false };
      var src = av.currentSrc || av.src;
      var r = await fetch(src, { credentials: 'same-origin' });
      if (!r.ok) return { ok: false, reason: 'http-' + r.status };
      var buf = await r.arrayBuffer();
      return { ok: true, bytes: buf.byteLength };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });

  check(
    '能通过 fetch 取到头像字节（不走 canvas）',
    fetched.ok && fetched.bytes > 500,
    JSON.stringify(fetched),
  );
}

await browser.close();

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

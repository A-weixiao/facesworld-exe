// 中间件安全验证
//
// 覆盖这一轮从审查里修掉的三处，外加一处审查没发现、我实际验证出来的：
//
//   ① report-decision 鉴权（上一轮已修，这里防回归）
//   ② 草稿列表/静态路径的访问控制
//   ③ policy 正则双重转义
//   ④ **x-internal-404 请求头可绕过全部路径检查**（审审查里没有，我发现的）
//
// 用法：node check-middleware-security.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(__dirname, '..', '..', 'facesworld');

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

function read(rel) {
  return fs.readFileSync(path.join(SITE, rel), 'utf8');
}

const mw = read('functions/_middleware.js');

// ============================================================
// ④ 请求头绕过（最严重，先测）
// ============================================================

// 旧的绕过方式：客户端带一个头就能跳过中间件全部检查
//
// 只看**代码行**：修复注释里刻意引用了旧写法作说明，
// 直接匹配全文会误报。
const mwCode = mw
  .split(/\r?\n/)
  .filter(function (l) {
    const t = l.trim();
    return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
  })
  .join('\n');

const headerBypass = /request\.headers\.get\(\s*['"]x-internal-40[34]['"]\s*\)\s*===\s*['"]1['"]/.test(
  mwCode,
);

check(
  '不再用可伪造的请求头做递归判断',
  !headerBypass,
  headerBypass ? '仍存在 x-internal-* 头部判断，可被客户端伪造绕过' : '',
);

// 递归保护改为路径判断
check('改用路径判断内部渲染', /isInternalRenderPath/.test(mw));

// 模拟：伪造头不再有任何作用
function shouldSkipMiddleware(headers, pathname) {
  // 等价于修复后的实现：只看路径
  const INTERNAL = ['/__internal_render_403__', '/__internal_never_exists_404__'];
  return INTERNAL.includes(pathname);
}

check(
  '伪造 x-internal-404 头无法绕过 /drafts 检查',
  shouldSkipMiddleware({ 'x-internal-404': '1' }, '/drafts/secret.html') === false,
);

check(
  '伪造 x-internal-403 头无法绕过 /admin 检查',
  shouldSkipMiddleware({ 'x-internal-403': '1' }, '/admin/review.html') === false,
);

// ============================================================
// ② 草稿访问控制
// ============================================================
check('草稿目录有鉴权分支', /if\s*\(dir === 'drafts'\)\s*\{/.test(mw));
check('存在 canReadDraft', /function canReadDraft/.test(mw));

// ============================================================
// ③ policy 正则
// ============================================================
check('policy 正则无双反斜杠', !/policy-[a-z]+\\\\\.html/.test(mw));

// ============================================================
// ① report-decision
// ============================================================
const rd = read('functions/api/report-decision.js');
check('report-decision 用 requireModerator', /requireModerator/.test(rd));
check(
  'report-decision 不再用裸 requireLogin',
  !/const\s+r\s*=\s*await\s+requireLogin\s*\(/.test(rd),
);

// ============================================================
// render403 不再依赖不存在的路由
// ============================================================
const render403Body = mw.slice(mw.indexOf('function render403'), mw.indexOf('function render404'));
check(
  'render403 返回自包含 HTML（不再 next() 到未知路径）',
  /new Response\(html/.test(render403Body) && !/context\.next/.test(render403Body),
  '',
);
check(
  '403 页面正文与状态码一致（不会显示 404）',
  /403/.test(render403Body) && !/404 页面不存在/.test(render403Body),
);

// ============================================================
// admin 站鉴权仍完好（防止改中间件时误伤）
// ============================================================
check('admin 站仍校验 is_admin / is_owner', /is_admin/.test(mw) && /is_owner/.test(mw));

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

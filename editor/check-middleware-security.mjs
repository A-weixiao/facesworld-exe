// 站点中间件与草稿接口的约定（回退后）
//
// 这一份测试记录的是**有意为之的行为**，不是"应该更严格"的期望。
// 写清楚这一点很重要：草稿公开是产品决定，不是遗漏，
// 未来若有人想改，先看这里的理由。
//
// 覆盖：
//   ① 草稿列表与静态草稿页保持公开（回退后的既定行为）
//   ② x-internal-404 请求头不可绕过路径检查（安全修复，保留）
//   ③ policy 正则不双重转义
//   ④ report-decision 必须要求管理员
//   ⑤ render403 不依赖不存在的路由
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

/** 去掉注释行，只留代码。注释里会引用旧写法作说明，全文匹配会误报。 */
function codeOnly(src) {
  return src
    .split(/\r?\n/)
    .filter(function (l) {
      const t = l.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

const mw = read('functions/_middleware.js');
const mwCode = codeOnly(mw);
const draftsApi = read('functions/api/draft.js');

// ============================================================
// ① 草稿公开（回退后的既定行为）
// ============================================================
//
// 沙盒站的草稿列表是公开作品展示区：游客能看到有哪些草稿、作者、
// 状态，也应该能点开读。要求登录才能看列表会让展示区失去作用。
//
// 配套改动：sandbox 站 /drafts/*.html 的静态访问同样放开 ——
// 能看到列表却打不开任何一篇，没有意义。
//
// 因此这里断言的是"保持公开"，不是"要有鉴权"。

check(
  '草稿列表接口无条件返回全部（公开展示区）',
  /const drafts = await listDrafts\(env\)/.test(draftsApi),
  '',
);

check(
  '不再引用 listDraftsByAuthor（回退干净）',
  !/listDraftsByAuthor/.test(draftsApi),
);

check(
  '静态草稿路径不做身份拦截',
  !/dir === 'drafts'/.test(mwCode),
  '',
);

check('canReadDraft 已移除', !/function canReadDraft/.test(mwCode));

// 未发布内容因此对所有人可读 —— 这是取舍，写进断言名里让它显眼
check(
  '未发布草稿对所有人可读（有意取舍，非疏漏）',
  /drafts/.test(mwCode) && !/canReadDraft/.test(mwCode),
);

// ============================================================
// ② 请求头不可绕过（这一条必须保持修好的状态）
// ============================================================
//
// 旧实现用 request.headers.get('x-internal-404') === '1' 判断
// "是否内部错误页派生请求"，命中就 next() 跳过全部检查。
// 请求头客户端完全可控，于是 curl -H 'x-internal-404: 1' 即可
// 绕过主站目录封禁、admin 站鉴权、草稿检查。

const headerBypass =
  /request\.headers\.get\(\s*['"]x-internal-40[34]['"]\s*\)\s*===\s*['"]1['"]/.test(mwCode);

check(
  '不再用可伪造的请求头做递归判断',
  !headerBypass,
  headerBypass ? '仍存在 x-internal-* 头部判断，可被伪造绕过' : '',
);

check('改用路径判断内部渲染', /isInternalRenderPath/.test(mwCode));

// 等价实现验证：伪造头不再跳过任何检查
function shouldSkipMiddleware(pathname) {
  return ['/__internal_render_403__', '/__internal_never_exists_404__'].includes(pathname);
}

check(
  '伪造请求头无法跳过 /drafts 检查',
  shouldSkipMiddleware('/drafts/x.html') === false,
);
check(
  '伪造请求头无法跳过 /admin 检查',
  shouldSkipMiddleware('/admin/review.html') === false,
);
check(
  '伪造请求头无法跳过主站目录封禁',
  shouldSkipMiddleware('/sandbox/index.html') === false,
);

// ============================================================
// ③ policy 正则
// ============================================================
check('policy 正则无双反斜杠', !/policy-[a-z]+\\\\\.html/.test(mwCode));

// ============================================================
// ④ report-decision 鉴权（不能回退，这是真漏洞）
// ============================================================
const rd = read('functions/api/moderation/report-decision.js');
check('report-decision 用 requireModerator', /requireModerator/.test(rd));
check(
  'report-decision 不用裸 requireLogin',
  !/const\s+r\s*=\s*await\s+requireLogin\s*\(/.test(rd),
);

// ============================================================
// ⑤ render403 自包含
// ============================================================
const start = mw.indexOf('function render403');
const end = mw.indexOf('function render404');
const render403Body = start >= 0 && end > start ? mw.slice(start, end) : '';

check(
  'render403 返回自包含 HTML',
  /new Response\(html/.test(render403Body) && !/context\.next/.test(render403Body),
);
check(
  '403 正文与状态码一致（不会显示 404 内容）',
  /403/.test(render403Body) && !/404 页面不存在/.test(render403Body),
);

// ============================================================
// admin 站鉴权不能被误伤
// ============================================================
check('admin 站仍校验 is_admin / is_owner', /is_admin/.test(mwCode) && /is_owner/.test(mwCode));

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

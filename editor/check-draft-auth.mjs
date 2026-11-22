// 草稿鉴权验证（离线）
//
// 覆盖这一轮修的两处"未发布内容泄露"：
//
//   ① /api/drafts GET 未登录时返回全部草稿
//      → 现在未登录返回空列表，普通用户只看自己的，站长看全部
//
//   ② sandbox 站的 /drafts/xxx.html 直接静态返回全文
//      → 现在要过 canReadDraft（作者/管理员/站长）
//
// 用法：node check-draft-auth.mjs
//
// 不连真实 D1：用源码断言 + 逻辑等价实现验证规则。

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

// ============================================================
// ① /api/drafts GET 按身份分流
// ============================================================
{
  const src = read('functions/api/drafts.js');

  check(
    'drafts GET 按作者过滤（引入了 listDraftsByAuthor）',
    /listDraftsByAuthor/.test(src),
  );

  check(
    '未登录分支返回空列表',
    /if\s*\(\s*!user\s*\)\s*\{\s*drafts\s*=\s*\[\]/.test(src.replace(/\r\n/g, '\n')),
    '',
  );

  check(
    '站长分支仍能看全部',
    /user\.is_owner/.test(src) && /listDrafts\(env\)/.test(src),
  );

  // 关键：不能存在"无条件 listDrafts"的残留
  const hasUnconditional = /if\s*\(request\.method === 'GET'\)\s*\{\s*const drafts = await listDrafts\(env\)/.test(
    src.replace(/\r\n/g, '\n'),
  );
  check('已移除无条件的全量 listDrafts', !hasUnconditional);
}

// ============================================================
// ② sandbox 静态草稿路径鉴权
// ============================================================
{
  const src = read('functions/_middleware.js');

  check('middleware 引入了 getDraft', /import\s*\{\s*getDraft\s*\}/.test(src));
  check('存在 canReadDraft 判断函数', /function canReadDraft/.test(src));

  check(
    'drafts 目录走了鉴权分支',
    /if\s*\(dir === 'drafts'\)\s*\{/.test(src),
  );

  // ---- 逻辑等价实现，验证规则本身 ----
  function canReadDraft(pathname, user, draftRecord) {
    if (!/\.html?$/i.test(pathname)) return true;
    if (!user) return false;
    if (user.is_owner || user.is_admin) return true;
    if (!draftRecord) return false;
    return draftRecord.authorId != null && draftRecord.authorId === user.id;
  }

  const AUTHOR = { id: 7, is_owner: false, is_admin: false };
  const OTHER = { id: 8, is_owner: false, is_admin: false };
  const ADMIN = { id: 9, is_owner: false, is_admin: true };
  const OWNER = { id: 1, is_owner: true, is_admin: false };
  const REC = { path: 'drafts/x.html', authorId: 7 };

  check(
    '作者本人可读自己的草稿',
    canReadDraft('/drafts/x.html', AUTHOR, REC) === true,
  );
  check(
    '陌生人被拒绝',
    canReadDraft('/drafts/x.html', OTHER, REC) === false,
  );
  check(
    '未登录被拒绝',
    canReadDraft('/drafts/x.html', null, REC) === false,
  );
  check(
    '管理员可读',
    canReadDraft('/drafts/x.html', ADMIN, REC) === true,
  );
  check(
    '站长可读',
    canReadDraft('/drafts/x.html', OWNER, REC) === true,
  );
  check(
    '草稿内图片放行（不是 html）',
    canReadDraft('/drafts/pic.png', null, null) === true,
  );
  check(
    'D1 无记录时拒绝（不误放）',
    canReadDraft('/drafts/x.html', OTHER, null) === false,
  );
}

// ============================================================
// ③ 其他修复的回归点
// ============================================================
{
  const src = read('functions/_middleware.js');
  check(
    'policy 正则不再双重转义',
    !/policy-[a-z]+\\\\\.html/.test(src),
    /policy-harassment\\\.html\$/.test(src) ? '已修正' : '',
  );

  const licensePath = path.join(SITE, 'tests', 'e2e-license.cjs');
  const license = fs.readFileSync(licensePath, 'utf8');
  // 出现连续两个 "} else {" 就是那个语法错误
  const elseCount = (license.match(/\}\s*else\s*\{/g) || []).length;
  const dupElse = /\}\s*else\s*\{[^}]*\}\s*else\s*\{/.test(license);
  check('e2e-license.cjs 无重复 else', !dupElse, 'else 块 ' + elseCount + ' 个');
}

// ============================================================
// ④ 死代码已清理
// ============================================================
{
  for (const f of [
    'js/vendor/codemirror-all.min.js',
    'js/vendor/beautify-html.min.js',
    'replace-main.mjs',
    'bundle-codemirror.js',
  ]) {
    check('已删除 ' + f, !fs.existsSync(path.join(SITE, f)));
  }

  const pkg = JSON.parse(read('package.json'));
  check('package.json 不再有 bundle 脚本', !pkg.scripts.bundle);
}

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

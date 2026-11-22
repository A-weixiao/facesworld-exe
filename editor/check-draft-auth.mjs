// 草稿接口的契约（回退后）
//
// 这一份记录**当前生效的约定**：草稿列表与静态草稿页都是公开的。
//
// 为什么单独写一份：上一版这里断言的是"未登录返回空列表、陌生人 403"，
// 那套鉴权已经按产品决定回退了。测试如果继续断言旧行为，会一直红；
// 如果直接删掉，将来有人改回去就没有任何提示。
//
// 所以改成断言"回退后的既定行为"，并在名称里写明这是取舍。
//
// 用法：node check-draft-auth.mjs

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

const draftsApi = read('functions/api/drafts.js');
const mw = read('functions/_middleware.js');

// ============================================================
// 1. 列表接口：公开
// ============================================================
check(
  'GET /api/drafts 返回全部草稿（公开）',
  /const drafts = await listDrafts\(env\)/.test(draftsApi),
  '',
);

check(
  '未引入按作者过滤（回退干净）',
  !/listDraftsByAuthor/.test(draftsApi),
);

check(
  '未引入"未登录返回空列表"的分支',
  !/if\s*\(\s*!user\s*\)\s*\{\s*drafts\s*=\s*\[\]/.test(draftsApi.replace(/\r\n/g, '\n')),
);

// ============================================================
// 2. 静态路径：公开
// ============================================================
check('中间件未对 drafts 目录做身份拦截', !/dir === 'drafts'/.test(mw));
check('canReadDraft 已移除', !/function canReadDraft/.test(mw));
check('getDraft 导入已移除（不留死引用）', !/import \{ getDraft \}/.test(mw));

// ============================================================
// 3. 写操作仍然受保护（这部分从未回退，且必须保持）
// ============================================================
//
// 公开的是"读"，不是"写"。POST /api/drafts 创建草稿仍需登录，
// 修改/删除走各自的鉴权。这一条不能因为读的放开而被误删。

check(
  'POST /api/drafts 仍需登录',
  /request\.method\s*!==\s*'GET'\s*&&\s*!user/.test(draftsApi),
  '',
);

// ============================================================
// 4. 死代码已清理（与草稿无关，一并防回归）
// ============================================================
for (const f of [
  'js/vendor/codemirror-all.min.js',
  'js/vendor/beautify-html.min.js',
  'replace-main.mjs',
  'bundle-codemirror.js',
]) {
  check('已删除 ' + f, !fs.existsSync(path.join(SITE, f)));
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

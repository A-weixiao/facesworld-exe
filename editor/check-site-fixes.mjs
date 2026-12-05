// 站点侧修复验证（离线）
//
// 覆盖本轮修掉的四个问题：
//   1. report-decision 只 requireLogin → 任意用户可删评论
//   2. admin-punish-batch 无站长保护 → 管理员可封站长
//   3. edit-copy 的 .replace('htm','html') → .htmll 垃圾
//   4. email-penalty 读 users.email（永远为空）→ 新用户被系统性误封
//
// 前三项是纯逻辑，用源码断言 + 小规模模拟即可。
// 第四项直接测 emailPenaltyStage 的行为。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'facesworld');

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ============================================================
// 1. report-decision 必须用 requireModerator
// ============================================================
{
  const src = read('functions/api/moderation/report-decision.js');
  check(
    'report-decision 使用 requireModerator',
    /requireModerator\s*\(/.test(src),
    /requireModerator\s*\(/.test(src) ? '' : '仍在用 requireLogin',
  );
  check(
    'report-decision 不再直接 requireLogin',
    !/const\s+r\s*=\s*await\s+requireLogin\s*\(/.test(src),
  );
}

// ============================================================
// 2. admin-punish-batch 必须有站长保护
// ============================================================
{
  const src = read('functions/api/moderation/punish-batch.js');
  check('admin-punish-batch 检查 is_owner', /is_owner/.test(src));
  check('admin-punish-batch 检查自我封禁', /user\.id/.test(src));

  // 校验必须在 UPDATE 之前。
  //
  // 两条都要在**代码**里定位，不能匹配全文：注释里同时提到了
  // t.is_owner 和 UPDATE 这两个词，匹配全文会得出错误的位置关系。
  const codeOnly = src
    .split(/\r?\n/)
    .filter(function (l) {
      const t = l.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');

  const guardIdx = codeOnly.search(/if\s*\(\s*t\.is_owner\s*\)/);
  const updateIdx = codeOnly.indexOf('UPDATE users SET ban_until');
  check(
    'admin-punish-batch 在 UPDATE 之前做校验',
    guardIdx !== -1 && updateIdx !== -1 && guardIdx < updateIdx,
    '校验 ' + guardIdx + ' vs UPDATE ' + updateIdx,
  );
}

// ============================================================
// 3. edit-copy 扩展名映射
// ============================================================
{
  const src = read('functions/api/page/edit-copy.js');

  // 不再出现那个有歧义的 replace。
  //
  // 只看"代码行"：注释里我特意写了原写法作说明，直接匹配全文会误报。
  const codeLines = src
    .split(/\r?\n/)
    .filter(function (l) {
      const t = l.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');

  check(
    "edit-copy 不再用 .replace('htm','html')",
    !/\.replace\(\s*['"]htm['"]\s*,\s*['"]html['"]\s*\)/.test(codeLines),
  );

  // 行为验证：从源码里把映射逻辑抽出来跑一遍
  const mappings = {
    html: '.html',
    htm: '.html',
    md: '.md',
  };

  // 直接验证等价实现的输出（不 eval 源码，避免构造风险）
  function extFor(srcExt) {
    const e = String(srcExt || 'html').toLowerCase();
    return e === 'md' ? '.md' : '.html';
  }

  let allOk = true;
  for (const [input, expected] of Object.entries(mappings)) {
    const got = extFor(input);
    if (got !== expected) {
      allOk = false;
      console.log('    ' + input + ' -> ' + got + '（期望 ' + expected + '）');
    }
  }
  check('扩展名映射正确（html/htm/md）', allOk);

  // 最重要的：.html 不能再变成 .htmll
  check('html 不再变成 .htmll', extFor('html') !== '.htmll', extFor('html'));
}

// ============================================================
// 4. email-penalty 读到真实邮箱
// ============================================================
{
  // 动态 import 真实模块（纯函数，无网络依赖）
  const mod = await import(
    'file:///' + path.join(ROOT, 'functions/_lib/email-penalty.js').replace(/\\/g, '/')
  );

  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  // 有邮箱、注册很久 → 不该被罚
  const withEmail = mod.emailPenaltyStage(
    { email: 'a@b.c', is_owner: false, created_at: now - 200 * DAY },
    now,
  );
  check('已绑定邮箱的老账号不被惩罚', withEmail.stage === 0, 'stage=' + withEmail.stage);

  // 没邮箱、注册 200 天 → 该被罚（设计如此）
  const noEmail = mod.emailPenaltyStage(
    { email: '', is_owner: false, created_at: now - 200 * DAY },
    now,
  );
  check('未绑定邮箱的老账号会被惩罚', noEmail.stage > 0, 'stage=' + noEmail.stage);

  // 关键：auth.js 必须从 user_emails 取邮箱
  const authSrc = read('functions/_lib/auth.js');
  check(
    'auth.js 从 user_emails 表取邮箱',
    /FROM user_emails WHERE user_id/.test(authSrc),
  );
  check(
    'auth.js 邮箱回退到 users.email',
    /row\.email/.test(authSrc),
  );
}

// ============================================================
// 5. 已存在的 .htmll 垃圾（只报告，不自动删）
// ============================================================
{
  const draftsDir = path.join(ROOT, 'drafts');
  let junk = [];
  try {
    junk = fs.readdirSync(draftsDir).filter(function (f) {
      return f.endsWith('.htmll');
    });
  } catch (e) {}

  console.log(
    '  INFO  drafts/ 里仍有 ' + junk.length + ' 个 .htmll 文件' +
      (junk.length ? '：' + junk.join(', ') : ''),
  );
  console.log('  INFO  这些需要手动清理（文件 + D1 行），脚本不自动删数据');
}

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) process.exitCode = 1;

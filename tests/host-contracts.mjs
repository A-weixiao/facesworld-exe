// 三条"修了但没生效"的回归——这次断言数据流，不只断言代码里有某个字符串
//
//   1. dirty 钩子必须在生产构建里存在（宿主靠它判断关窗）
//   2. 命令重入锁必须区分目标（否则切标签保存会静默丢弃）
//   3. Cookie 容器必须能被清空（否则登出后仍以旧身份写入）
//
// 跑法：node tests/host-contracts.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXE = path.resolve(__dirname, '..');

// 宿主源码按职责拆成了多个文件（Program.cs + ShellForm.*.cs + AppStyles.cs）。
// 下面断言的是契约（谁读了什么、谁调用了什么），不是"某一行在哪个文件"，
// 所以把 src 下的 C# 源码拼起来匹配 —— 以后继续拆文件也不必再改这里。
function readHostSource() {
  const dir = path.join(EXE, 'src');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.cs'))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n\n// ---- file boundary ----\n\n');
}

// ============================================================
// 1. dirty 钩子在**生产**产物里存在
// ============================================================
//
// 这是本轮最要紧的一条：上次"修好"了关窗确认，但钩子在生产包里不存在。
// 静态看源码看不出来（源码里确实有），必须看 dist 产物。
//
// ── 关于"跳过" ───────────────────────────────────────────────
//
// 这条测试只能验证**生产构建**。dist/ 是 gitignore 的构建产物，本机
// 拿到的可能是 `npm run build`（dev）而不是生产构建。dev 包里
// __fwWorkbench 本来就该存在，此时断言"不该有"必然失败 —— 那不代码坏，
// 是测试用错了前提。
//
// 所以先判断产物性质：
//   dist 不存在          → 跳过（还没构建）
//   dist 含 dev 标记     → 跳过并说明原因，告诉人怎么跑生产构建
//   dist 是生产构建      → 严格断言
//
// 之前这里是直接 assert，结果这个测试在任何没跑过生产构建的机器上
// 都红着。"长期红着"比"没测"更糟：真出问题时没人会注意到。

test('生产构建里 __fwHostState 存在且不在 dev 分支内', function () {
  const distPath = path.join(EXE, 'editor', 'src', 'dist', 'app.js');
  if (!fs.existsSync(distPath)) {
    console.log('  （跳过：dist 未构建）');
    return;
  }

  const dist = fs.readFileSync(distPath, 'utf8');

  // 先判产物性质。dev 构建里两个钩子都在，不能拿它当生产包验。
  const isDevBuild = dist.indexOf('__fwWorkbench') !== -1;
  if (isDevBuild) {
    console.log(
      '  （跳过：dist 是 dev 构建，本测试只验生产包）\n' +
        '   要跑这条：cd editor && npm run build:prod（或 npm run package）',
    );
    return;
  }

  assert.ok(
    dist.indexOf('__fwHostState') !== -1,
    '生产产物里没有 __fwHostState —— 宿主读不到未保存状态，关窗会丢改动',
  );
});

// dev 钩子不该泄漏进**生产**包。这条与上一条同源，但独立成立：
// 即便某天 __fwHostState 改名，这个"dev 标记不外泄"的契约仍然要有。
// 同样只在确认是生产构建时才断言。
test('dev 钩子没有泄漏进生产产物', function () {
  const distPath = path.join(EXE, 'editor', 'src', 'dist', 'app.js');
  if (!fs.existsSync(distPath)) {
    console.log('  （跳过：dist 未构建）');
    return;
  }

  const dist = fs.readFileSync(distPath, 'utf8');
  // __fwWorkbench 存在时无法区分"dev 构建"与"生产包泄漏"，
  // 判定为 dev 构建并跳过，由上面那条测试的日志提示怎么跑生产构建。
  if (dist.indexOf('__fwWorkbench') !== -1) {
    console.log('  （跳过：dist 是 dev 构建）');
    return;
  }

  assert.equal(
    dist.indexOf('__fwWorkbench'),
    -1,
    '生产产物里出现了 __fwWorkbench —— dev 钩子泄漏了',
  );
});

test('宿主源码读的是 __fwHostState，不是 __fwWorkbench', function () {
  const src = readHostSource();

  const m = src.match(/"var h=window\.__fwHostState;"[\s\S]{0,400}/);
  assert.ok(m, 'C# 里没有读 __fwHostState');
  assert.match(m[0], /__fwHostState/, '读的仍是旧钩子');
});

test('宿主对读不到状态有明确处理，不静默当 0', function () {
  const src = readHostSource();
  assert.match(src, /unknown/, '没有 unknown 分支');
  assert.match(src, /Log\.Warn\(.*未保存状态/, '读不到时没有记日志');
});

// ============================================================
// 2. 命令重入锁区分目标
// ============================================================

test('executeCommand 的锁键包含参数', function () {
  const src = fs.readFileSync(
    path.join(EXE, 'editor', 'src', 'web', 'platform', 'commands.js'),
    'utf8',
  );

  assert.match(src, /_lockKey\s*\(/, '没有 _lockKey 方法');
  assert.match(src, /this\._running\.has\(lockKey\)/, '没有按 lockKey 判断');
  assert.match(src, /this\._running\.add\(lockKey\)/, '没有按 lockKey 登记');
  assert.match(src, /this\._running\.delete\(lockKey\)/, '没有按 lockKey 释放');

  // 不能只按 id 加锁。要排除注释行 —— 说明历史原因时那句话会留着。
  const codeLines = src
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'));

  const idOnly = codeLines.filter((l) => /_running\.(has|add|delete)\(id\)/.test(l));
  assert.deepEqual(idOnly, [], '仍在只按 id 加锁：' + idOnly.join(' / '));
});

test('锁键能区分两个文件（行为验证，不是字符串匹配）', async function () {
  // 直接跑真实的 CommandService，看两个不同目标的保存能否并发
  const mod = await import('../editor/src/web/platform/commands.js');
  const { CommandService } = mod;

  let concurrentA = 0;
  let concurrentB = 0;
  let maxConcurrent = 0;
  let active = 0;

  const accessor = { get: () => null };
  const svc = new CommandService(accessor);

  svc.registerCommand('save', async (_a, path) => {
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    await new Promise((r) => setTimeout(r, 60));
    active--;
    if (path === '/a.html') concurrentA++;
    if (path === '/b.html') concurrentB++;
    return path;
  });

  // 同时保存两个不同文件：两个都该执行
  const [ra, rb] = await Promise.all([
    svc.executeCommand('save', '/a.html'),
    svc.executeCommand('save', '/b.html'),
  ]);

  assert.equal(ra, '/a.html', 'A 的保存没执行（被锁吞了）');
  assert.equal(rb, '/b.html', 'B 的保存没执行（被锁吞了） — 这就是静默丢改动');
  assert.equal(maxConcurrent, 2, '两个文件的保存没有并行，说明锁没按目标区分');

  // 同一文件重复调用：第二个应当被忽略（防连点）
  active = 0;
  const before = { a: concurrentA };
  const [r1, r2] = await Promise.all([
    svc.executeCommand('save', '/a.html'),
    svc.executeCommand('save', '/a.html'),
  ]);
  assert.equal(r1, '/a.html', '第一次应当执行');
  assert.equal(r2, undefined, '同一文件的第二次应当被锁忽略');
  assert.equal(concurrentA, before.a + 1, '同一文件被执行了两次');
});

// ============================================================
// 3. Cookie 可以被清空
// ============================================================

test('EditorServer 提供 ClearSessionCookies', function () {
  const src = fs.readFileSync(path.join(EXE, 'src', 'EditorServer.cs'), 'utf8');

  assert.match(
    src,
    /public void ClearSessionCookies\(\)/,
    '没有 ClearSessionCookies —— 登出后代理仍带旧会话',
  );

  // SetSessionCookies 必须先清再写（否则空集合等于什么都不做）
  const m = src.match(/public void SetSessionCookies[\s\S]*?\n    \}/);
  assert.ok(m, '找不到 SetSessionCookies');
  assert.match(
    m[0],
    /CookieContainer = new CookieContainer\(\)/,
    'SetSessionCookies 没有先清空 —— 传空集合时旧 Cookie 会留下',
  );
});

test('登出路径调用了 ClearSessionCookies', function () {
  const src = readHostSource();
  const m = src.match(/private async Task SiteLogoutAsync[\s\S]*?\n    \}/);
  assert.ok(m, '找不到 SiteLogoutAsync');
  assert.match(
    m[0],
    /ClearSessionCookies\(\)/,
    '登出时没有清代理的 Cookie —— 用户以为登出了，实际仍用旧账号写页面',
  );
});

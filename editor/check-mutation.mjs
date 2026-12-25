// 变异测试：把安全问题一个个改回去，确认 check-security.mjs 都能拦住（Rust 外壳版）
//
// 为什么需要它：静态断言很容易写成"关键字出现了就算过"。把代码真改坏
// 一次，才能确认断言守的是行为而不是字样 —— 本脚本写成的过程中就靠它
// 揪出过两条弱断言（用 || 拼的、被 && false 短路的）。
//
// 本脚本会临时改动 Rust 源码、跑 check-security.mjs、再在 finally 里恢复。
// 原来针对 C# 外壳，C# 移除后改为对 Rust 外壳的同样四个变异。
//
// 跑法：node check-mutation.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST = path.resolve(__dirname, '..', 'src');
const ED = __dirname;

function locate(needle, prefer) {
  const files = fs
    .readdirSync(RUST)
    .filter((f) => f.endsWith('.rs'))
    .sort();
  // 同一条安全逻辑在多个平台宿主里都有实现：优先挑包含 prefer 文件名的那个，
  // 否则按排序命中第一个（Windows 之前就是 host.rs / mac.rs，Linux 引入后仍需优先原目标）。
  const preferred = files.find((f) => f === prefer && fs.readFileSync(path.join(RUST, f), 'utf8').includes(needle));
  if (preferred) return path.join(RUST, preferred);
  for (const f of files) {
    if (fs.readFileSync(path.join(RUST, f), 'utf8').includes(needle)) return path.join(RUST, f);
  }
  return path.join(RUST, prefer);
}

const MUTATIONS = [
  {
    name: '把令牌拼回 URL',
    file: locate('wiki_bootstrap_script', 'bridge.rs'),
    from: '"(function(){{try{{sessionStorage.setItem(\'fw:hostPort\',\'{port}\');sessionStorage.setItem(\'fw:hostToken\',\'{token}\');}}catch(e){{}}}})();"',
    to: '"(function(){{try{{sessionStorage.setItem(\'fw:hostPort\',\'{port}\');}}catch(e){{}}}})();" + "{token}";',
    expect: 'fw:hostToken',
  },
  {
    name: '去掉 X-FW-Token 的转发豁免',
    file: path.join(RUST, 'server.rs'),
    from: '"cookie", "x-fw-token", "origin",',
    to: '"cookie", "xv-fw-token", "origin",',
    expect: 'x-fw-token',
  },
  {
    name: '去掉 open_external 的 scheme 校验',
    file: locate('pub fn open_external', 'host.rs'),
    from: 'if !(lower.starts_with("http://") || lower.starts_with("https://")) {',
    to: 'if false && !(lower.starts_with("http://") || lower.starts_with("https://")) {',
    expect: 'open_external',
  },
  {
    name: '去掉资源包下载确认',
    file: locate('fn confirm_install_pack', 'mac.rs'),
    from: 'if !confirm_install_pack(&name) {',
    to: 'if false && !confirm_install_pack(&name) {',
    expect: 'confirm_install_pack',
  },
];

let failures = 0;
function log(name, ok, detail) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL').padEnd(5), name, detail || '');
}

for (const m of MUTATIONS) {
  const original = fs.readFileSync(m.file, 'utf8');
  if (!original.includes(m.from)) {
    log('注入 ' + m.name, false, '找不到替换目标');
    continue;
  }
  const mutated = original.replace(m.from, m.to);
  if (mutated === original) {
    log('注入 ' + m.name, false, '替换没有产生变化');
    continue;
  }
  fs.writeFileSync(m.file, mutated, 'utf8');
  let caught = false;
  let detail = '';
  try {
    execFileSync(process.execPath, ['check-security.mjs'], { cwd: ED, stdio: 'pipe' });
  } catch (e) {
    caught = true;
    const out = String(e.stdout || '');
    const failLine = out.split('\n').find((l) => l.startsWith('FAIL'));
    detail = failLine ? failLine.trim().slice(0, 80) : 'exit != 0';
  } finally {
    fs.writeFileSync(m.file, original, 'utf8');
  }
  log('自检能拦住：' + m.name, caught, detail);
}

try {
  execFileSync(process.execPath, ['check-security.mjs'], { cwd: ED, stdio: 'pipe' });
  log('恢复后自检全绿', true);
} catch (e) {
  log('恢复后自检全绿', false, '仍有失败项');
}

if (failures) process.exitCode = 1;
else console.log('\n全部通过');

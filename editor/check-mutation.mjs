// 变异测试：把安全问题一个个改回去，确认 check-security.mjs 都能拦住
//
// 为什么需要它：静态断言很容易写成"关键字出现了就算过"。把代码真改坏
// 一次，才能确认断言守的是行为而不是字样 —— 本脚本写成的过程中就靠它
// 揪出过两条弱断言（用 || 拼的、被 && false 短路的）。
//
// 本脚本会临时改动源码、跑 check-security.mjs、再在 finally 里恢复。
//
// 跑法：node check-mutation.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..', 'src');
const ED = __dirname;

/**
 * 找到某段源码实际所在的文件。
 *
 * 宿主按职责拆成了多个文件（Program.cs / ShellForm.*.cs / AppStyles.cs），
 * 这段代码以后可能再搬。变异测试要改的是"代码本身"，所以按内容定位文件，
 * 而不是写死文件名 —— 否则一次纯搬迁就会让变异注入静默失败。
 */
function locate(needle, prefer) {
  const files = fs
    .readdirSync(SRC)
    .filter((f) => f.endsWith('.cs'))
    .sort();
  for (const f of files) {
    if (fs.readFileSync(path.join(SRC, f), 'utf8').includes(needle)) return path.join(SRC, f);
  }
  return path.join(SRC, prefer || 'Program.cs');
}

const MUTATIONS = [
  {
    name: '把令牌拼回 URL',
    file: locate('return _homeUrl + separator + "__fw_host=" + server.Port;', 'Program.cs'),
    from: 'return _homeUrl + separator + "__fw_host=" + server.Port;',
    to: 'return _homeUrl + separator + "__fw_host=" + server.Port + "&__fw_token=" + server.Token;',
    expect: '__fw_token',
  },
  {
    name: '去掉 X-FW-Token 的转发豁免',
    file: `${SRC}/EditorServer.cs`,
    from: 'if (key.Equals("X-FW-Token", StringComparison.OrdinalIgnoreCase)) continue;',
    to: 'if (key.Equals("X-FW-Token-DISABLED", StringComparison.OrdinalIgnoreCase)) continue;',
    expect: 'X-FW-Token',
  },
  {
    name: '去掉 OpenExternal 的 scheme 校验',
    file: locate('private static void OpenExternal', 'Program.cs'),
    // 同一个条件串在 OpenExternal 与 IsSiteUrl 里都出现，必须锚定到
    // OpenExternal 那一处 —— 它后面紧跟着"拒绝打开非 http(s) 协议"这条日志，
    // 而 IsSiteUrl 那边没有。用 replace 的正则 + 只替换这一处。
    // 注意源文件是 CRLF，锚点里不能写死 \n。
    regex: /if \(uri\.Scheme != Uri\.UriSchemeHttp && uri\.Scheme != Uri\.UriSchemeHttps\)(?=[\s\S]{0,200}?拒绝打开非 http\(s\) 协议)/,
    to: 'if (false && uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)',
    expect: 'scheme',
  },
  {
    name: '去掉资源包下载确认',
    file: `${SRC}/PackDownloads.cs`,
    from: 'if (!confirm(name))',
    to: 'if (false && !confirm(name))',
    expect: 'confirm',
  },
];

let failures = 0;
function log(name, ok, detail) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL').padEnd(5), name, detail || '');
}

for (const m of MUTATIONS) {
  const original = fs.readFileSync(m.file, 'utf8');

  let mutated;
  if (m.regex) {
    mutated = original.replace(m.regex, m.to);
  } else {
    if (!original.includes(m.from)) {
      log('注入 ' + m.name, false, '找不到替换目标');
      continue;
    }
    mutated = original.replace(m.from, m.to);
  }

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

// 恢复后必须重新变绿
try {
  execFileSync(process.execPath, ['check-security.mjs'], { cwd: ED, stdio: 'pipe' });
  log('恢复后自检全绿', true);
} catch (e) {
  log('恢复后自检全绿', false, '仍有失败项');
}

console.log('\n' + (failures === 0 ? '变异测试全部通过' : '失败 ' + failures + ' 项'));
process.exitCode = failures === 0 ? 0 : 1;

// 资源包 zip 加载验证
//
// 覆盖从下载站拿到 zip 之后的完整链路：
//   1. zip 被解压到缓存目录
//   2. pack.json 被正确解析
//   3. 包内容能通过 /__packs/<id>/<文件> 取到
//   4. 坏 zip / 坏清单 / 缺文件 / 路径穿越 都不会让应用崩溃
//
// 用法：node check-pack-zip.mjs <应用端口> <resourcepacks 目录>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import JSZip from 'jszip';

// ESM 里没有 __dirname；顶层又用了 await，所以不能用 CommonJS 形态
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const port = process.argv[2];
const packsDir = process.argv[3];

if (!port || !packsDir) {
  console.error('用法：node check-pack-zip.mjs <应用端口> <resourcepacks 目录>');
  process.exit(1);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

async function fetchJson(p) {
  const res = await fetch('http://127.0.0.1:' + port + p);
  return { status: res.status, body: res.ok ? await res.json() : null };
}

async function fetchText(p) {
  const res = await fetch('http://127.0.0.1:' + port + p);
  return { status: res.status, text: res.ok ? await res.text() : '' };
}

const created = [];

// ============================================================
// 造三个 zip
// ============================================================

const zipDir = path.join(__dirname, '.tmp-packs');
fs.mkdirSync(zipDir, { recursive: true });

// 1. 正常包
const goodZip = new JSZip();
goodZip.file(
  'pack.json',
  JSON.stringify(
    {
      id: 'zip-test',
      name: 'ZIP 测试包',
      version: '2.3.4',
      author: '测试',
      description: '从 zip 安装的包',
      site: { css: ['s.css'], js: [] },
      app: { css: [], js: [] },
    },
    null,
    2,
  ),
);
goodZip.file('s.css', '.zip-test-flag { color: rgb(1, 2, 3); }');
const goodPath = path.join(zipDir, 'zip-test.zip');
await goodZip.generateAsync({ type: 'nodebuffer' }).then(function (b) {
  fs.writeFileSync(goodPath, b);
});
created.push(goodPath);

// 2. 坏包：pack.json 语法错
const badManifest = new JSZip();
badManifest.file('pack.json', '{ this is not json ');
const badPath = path.join(zipDir, 'bad-manifest.zip');
await badManifest.generateAsync({ type: 'nodebuffer' }).then(function (b) {
  fs.writeFileSync(badPath, b);
});
created.push(badPath);

// 3. 缺文件：声明了但不放
const missing = new JSZip();
missing.file(
  'pack.json',
  JSON.stringify({ id: 'missing-file', name: '缺文件', site: { css: ['nope.css'] } }),
);
const missingPath = path.join(zipDir, 'missing-file.zip');
await missing.generateAsync({ type: 'nodebuffer' }).then(function (b) {
  fs.writeFileSync(missingPath, b);
});
created.push(missingPath);

// 4. 路径穿越：包里带 ../
const evil = new JSZip();
evil.file('pack.json', JSON.stringify({ id: 'evil', name: 'evil' }));
evil.file('../../evil.txt', 'pwned');
const evilPath = path.join(zipDir, 'evil.zip');
await evil.generateAsync({ type: 'nodebuffer' }).then(function (b) {
  fs.writeFileSync(evilPath, b);
});
created.push(evilPath);

// ============================================================
// 放进 resourcepacks，让应用重新扫描
// ============================================================

for (const p of created) {
  fs.copyFileSync(p, path.join(packsDir, path.basename(p)));
}

// 触发重载：应用只有在编辑器里点"重载"或重启时才重扫。
// 这里直接改磁盘，然后靠 Panel 的重载按钮触发（下面用浏览器点）。
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage();

await page.route('**/api/**', function (route) {
  return route.fulfill({ json: { user: null } });
});

await page.goto('http://127.0.0.1:' + port + '/__editor/', { waitUntil: 'load' });
await page.waitForTimeout(3000);
await page.locator('.actbar-btn[data-view="packs"]').click();
await page.waitForTimeout(600);
await page.locator('.side-actions .btn').click();
await page.waitForTimeout(2600);

// 再读一次清单
const manifest = await fetchJson('/__packs.json');
const packs = (manifest.body && manifest.body.packs) || [];
const byId = {};
packs.forEach(function (p) {
  byId[p.id] = p;
});

// ============================================================
// 断言
// ============================================================

check('清单可读', manifest.status === 200 && Array.isArray(packs), String(packs.length) + ' 个包');

check('zip 包已加载', !!byId['zip-test'], Object.keys(byId).join(', '));
if (byId['zip-test']) {
  check('zip 包元数据正确', byId['zip-test'].version === '2.3.4', byId['zip-test'].version);
  check('zip 包无错误', !byId['zip-test'].error, byId['zip-test'].error || '');
  check(
    'zip 来源标记为文件',
    String(byId['zip-test'].source).indexOf('.zip') !== -1,
    byId['zip-test'].source,
  );
}

// 包内文件可通过 /__packs 取到，且内容一致
const css = await fetchText('/__packs/zip-test/s.css');
check('zip 包内文件可取', css.status === 200, 'HTTP ' + css.status);
check('zip 包内文件内容正确', css.text.indexOf('zip-test-flag') !== -1, css.text.slice(0, 60));

// 坏清单：应被标记为错误，但不影响其他包
check('坏清单被标记错误', !!byId['bad-manifest'] && !!byId['bad-manifest'].error,
  byId['bad-manifest'] ? byId['bad-manifest'].error : '包不存在');

// 缺文件：应报"文件不存在"
check('缺文件被标记错误', !!byId['missing-file'] && !!byId['missing-file'].error,
  byId['missing-file'] ? byId['missing-file'].error : '包不存在');

// 路径穿越。
//
// 原版这里写错了：用 packsDir（发布目录下的 resourcepacks）去推穿越目标，
// 但 zip 实际解压到 %LOCALAPPDATA%\FacesWorld\packs\<名字>-<哈希>\，
// 越界条目 Avalonia 式的 "../../evil.txt" 从那儿算出来落在
// %LOCALAPPDATA%\FacesWorld\evil.txt —— 老断言检查的是一个永远不会出现的
// 位置，所以这条测试此前恒为真、发现不了防护失效。
//
// 正确做法：把"解压根"的每一级祖先都查一遍。
// Linux 上数据目录是 ${XDG_DATA_HOME:-~/.local/share}/FacesWorld；Windows 仍是 %LOCALAPPDATA%\FacesWorld。
const cacheRoot =
  process.platform === 'linux'
    ? path.join(
        process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
          ? process.env.XDG_DATA_HOME
          : path.join(process.env.HOME || '', '.local', 'share'),
        'FacesWorld',
        'packs',
      )
    : path.join(process.env.LOCALAPPDATA || '', 'FacesWorld', 'packs');

// 从解压根往上走两级，逐级检查 evil.txt 有没有被写出去
const escapedCandidates = [
  path.join(cacheRoot, 'evil.txt'),
  path.join(cacheRoot, '..', 'evil.txt'),
  path.join(packsDir, '..', 'evil.txt'),
  path.join(packsDir, '..', '..', 'evil.txt'),
];

const foundEscaped = escapedCandidates.filter(function (p) {
  try {
    return fs.existsSync(path.resolve(p));
  } catch (e) {
    return false;
  }
});

check(
  '路径穿越未写出解压根',
  foundEscaped.length === 0,
  foundEscaped.length ? foundEscaped.join(', ') : '已检查 ' + escapedCandidates.length + ' 处',
);

// 越界条目被逐条拒绝，包本身可能仍然有效。
//
// 这是刻意的设计：ExtractTo 遇到越界条目不落盘，包里其他正常文件仍可用，
// 而恶意文件一个都写不出去。断言的是"恶意文件没落盘"，而不是"包必须失败"。
let evilTxtFound = null;
try {
  for (const d of fs.readdirSync(cacheRoot)) {
    if (!d.startsWith('evil-')) continue;
    const candidate = path.join(cacheRoot, d, 'evil.txt');
    if (fs.existsSync(candidate)) evilTxtFound = candidate;
  }
} catch (e) {
  // 缓存目录不存在：从未解压，等同通过
}
check('穿越条目未落到包目录', evilTxtFound === null, evilTxtFound || '未落盘');

// 正常包仍在（坏包不牵连）
check('正常包没有被坏包牵连', !!byId['zip-test'] && !byId['zip-test'].error);

await browser.close();

// 清理
for (const p of created) {
  try {
    fs.unlinkSync(path.join(packsDir, path.basename(p)));
  } catch (e) {}
}
fs.rmSync(zipDir, { recursive: true, force: true });

const failed = results.filter(function (r) {
  return !r.ok;
});
console.log('\n通过 ' + (results.length - failed.length) + ' / ' + results.length);
if (failed.length) process.exitCode = 1;

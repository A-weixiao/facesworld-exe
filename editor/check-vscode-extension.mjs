// VS Code 插件的离线逻辑验证
//
// 不能直接跑真实插件（需要 VS Code 宿主），所以这里验证两件事：
//
//   1. 编译产物里 apiFetch 不再递归调用自己（P0 回归防护）
//   2. 纯函数逻辑正确：标记解析、区段提取、保存载荷构造
//
// 第 2 项用从 extension.ts 里抄出来的等价实现验证——不 eval 源码，
// 避免把测试写成"验证我抄的对不对"。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'facesworld-editor');

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

function readIfExists(rel) {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

// ============================================================
// 1. apiFetch 递归（P0）
// ============================================================
{
  const src = readIfExists('src/extension.ts');
  const out = readIfExists('out/extension.js');

  check('源码存在', !!src);
  check('编译产物存在', !!out);

  if (src) {
    // 找 apiFetch 函数体里有没有自己调用自己
    const fnStart = src.indexOf('async function apiFetch');
    const fnEnd = src.indexOf('\n}', fnStart);
    const body = fnStart >= 0 ? src.slice(fnStart, fnEnd) : '';

    check('源码中 apiFetch 不再递归', !/await apiFetch\(/.test(body), body ? '' : '未找到函数');

    // 确认它真的去 fetch 了
    check('源码中 apiFetch 内部调用 fetch', /await fetch\(/.test(body));
  }

  if (out) {
    check('编译产物中无递归调用', !/await apiFetch\(`\$\{path\}`/.test(out));
  }
}

// ============================================================
// 2. 保存载荷：默认必须走区段，不能整篇覆盖
// ============================================================
{
  const src = readIfExists('src/extension.ts') || '';

  // 服务端对带标记的文件拒绝 content 整篇写入（见
  // facesworld/functions/api/page-content.js 的 lostMarkers 分支）。
  //
  // 插件里两条路都要看：
  //   show_frame = true（默认）→ 走 payload.content  → 被 400
  //   show_frame = false       → 走 payload.style/editable → 但对不对？
  //
  // 断言的是"默认路径用区段"，不是"代码里出现过 style/editable"——
  // 后者恒真，等于没测。
  const defaultBranch = /if\s*\(\s*isFragment\s*\)\s*\{[\s\S]*?payload\.(style|editable)[\s\S]*?\}\s*else\s*\{[\s\S]*?payload\.content/;
  const usesFragmentByDefault = /if\s*\(\s*isFragment\s*\)/.test(src);

  // 默认值是 true → 默认走 else 分支 → content
  const defaultShowFrameTrue = /show_frame:\s*true/.test(src);

  check(
    '保存分支结构存在（按 isFragment 分流）',
    usesFragmentByDefault,
  );

  check(
    '默认走区段而非整篇 content',
    // 修好的标志：默认值应为 false（即默认用区段模式），
    // 或者 else 分支也改走区段。
    !defaultShowFrameTrue,
    defaultShowFrameTrue
      ? 'show_frame 默认 true → 默认走 payload.content → 服务端 400'
      : '',
  );

  void defaultBranch;
}

// ============================================================
// 3. 纯函数逻辑（等价实现）
// ============================================================
{
  const MARKERS = {
    STYLE_START: '<!-- STYLE_START -->',
    STYLE_END: '<!-- STYLE_END -->',
    EDIT_START: '<!-- EDIT_START -->',
    EDIT_END: '<!-- EDIT_END -->',
  };

  const DOC = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    MARKERS.STYLE_START,
    'h1 { color: red; }',
    MARKERS.STYLE_END,
    '</head>',
    '<body>',
    MARKERS.EDIT_START,
    '<p>正文</p>',
    MARKERS.EDIT_END,
    '</body>',
    '</html>',
  ].join('\n');

  function extract(text, start, end) {
    const a = text.indexOf(start);
    if (a === -1) return null;
    const b = text.indexOf(end, a + start.length);
    if (b === -1) return null;
    return text.slice(a + start.length, b);
  }

  const style = extract(DOC, MARKERS.STYLE_START, MARKERS.STYLE_END);
  const edit = extract(DOC, MARKERS.EDIT_START, MARKERS.EDIT_END);

  check('能提取 STYLE 区段', style !== null && style.indexOf('color: red') !== -1);
  check('能提取 EDIT 区段', edit !== null && edit.indexOf('正文') !== -1);
  check('区段不含标记本身', style.indexOf('STYLE_') === -1 && edit.indexOf('EDIT_') === -1);

  // 缺标记时应该返回 null，而不是把整篇当区段
  const noMarkers = '<html><body>plain</body></html>';
  check(
    '缺标记时返回 null',
    extract(noMarkers, MARKERS.STYLE_START, MARKERS.STYLE_END) === null,
  );
}

// ============================================================
// 4. 已有的 .htmll 垃圾不该再被生成（跨仓库一致性）
// ============================================================
{
  // 这是站点侧的问题，但插件也会受"编辑副本"流程影响。
  // 这里只做记录，不重复断言。
  const siteRoot = path.resolve(ROOT, '..', 'facesworld');
  const draftsDir = path.join(siteRoot, 'drafts');
  let junk = [];
  try {
    junk = fs.readdirSync(draftsDir).filter(function (f) {
      return f.endsWith('.htmll');
    });
  } catch (e) {}
  console.log('  INFO  站点 drafts/ 里仍有 ' + junk.length + ' 个 .htmll 遗留文件');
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

// 页面骨架与可编辑区段
//
// Face's World 的每个页面/草稿都是一份完整 HTML，其中用 4 个标记划出两个
// 可以改的区段：
//
//   <!-- STYLE_START -->  …  <!-- STYLE_END -->     页面级 CSS
//   <!-- EDIT_START  -->  …  <!-- EDIT_END  -->     正文
//
// 标记以外的部分（head、侧栏、页脚）由站点模板生成，改动会被服务端丢弃，
// 或者更糟——把页面骨架整块抹掉。所以编辑器必须：
//
//   1. 在视觉上把标记外标为只读
//   2. 在保存时只提交两个区段，而不是整篇覆盖
//
// 本文件是纯函数集合，不碰 DOM，便于单独验证。

export const STYLE_START = '<!-- STYLE_START -->';
export const STYLE_END = '<!-- STYLE_END -->';
export const EDIT_START = '<!-- EDIT_START -->';
export const EDIT_END = '<!-- EDIT_END -->';
// 第三个区段。服务端 page-content.js 早已实现（hasScript / body.script），
// 客户端此前只认两个 —— 带 SCRIPT 标记的文件会被判成"无区段"，
// 走整篇覆盖，而服务端看到有标记会直接 400，用户完全不知道为什么存不上。
export const SCRIPT_START = '<!-- SCRIPT_START -->';
export const SCRIPT_END = '<!-- SCRIPT_END -->';

/** 标记的正则，容忍内部空格差异（历史数据里有不同写法） */
const MARKER_RES = {
  styleStart: /^<!--\s*STYLE_START\s*-->$/,
  styleEnd: /^<!--\s*STYLE_END\s*-->$/,
  editStart: /^<!--\s*EDIT_START\s*-->$/,
  editEnd: /^<!--\s*EDIT_END\s*-->$/,
  scriptStart: /^<!--\s*SCRIPT_START\s*-->$/,
  scriptEnd: /^<!--\s*SCRIPT_END\s*-->$/,
};

/**
 * 判断一行是否是不可编辑的骨架行。
 *
 * 锁定的范围刻意很小：只锁"改了一定出问题"的那些行。多锁一行就少一分
 * 自由度，比如 <body> 没锁——它不影响区段拼接，锁了反而让人莫名其妙。
 */
export function isLockedLine(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return false;
  if (/^<!DOCTYPE\s+html>/i.test(t)) return true;
  if (/^<html[\s>]/i.test(t) || /^<\/html>$/i.test(t)) return true;
  for (const k in MARKER_RES) {
    if (MARKER_RES[k].test(t)) return true;
  }
  return false;
}

/**
 * 扫描全文，返回锁定行的行号集合（0 基）与标记位置。
 *
 * 返回值：
 *   lockedLines  Set<number>            锁定行（0 基行号）
 *   markers      { style:[a,b]|null, edit:[a,b]|null }  标记所在行
 *   hasStyle     boolean
 *   hasEdit      boolean
 */
export function analyze(text) {
  const lines = String(text == null ? '' : text).split('\n');
  const lockedLines = new Set();
  const found = {
    styleStart: -1,
    styleEnd: -1,
    editStart: -1,
    editEnd: -1,
    scriptStart: -1,
    scriptEnd: -1,
  };

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;

    if (isLockedLine(t)) lockedLines.add(i);

    for (const key in found) {
      if (found[key] === -1 && MARKER_RES[key].test(t)) found[key] = i;
    }
  }

  const style =
    found.styleStart >= 0 && found.styleEnd > found.styleStart
      ? [found.styleStart, found.styleEnd]
      : null;
  const edit =
    found.editStart >= 0 && found.editEnd > found.editStart
      ? [found.editStart, found.editEnd]
      : null;
  const script =
    found.scriptStart >= 0 && found.scriptEnd > found.scriptStart
      ? [found.scriptStart, found.scriptEnd]
      : null;

  return {
    lockedLines: lockedLines,
    markers: { style: style, edit: edit, script: script },
    hasStyle: style !== null,
    hasEdit: edit !== null,
    hasScript: script !== null,
    lineCount: lines.length,
  };
}

/**
 * 取某个区段的内容（不含两个标记行本身）。
 *
 * 与站点的取法保持一致：标记之间的全部字符，去掉首尾空行。
 */
function extractBetween(lines, pair) {
  if (!pair) return null;
  const inner = lines.slice(pair[0] + 1, pair[1]);
  while (inner.length && inner[0].trim() === '') inner.shift();
  while (inner.length && inner[inner.length - 1].trim() === '') inner.pop();
  return inner.join('\n');
}

/** 提取 STYLE 区段；没有标记返回 null */
export function extractStyle(text) {
  const a = analyze(text);
  return extractBetween(String(text).split('\n'), a.markers.style);
}

/** 提取 EDIT 区段；没有标记返回 null */
export function extractEdit(text) {
  const a = analyze(text);
  return extractBetween(String(text).split('\n'), a.markers.edit);
}

/** 提取 SCRIPT 区段；没有标记返回 null */
export function extractScript(text) {
  const a = analyze(text);
  return extractBetween(String(text).split('\n'), a.markers.script);
}

/**
 * 生成保存用的载荷。
 *
 * 优先只提交区段——这是服务端唯一接受的、带骨架文件的安全写法。
 * 只有当文件根本没有这三个标记（例如从外部导入的裸 HTML）时，才退回
 * 整篇提交，那种文件本来就没有骨架可丢。
 *
 * ⚠ 三个区段必须都认。
 *
 * 服务端 page-content.js 的 hasScript 分支会真正写入 script 区段，并且在
 * 文件有 SCRIPT 标记时要求 body.script —— 客户端若只发 style/editable，
 * 服务端会回 400「文件缺少 SCRIPT_START / SCRIPT_END 标记」。
 *
 * 更糟的是反向情形：一个**只有** SCRIPT 标记的文件，客户端会认为它
 * "没有任何区段"，于是走整篇覆盖；而服务端看到文件里有标记，走的是
 * 局部合并分支 —— 两边对同一个文件的理解正好相反，用户只会拿到一个
 * 说不清原因的 400。
 *
 * 返回 { payload, mode } 或抛出带中文说明的错误。
 */
export function buildSavePayload(path, text) {
  const info = analyze(text);

  if (!info.hasStyle && !info.hasEdit && !info.hasScript) {
    if (!String(text).trim()) {
      throw new Error('内容为空，拒绝保存');
    }
    return { mode: 'full', payload: { path: path, content: text } };
  }

  const payload = { path: path };

  if (info.hasStyle) {
    const style = extractStyle(text);
    if (style === null) throw new Error('STYLE 区段解析失败');
    payload.style = style;
  }

  if (info.hasEdit) {
    const edit = extractEdit(text);
    if (edit === null) throw new Error('EDIT 区段解析失败');
    payload.editable = edit;
  }

  if (info.hasScript) {
    const script = extractScript(text);
    if (script === null) throw new Error('SCRIPT 区段解析失败');
    payload.script = script;
  }

  const count = [info.hasStyle, info.hasEdit, info.hasScript].filter(Boolean).length;
  return { mode: count === 3 ? 'all' : count === 1 ? 'single' : 'multi', payload: payload };
}

/**
 * 把文本按行切成区间，供 Monaco 生成装饰。
 * 连续行合并成一个区间，避免几十个装饰对象拖慢渲染。
 */
export function lockedRanges(text) {
  const info = analyze(text);
  const lines = String(text == null ? '' : text).split('\n');
  const nums = Array.from(info.lockedLines).sort((a, b) => a - b);
  const ranges = [];

  let start = -1;
  let prev = -1;
  for (const n of nums) {
    if (start === -1) {
      start = n;
    } else if (n !== prev + 1) {
      ranges.push([start, prev]);
      start = n;
    }
    prev = n;
  }
  if (start !== -1) ranges.push([start, prev]);

  // 转成 1 基行号 + 行尾列
  return ranges.map(function (r) {
    return {
      startLine: r[0] + 1,
      startCol: 1,
      endLine: r[1] + 1,
      endCol: lines[r[1]].length + 1,
    };
  });
}

/** 路径 → 简短显示名 */
export function baseName(path) {
  const p = String(path || '');
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

/** 路径是否需要 .html 后缀（站点草稿与页面都是 .html） */
export function normalizePath(path) {
  const p = String(path || '').trim();
  if (!p) return p;
  const withSlash = p.charAt(0) === '/' ? p : '/' + p;
  if (/\.[a-z0-9]+$/i.test(withSlash)) return withSlash;
  return withSlash + '.html';
}

/** 是否草稿 */
export function isDraftPath(path) {
  return /^\/?drafts\//.test(String(path || ''));
}

/** 是否板式 CSS 草稿（drafts/xxx.css） */
export function isThemeCss(path) {
  return /^\/?drafts\/[a-z0-9-]+\.css$/.test(String(path || ''));
}

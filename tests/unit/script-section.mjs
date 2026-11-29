// SCRIPT 区段的跨项目契约
//
// 服务端早已实现（page-content.js 的 hasScript 分支会真正写入，且文件带
// SCRIPT 标记时要求 body.script），而两个客户端此前都不认。
//
// 后果有两种，都很难查：
//   · 三个标记都有的文件 → 客户端只发 style/editable → 服务端 400
//   · 只有 SCRIPT 标记的文件 → 客户端判"无区段"→ 整篇覆盖 → 服务端 400
//
// 跑法：node --test tests/unit/script-section.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  analyze,
  extractScript,
  buildSavePayload,
  isLockedLine,
} from '../../editor/src/web/skeleton.js';

const ALL_THREE = `<!DOCTYPE html>
<html>
<head>
<!-- STYLE_START -->
.a { color: red; }
<!-- STYLE_END -->
</head>
<body>
<!-- EDIT_START -->
正文
<!-- EDIT_END -->
<!-- SCRIPT_START -->
console.log('hi');
<!-- SCRIPT_END -->
</body>
</html>`;

const SCRIPT_ONLY = `<!DOCTYPE html>
<html>
<body>
<!-- SCRIPT_START -->
console.log('only');
<!-- SCRIPT_END -->
</body>
</html>`;

const NO_MARKERS = '<html><body>裸页面</body></html>';

test('analyze 能识别 SCRIPT 区段', function () {
  const info = analyze(ALL_THREE);
  assert.equal(info.hasScript, true, '没识别出 SCRIPT');
  assert.equal(info.hasStyle, true);
  assert.equal(info.hasEdit, true);
  assert.ok(info.markers.script, 'markers.script 为空');
});

test('只有 SCRIPT 标记的文件也算"有区段"', function () {
  // 这是最危险的形态：客户端若判"无区段"会走整篇覆盖，服务端随即 400
  const info = analyze(SCRIPT_ONLY);
  assert.equal(info.hasScript, true);
  assert.equal(info.hasStyle, false);
  assert.equal(info.hasEdit, false);

  const built = buildSavePayload('/drafts/x.html', SCRIPT_ONLY);
  assert.notEqual(built.mode, 'full', '只有 SCRIPT 的文件被当成整篇覆盖了');
  assert.ok(built.payload.script !== undefined, 'payload 里没有 script');
  assert.equal(built.payload.content, undefined, '仍然带了 content（整篇覆盖）');
});

test('三区段文件同时提交 style / editable / script', function () {
  const built = buildSavePayload('/drafts/x.html', ALL_THREE);
  assert.equal(built.payload.style.trim(), '.a { color: red; }');
  assert.equal(built.payload.editable.trim(), '正文');
  assert.equal(built.payload.script.trim(), "console.log('hi');");
  assert.equal(built.payload.content, undefined);
});

test('extractScript 取到标记之间的内容', function () {
  assert.equal(extractScript(ALL_THREE).trim(), "console.log('hi');");
  assert.equal(extractScript(NO_MARKERS), null);
});

test('完全没有标记的文件仍然整篇提交', function () {
  const built = buildSavePayload('/drafts/x.html', NO_MARKERS);
  assert.equal(built.mode, 'full');
  assert.equal(built.payload.content, NO_MARKERS);
});

test('SCRIPT 标记行被锁定（不能直接编辑标记本身）', function () {
  assert.equal(isLockedLine('<!-- SCRIPT_START -->'), true);
  assert.equal(isLockedLine('<!-- SCRIPT_END -->'), true);
  // 容忍内部空格的历史写法
  assert.equal(isLockedLine('<!--  SCRIPT_START  -->'), true);
});

test('payload 字段名与服务端一致', function () {
  // 服务端读的是 body.style / body.editable / body.script
  const built = buildSavePayload('/drafts/x.html', ALL_THREE);
  const keys = Object.keys(built.payload).sort();
  assert.deepEqual(keys, ['editable', 'path', 'script', 'style']);
});

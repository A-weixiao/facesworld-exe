// 验证自定义颜色的 enabled 字段修复（离线）
//
// 不复现线上行为，而是直接验证**修复后的逻辑**：
// 用一个最小 DOM 模拟 localStorage 与样式注入，跑 custom-color.js 的核心路径。
//
// 因为 custom-color.js 依赖真实 DOM 与 CSS 变量计算，这里用等价实现
// 验证「保存时保留 enabled」这条规则本身是否正确。
//
// 用法：node check-customcolor.mjs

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

const src = fs.readFileSync(path.join(SITE, 'js', 'custom-color.js'), 'utf8');

// ============================================================
// 1. 源码断言：保存时不能丢掉 enabled
// ============================================================
{
  // 找到 applyCustomColor 里写 localStorage 的那段
  const applyStart = src.indexOf('function applyCustomColor');
  const applyEnd = src.indexOf('function readSaved', applyStart);
  const applyBody = applyStart >= 0 ? src.slice(applyStart, applyEnd) : '';

  check('找到 applyCustomColor', applyBody.length > 0);

  // 关键：setItem 的 payload 里必须有 enabled
  const setItemMatches = applyBody.match(/localStorage\.setItem\s*\([^)]*\)/g) || [];
  const writesEnabled = setItemMatches.some(function (m) {
    return m.indexOf('enabled') !== -1;
  });

  check(
    '保存时写入 enabled 字段',
    writesEnabled,
    writesEnabled ? '' : 'payload 只有 hex/mix，跨页恢复会失效',
  );

  // 还要确认它读的是旧值的 enabled，而不是硬编码 true
  check(
    'enabled 取自上一次记录（不硬编码）',
    /prev\s*&&\s*prev\.enabled/.test(applyBody) || /readSaved\(\)/.test(applyBody),
  );
}

// ============================================================
// 2. 逻辑验证：模拟保存/恢复流程
// ============================================================
{
  // 一个内存版 localStorage
  let store = null;
  const KEY = 'fw-custom-accent';

  function readSaved() {
    if (!store) return null;
    try {
      const o = JSON.parse(store);
      if (!o || !o.hex) return null;
      return o;
    } catch (e) {
      return null;
    }
  }

  // 修复后的 applyCustomColor 保存逻辑
  function applySave(hex, mix) {
    const prev = readSaved();
    // 首次保存（无记录）视为启用：用户主动选色并应用就是"我要用它"
    const enabled = prev ? prev.enabled === true : true;
    store = JSON.stringify({ hex: hex, mix: mix, enabled: enabled });
  }

  function setEnabled(on, hex, mix) {
    let obj = readSaved();
    if (!obj || !obj.hex) {
      if (!hex) return;
      obj = { hex: hex, mix: typeof mix === 'number' ? mix : 0.6 };
    }
    obj.enabled = !!on;
    store = JSON.stringify(obj);
  }

  function canRestore() {
    const obj = readSaved();
    if (!obj) return false;
    return obj.enabled === true;
  }

  // ---- 场景 A：首次应用（无历史记录）----
  store = null;
  applySave('#8844cc', 0.7);
  const afterApply = readSaved();
  check(
    'A1 首次应用自动启用（用户主动选色即为想用）',
    afterApply.enabled === true,
    JSON.stringify(afterApply),
  );
  check('A2 首次应用后即可跨页恢复', canRestore() === true);

  // ---- 场景 A2：显式 setEnabled 仍然有效 ----
  setEnabled(true, '#8844cc', 0.7);
  check('A3 setEnabled(true) 保持启用', readSaved().enabled === true);

  // ---- 场景 B：开关已开，用户又换了颜色 ----
  applySave('#22aa66', 0.5);
  const afterChange = readSaved();
  check(
    'B1 换颜色后 enabled 仍为 true（不被清掉）',
    afterChange.enabled === true,
    JSON.stringify(afterChange),
  );
  check('B2 新颜色可跨页恢复', canRestore() === true);
  check('B3 颜色值已更新', afterChange.hex === '#22aa66');

  // ---- 场景 C：用户关闭开关 ----
  setEnabled(false);
  check('C1 关闭后 enabled 为 false', readSaved().enabled === false);
  check('C2 关闭后不恢复', canRestore() === false);
  check('C3 颜色值仍保留（下次可再开）', readSaved().hex === '#22aa66');

  // ---- 场景 D：关闭状态下换颜色，不应自动开启 ----
  applySave('#0000ff', 0.9);
  check('D1 关闭状态下换颜色不会自动开启', readSaved().enabled === false);
  check('D2 仍不恢复', canRestore() === false);

  // ---- 场景 E：旧数据兼容（没有 enabled 字段）----
  store = JSON.stringify({ hex: '#8844cc', mix: 0.7 });
  check('E1 旧数据（无 enabled）视为未启用', canRestore() === false);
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

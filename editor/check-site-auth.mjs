// 复用站点登录：宿主注入脚本的行为校验（Rust 外壳版）
//
// 背景：编辑器与站点不同源，站点的登录 UI 无法被编辑器直接复用。所以编辑器只
// 说"我要登录"，由宿主切到维基视图、调用站点的 window.fw.openAuth()，登录成功
// 后站点派发 authchange，宿主据此把会话同步回来并切回编辑器。
//
// 原来这里从 C# 的 Program.cs 里抽出注入脚本实测；C# 实现已移除，改为从 Rust 的
// 宿主桥（bridge.rs 的 open_site_auth_script）与 win.rs / mac.rs 做同样的契约断言。
//
// 跑法：node check-site-auth.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const RUST = path.join(ROOT, 'src');
const WEB = path.join(__dirname, 'src', 'web');

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log((cond ? 'PASS' : 'FAIL').padEnd(5), name, detail || '');
}

const bridge = fs.readFileSync(path.join(RUST, 'bridge.rs'), 'utf8');
const win = fs.readFileSync(path.join(RUST, 'win.rs'), 'utf8');
const mac = fs.readFileSync(path.join(RUST, 'mac.rs'), 'utf8');
const linux = fs.readFileSync(path.join(RUST, 'linux.rs'), 'utf8');

// ============================================================
// 1. 从 bridge.rs 抽出 open_site_auth_script 的模板
// ============================================================

const fnStart = bridge.indexOf('pub fn open_site_auth_script');
if (fnStart === -1) {
  console.error('未在 bridge.rs 中找到 open_site_auth_script');
  process.exit(1);
}
const rawStart = bridge.indexOf('r#"', fnStart);
const rawEnd = bridge.indexOf('"#', rawStart + 3);
if (rawStart === -1 || rawEnd === -1) {
  console.error('未找到 open_site_auth_script 的原始字符串');
  process.exit(1);
}
let template = bridge.slice(rawStart + 3, rawEnd);

// Rust format! 的 {{ / }} 转义还原为 { / }
template = template.replace(/\{\{/g, '{').replace(/\}\}/g, '}');

check('能抽出注入脚本', template.length > 200, template.length + ' 字符');
check('模板含 token 占位', template.includes('{token}'));
check('模板含 mode 占位', template.includes('{mode}'));

function render(vars) {
  return template.replace(/\{(\w+)\}/g, function (_, k) {
    return vars[k] !== undefined ? String(vars[k]) : '';
  });
}

const token = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const script = render({ token: token, mode: 'login' });

// ============================================================
// 2. 语法与内容
// ============================================================

try {
  new Function(script);
  check('插值后的 JS 语法合法', true);
} catch (e) {
  check('插值后的 JS 语法合法', false, e.message);
}

check('注入 token 字面量', script.includes(token));
check('调用站点 openAuth', script.includes("openAuth('login')"));
check('监听 authchange', script.includes("addEventListener('authchange'"));
check('上报 fw:site-auth-done', script.includes('fw:site-auth-done'));
check('提供清理函数', script.includes('__fwAuthCleanup'));
check('校验 token 未被作废', script.includes("!== '" + token + "'"));

const registerScript = render({ token: token, mode: 'register' });
check('register 模式传参正确', registerScript.includes("openAuth('register')"));

// ============================================================
// 3. 行为：在模拟的站点环境里真的执行一遍
// ============================================================

function makeFakeWindow() {
  const state = { messages: [], opened: null, handler: null };
  state.window = {
    fw: {
      openAuth: function (m) {
        state.opened = m;
      },
    },
    chrome: { webview: { postMessage: (m) => state.messages.push(m) } },
    addEventListener: function (type, fn) {
      if (type === 'authchange') state.handler = fn;
    },
    removeEventListener: function () {
      state.handler = null;
    },
  };
  return state;
}

function execScript(win) {
  return new Function('window', 'return (' + script + ');')(win);
}

{
  const s = makeFakeWindow();
  const result = execScript(s.window);
  check('执行返回 opened', result === 'opened', String(result));
  check('调用了站点 openAuth', s.opened === 'login', String(s.opened));
  check('挂上了 authchange 监听', typeof s.handler === 'function');
  if (typeof s.handler === 'function') s.handler();
  check(
    '登录后上报一次 site-auth-done',
    s.messages.length === 1 && s.messages[0].type === 'fw:site-auth-done',
    JSON.stringify(s.messages),
  );
  check('上报后监听自动摘除', s.handler === null);
}

// 残留监听不得误报
{
  const s = makeFakeWindow();
  execScript(s.window);
  const staleHandler = s.handler;
  s.window.__fwAuthToken = 'newer-token';
  if (staleHandler) staleHandler();
  check('旧 token 的监听不上报', s.messages.length === 0, JSON.stringify(s.messages));
}

// 页面里没有 fw.openAuth 时优雅返回
{
  const s = makeFakeWindow();
  s.window.fw = {};
  const result = execScript(s.window);
  check('站点未就绪时返回 no-openAuth', result === 'no-openAuth', String(result));
}

// ============================================================
// 4. 宿主侧的消息路由（Windows 与 macOS）
// ============================================================

check('编辑器消息 fw:open-site-auth 被处理（Windows）', /fw:open-site-auth/.test(win + bridge) && /fn site_auth/.test(win));
check('编辑器消息 fw:site-logout 被处理（Windows）', /fw:site-logout/.test(win + bridge) && /fn site_logout/.test(win));
check('维基消息 fw:site-auth-done 被处理（Windows）', /fw:site-auth-done/.test(win + bridge) && /fn on_site_auth_done/.test(win));
check(
  '登录完成后切回编辑器（Windows）',
  /fn on_site_auth_done[\s\S]{0,600}switch_view\(true\)/.test(win),
);
check('macOS 同样处理登录/登出/完成消息', /fn site_auth/.test(mac) && /fn site_logout/.test(mac) && /fn on_site_auth_done/.test(mac));
check(
  'Linux 同样处理登录/登出/完成消息',
  /fn site_auth/.test(linux) && /fn site_logout/.test(linux) && /fn on_site_auth_done/.test(linux),
);
check(
  '登录完成后切回编辑器（Linux）',
  /fn on_site_auth_done[\s\S]{0,600}switch_view\(true\)/.test(linux),
);

// ============================================================
// 5. 编辑器侧不再自带认证 UI
// ============================================================

check('auth-view.js 已删除', !fs.existsSync(path.join(WEB, 'workbench', 'auth-view.js')));
const commandsSrc = fs.readFileSync(path.join(WEB, 'workbench', 'commands.js'), 'utf8');
check('登录命令委托站点', /requestSiteAuth/.test(commandsSrc));
check('退出命令委托站点', /requestSiteLogout/.test(commandsSrc));
check('编辑器不再调用自建登录面板', !/showAuth\s*\(/.test(commandsSrc));
const shellSrc = fs.readFileSync(path.join(WEB, 'workbench', 'shell.js'), 'utf8');
check('活动栏没有登录/退出按钮', !/action:\s*'auth'/.test(shellSrc));

console.log('\n通过 ' + (failures === 0 ? '全部' : '部分') + ' 项');
if (failures) process.exitCode = 1;
else console.log('全部通过');

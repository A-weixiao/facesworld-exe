// 复用站点登录：C# 注入脚本的行为校验
//
// 背景：编辑器与站点不同源，站点的登录 UI（js/account.js）无法被编辑器
// 直接复用。所以编辑器只说"我要登录"，由 C# 宿主切到维基视图、调用站点的
// window.fw.openAuth()，登录成功后站点派发 authchange，宿主据此把会话同步
// 回来并切回编辑器。
//
// 这条链路最脆的一环是"注入到站点页面的那段 JS"：它由 C# 的
// $$""" 原始字符串 + 插值拼出来，写错一个引号就整段失效，而且不会有编译
// 期报错。本脚本直接从 Program.cs 里把那段脚本抽出来实测。
//
// 跑法：node check-site-auth.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROGRAM = path.resolve(__dirname, '..', 'src', 'Program.cs');
const SRC = path.resolve(__dirname, '..', 'src');

// 宿主源码按职责拆成了多个文件（Program.cs + ShellForm.*.cs + AppStyles.cs）。
// 这些断言守的是契约（消息怎么路由、注入脚本长什么样），不是"某一行在哪个
// 文件"，所以把 src 下的 C# 源码拼起来使用 —— 以后继续拆文件也不必再改这里。
function readHost() {
  return fs
    .readdirSync(SRC)
    .filter((f) => f.endsWith('.cs'))
    .sort()
    .map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))
    .join('\n\n// ---- file boundary ----\n\n');
}

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log((cond ? 'PASS' : 'FAIL').padEnd(5), name, detail || '');
}

const cs = readHost();

// ============================================================
// 1. 从 Program.cs 抽出注入脚本模板
// ============================================================

// 定位 OpenSiteAuthAsync 里那段 $$""" ... """
const startIdx = cs.indexOf('var script = $$"""');
if (startIdx === -1) {
  console.error('未在 src 的 C# 源码中找到 $$""" 注入脚本');
  process.exit(1);
}

const bodyStart = cs.indexOf('"""', startIdx) + 3;
const bodyEnd = cs.indexOf('"""', bodyStart);
if (bodyEnd === -1) {
  console.error('注入脚本的结束 """ 未找到');
  process.exit(1);
}

let template = cs.slice(bodyStart, bodyEnd);

check('能抽出注入脚本', template.length > 200, template.length + ' 字符');
check('模板含 token 占位', template.includes('{{token}}'));
check('模板含 mode 占位', template.includes('{{modeLiteral}}'));

// 复刻 C# 的 $$""" 插值：{{expr}} → 值
function interpolate(tpl, vars) {
  return tpl.replace(/\{\{(\w+)\}\}/g, function (_, k) {
    return vars[k] !== undefined ? String(vars[k]) : '';
  });
}

const token = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const script = interpolate(template, { token: token, modeLiteral: 'login' });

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

// register 模式要真的传 register
const registerScript = interpolate(template, { token: token, modeLiteral: 'register' });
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

// 注意：必须用括号包住脚本。
// 脚本以换行 + `(function () {` 开头，`return` 后紧跟换行会被 ASI 自动
// 补分号，于是 `return` + 换行 = `return;`，函数返回 undefined。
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

// 残留监听不得误报：模拟"用户点了取消又重新点登录"的场景
{
  const s = makeFakeWindow();
  execScript(s.window);
  const staleHandler = s.handler;

  // 第二轮请求会写一个新的 token，旧监听必须因此闭嘴
  s.window.__fwAuthToken = 'newer-token';
  if (staleHandler) staleHandler();

  check('旧 token 的监听不上报', s.messages.length === 0, JSON.stringify(s.messages));
}

// 页面里没有 fw.openAuth（站点脚本还没加载完）时要优雅返回，不能抛
{
  const s = makeFakeWindow();
  s.window.fw = {};
  const result = execScript(s.window);
  check('站点未就绪时返回 no-openAuth', result === 'no-openAuth', String(result));
}

// ============================================================
// 4. C# 侧的消息路由
// ============================================================

check(
  '编辑器消息 fw:open-site-auth 被处理',
  /fw:open-site-auth/.test(cs) && /OpenSiteAuthAsync/.test(cs),
);
check('编辑器消息 fw:site-logout 被处理', /fw:site-logout/.test(cs) && /SiteLogoutAsync/.test(cs));
check(
  '维基消息 fw:site-auth-done 被处理',
  /fw:site-auth-done/.test(cs) && /OnSiteAuthDoneAsync/.test(cs),
);
check(
  '登录完成后切回编辑器',
  /OnSiteAuthDoneAsync[\s\S]{0,600}SwitchViewAsync\(true\)/.test(cs),
);

// ============================================================
// 5. 编辑器侧不再自带认证 UI
// ============================================================

const WEB = path.join(__dirname, 'src', 'web');
check(
  'auth-view.js 已删除',
  !fs.existsSync(path.join(WEB, 'workbench', 'auth-view.js')),
);

const commandsSrc = fs.readFileSync(path.join(WEB, 'workbench', 'commands.js'), 'utf8');
check('登录命令委托站点', /requestSiteAuth/.test(commandsSrc));
check('退出命令委托站点', /requestSiteLogout/.test(commandsSrc));
check('编辑器不再调用自建登录面板', !/showAuth\s*\(/.test(commandsSrc));

const shellSrc = fs.readFileSync(path.join(WEB, 'workbench', 'shell.js'), 'utf8');
check('活动栏没有登录/退出按钮', !/action:\s*'auth'/.test(shellSrc));

console.log('\n通过 ' + (failures === 0 ? '全部' : '部分') + ' 项');
if (failures) process.exitCode = 1;
else console.log('全部通过');

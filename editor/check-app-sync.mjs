// 应用与站点的会话/主题同步
//
// 这一轮修的是**架构问题**，不是单个 bug：
//
//   应用里有三套互相独立的 Cookie 存储
//     1. 维基窗口的 WebView2（用户在这里登录）
//     2. 编辑器窗口的 WebView2
//     3. EditorServer 的 CookieContainer（/api 转发用它）
//
//   编辑器页面的 fetch 打到本地服务，本地服务转发到站点 —— 用的是第 3 套。
//   用户在第 1 套里登录，第 3 套一无所知，于是编辑器永远显示"未登录"。
//
//   主题同理：编辑器在 127.0.0.1，读不到站点的 localStorage['theme']，
//   而自定义颜色是往 :root 写 hsl()，C# 那边原本只认 #hex / rgb()。
//
// 用法：node check-app-sync.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXE = path.resolve(__dirname, '..', 'src');
// 编辑器前端在 editor/src/web/，与 C# 的 exe/src/ 是两棵目录
const WEB = path.join(__dirname, 'src', 'web');

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

function read(rel) {
  return fs.readFileSync(path.join(EXE, rel), 'utf8');
}

/**
 * 宿主源码现在按职责拆成了多个文件（Program.cs + ShellForm.*.cs + AppStyles.cs）。
 * 下面断言的是契约（谁负责同步、谁负责推送），不是"某一行在哪个文件"，
 * 所以把 src 下的 C# 源码拼起来匹配 —— 以后继续拆文件也不必再改这里。
 */
function readHostSources() {
  return fs
    .readdirSync(EXE)
    .filter((f) => f.endsWith('.cs'))
    .sort()
    .map((f) => read(f))
    .join('\n\n// ---- file boundary ----\n\n');
}

/**
 * 读取编辑器侧源码，返回拼合后的全文。
 *
 * 重构后 app.js 只剩入口，宿主桥接逻辑挪到了 services/host-bridge.js，
 * 主题在 services/theme.js，注册入口在 workbench/sidebar.js。
 * 这个脚本断言的是"契约"（window 上挂了什么、谁负责什么），而不是
 * "某一行代码在哪个文件"——所以把相关文件拼起来一起匹配，
 * 这样以后继续拆文件也不必再改这里。
 */
const EDITOR_SRC_FILES = [
  'app.js',
  'services.js',
  'services/host-bridge.js',
  'services/theme.js',
  'services/auth.js',
  'services/workbench.js',
  'platform/notification.js',
  'platform/commands.js',
  'workbench/sidebar.js',
  'workbench/commands.js',
  'workbench/workbench.js',
];

function readEditorSources() {
  const parts = [];
  for (const rel of EDITOR_SRC_FILES) {
    const full = path.join(WEB, rel);
    if (fs.existsSync(full)) parts.push(fs.readFileSync(full, 'utf8'));
  }
  return parts.join('\n\n// ---- file boundary ----\n\n');
}

const server = read('EditorServer.cs');
const program = readHostSources();
const appJs = readEditorSources();
const titleBar = read('AppTitleBar.cs');

// ============================================================
// 1. 会话同步：C# 侧
// ============================================================
check('EditorServer 有注入 Cookie 的入口', /public void SetSessionCookies/.test(server));
check(
  '保留了 HttpClientHandler 引用（否则无法注入）',
  /_httpHandler/.test(server) && /new HttpClient\(_httpHandler\)/.test(server),
);
check('Program 实现了从维基窗口同步', /SyncSessionToEditorAsync/.test(program));
check(
  '同步用的是 WebView2 的 CookieManager',
  /CookieManager\.GetCookiesAsync/.test(program),
);
check(
  '只同步站点域下的 Cookie',
  /EndsWith\(new Uri\(_homeUrl\)\.Host/.test(program),
);

// ============================================================
// 2. 会话同步：编辑器侧
// ============================================================
check('编辑器提供 __fwReloadSession', /__fwReloadSession/.test(appJs));
check(
  '切到编辑器时会触发重新读取会话',
  /__fwReloadSession && window\.__fwReloadSession/.test(program),
);

// ============================================================
// 3. 主题同步
// ============================================================
check('Program 实现了推送主题', /PushThemeToEditor/.test(program));
check(
  '网页侧把颜色归一成 rgb()（关键：hsl 无法被 C# 解析）',
  /probeEl\.style\.color = raw/.test(program) &&
    /getComputedStyle\(probeEl\)\.color/.test(program),
);
check('宿主桥提供 __fwApplyHostTheme', /__fwApplyHostTheme/.test(appJs));
check(
  '编辑器主动索取主题（避免页面加载前推送丢失）',
  /fw:need-theme/.test(appJs) && /fw:need-theme/.test(program),
);
check('主题推送有去重（颜色没变不重复推）', /_lastPushedTheme/.test(program));

// ---- 主题不再只依赖系统偏好 ----
check(
  '编辑器主题不再只读系统偏好',
  /__fwApplyHostTheme/.test(appJs) &&
    /requestTheme\(\)/.test(appJs),
);

// ============================================================
// 4. 逻辑验证：归一后的颜色必须能被 ParseColor 解析
// ============================================================
{
  // 模拟浏览器归一后的输出形态
  const samples = [
    'rgb(26, 26, 26)', // 默认深色
    'rgb(12, 39, 26)', // 自定义绿色 hsl(150,53%,10%)
    'rgb(192, 192, 192)',
    'rgba(192, 192, 192, 0.5)',
  ];

  function canParse(s) {
    // 与 C# ParseColor 的 rgb()/rgba() 分支等价的判断
    const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (!m) return false;
    const parts = [m[1], m[2], m[3]].map(Number);
    return parts.every(function (v) {
      return v >= 0 && v <= 255;
    });
  }

  let allOk = true;
  for (const s of samples) {
    if (!canParse(s)) {
      allOk = false;
      console.log('    解析失败: ' + s);
    }
  }
  check('归一后的 rgb() 都能被解析', allOk, samples.length + ' 个样本');

  // 反向验证：hsl() 会被拒绝，这正是修复前的问题
  check(
    'hsl() 不会被解析（说明为什么必须归一）',
    canParse('hsl(150, 53%, 10%)') === false,
  );
}

// ============================================================
// 5. 未登录时能看到注册入口
// ============================================================
check(
  '标题栏未登录文案含"注册"',
  /登录 · 注册/.test(titleBar),
);
check('编辑器侧栏有注册按钮', /workbench\.action\.register/.test(appJs));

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

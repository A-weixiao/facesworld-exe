// 应用与站点的会话/主题同步（Rust 外壳版）
//
// 原来这里针对 C# 外壳的 Program.cs / EditorServer.cs / AppTitleBar.cs 做契约断言；
// C# 实现已移除，改为对 Rust 宿主的同名行为做契约断言（与 tests/rust-contracts.mjs 互补）。
//
// 用法：node check-app-sync.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.resolve(__dirname, '..');
const RUST = path.join(HOST, 'src');
const WEB = path.join(__dirname, 'src', 'web');

const results = [];
function check(name, ok, detail) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

function readRust(name) {
  return fs.readFileSync(path.join(RUST, name), 'utf8');
}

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

const win = readRust('win.rs');
const mac = readRust('mac.rs');
const linux = readRust('linux.rs');
const bridge = readRust('bridge.rs');
const server = readRust('server.rs');
const titlebar = readRust('titlebar.rs');
const program = win + '\n' + mac + '\n' + linux + '\n' + bridge + '\n' + server;
const appJs = readEditorSources();

// ============================================================
// 1. 会话同步：宿主侧
// ============================================================
check('Rust 本地服务提供注入会话的入口', /pub fn set_session_cookies/.test(server));
check(
  'set_session_cookies 先清空再写入（登出后不沿用旧标识）',
  /fn set_session_cookies[\s\S]{0,200}jar\.clear\(\)/.test(server),
);
check('Windows 宿主实现了从维基窗口同步', /fn sync_session_to_editor/.test(win) && /cookie_manager\.GetCookies/.test(win));
check('Windows 宿主只同步站点域下的 Cookie', /ends_with\(&site_host\)/.test(win));
check('macOS 宿主同样同步站点域 Cookie', /fn sync_session_to_editor/.test(mac) && /ends_with\(&site_host\)/.test(mac));
check('Linux 宿主同样同步站点域 Cookie', /fn sync_session_to_editor/.test(linux) && /ends_with\(&site_host\)/.test(linux) && /cookies_for_url/.test(linux));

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
check('宿主实现了推送主题', /fn push_theme_to_editor/.test(win));
check('Linux 宿主实现了推送主题', /fn push_theme_to_editor/.test(linux) && /__fwApplyHostTheme/.test(linux));
check(
  '网页侧把颜色归一成 rgb()（关键：hsl 由浏览器归一）',
  /probeEl\.style\.color = raw/.test(program) &&
    /getComputedStyle\(probeEl\)\.color/.test(program),
);
check('宿主桥提供 __fwApplyHostTheme', /__fwApplyHostTheme/.test(appJs));
check(
  '编辑器主动索取主题（避免页面加载前推送丢失）',
  /fw:need-theme/.test(appJs) && /fw:need-theme/.test(program),
);
check('主题推送有去重（颜色没变不重复推）', /last_pushed_theme/.test(win));
check('Linux 主题推送有去重（颜色没变不重复推）', /last_pushed_theme/.test(linux));

// ---- 主题不再只依赖系统偏好 ----
check(
  '编辑器主题不再只读系统偏好',
  /__fwApplyHostTheme/.test(appJs) &&
    /requestTheme\(\)/.test(appJs),
);

// ============================================================
// 4. 逻辑验证：归一后的颜色必须能解析
// ============================================================
{
  const samples = [
    'rgb(26, 26, 26)',
    'rgb(12, 39, 26)',
    'rgb(192, 192, 192)',
    'rgba(192, 192, 192, 0.5)',
  ];

  function canParse(s) {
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
  check('hsl() 不会被解析（说明为什么必须归一）', canParse('hsl(150, 53%, 10%)') === false);
}

// ============================================================
// 5. 未登录时能看到注册入口
// ============================================================
check('Windows 标题栏未登录文案含"注册"', /登录 · 注册/.test(titlebar));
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

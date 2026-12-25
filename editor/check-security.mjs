// 桌面壳的安全与契约自检（Rust 外壳版）
//
// 这个脚本补的是"没有测试闭环"那个缺口。它检查的是**源码层面的契约**，
// 而不是运行时行为。原来针对 C# 外壳（Program.cs / EditorServer.cs 等），
// C# 实现已移除，改为对 Rust 外壳做同一条契约的断言。
//
// 跑法：node check-security.mjs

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

function readRust(name) {
  return fs.readFileSync(path.join(RUST, name), 'utf8');
}

const win = readRust('win.rs');
const mac = readRust('mac.rs');
const linux = readRust('linux.rs');
const bridge = readRust('bridge.rs');
const server = readRust('server.rs');
const packs = readRust('packs.rs');
const host = readRust('host.rs');

/** 去掉注释行，只留代码 —— 很多断言要区分"注释里提到"和"代码里用了"。 */
function codeOnly(src) {
  return src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

// ============================================================
// 1. 令牌不得进入 URL
// ============================================================

console.log('\n【令牌不外泄】\n');

{
  const winCode = codeOnly(win);
  const macCode = codeOnly(mac);
  const serverCode = codeOnly(server);

  check(
    '宿主不把 __fw_token 拼进 URL（Windows）',
    !/__fw_token=/.test(winCode),
    '应改为初始化脚本注入 sessionStorage',
  );
  check(
    '宿主不把 __fw_token 拼进 URL（macOS）',
    !/__fw_token=/.test(macCode),
  );
  check(
    '宿主用注入方式下发令牌',
    /wiki_bootstrap_script/.test(bridge) && /fw:hostToken/.test(bridge) && /fw:editorToken/.test(bridge),
  );
  check(
    'Windows 通过文档创建时注入脚本',
    /AddScriptToExecuteOnDocumentCreated/.test(win),
  );
  check(
    'macOS 通过初始化脚本注入',
    /with_initialization_script/.test(mac) && /wiki_bootstrap_script\(/.test(mac),
  );

  // 代理跳过 X-FW-Token，不转发给上游
  const skip = server.match(/let skip = \[[\s\S]{0,400}?\];/);
  check(
    '代理不转发 X-FW-Token 到上游',
    !!skip && /"x-fw-token"/.test(skip[0]),
    '转发出去会落到站点与 Cloudflare 日志',
  );

  check(
    '令牌校验仍接受查询参数（资源加载需要）',
    /query_param\(&req\.target, "__fw_token"\)/.test(server),
  );
}

// ============================================================
// 2. 外部链接：scheme 白名单
// ============================================================

console.log('\n【外部链接白名单】\n');

{
  const openExternal = host.slice(host.indexOf('pub fn open_external'));
  const body = codeOnly(openExternal.slice(0, openExternal.indexOf('\n}')));

  check(
    'open_external 校验 scheme',
    /starts_with\("http:\/\/"\)/.test(body) && /starts_with\("https:\/\/"\)/.test(body),
    '远程页面可用 ms-settings: / file: 调起系统组件',
  );
  check(
    '非 http(s) 的判断不是被短路掉的空条件',
    !/if\s*\(\s*(false|true)\s*&&/.test(body) && /if\s+!\(lower\.starts_with\("http:\/\/"\)/.test(body),
    '条件被 && false 短路时等同没有校验',
  );
  check(
    '非 http(s) 直接拒绝（return 而非继续）',
    /starts_with\("https:\/\/"\)\)\s*\{[\s\S]{0,200}return;/.test(body),
  );

  check(
    'NewWindowRequested 区分站内/站外',
    /add_NewWindowRequested[\s\S]{0,600}is_site_url/.test(win),
    '原先无条件 OpenExternal，站内链接也会被弹到系统浏览器',
  );

  check('存在 is_site_url 判定', /pub fn is_site_url/.test(bridge));

  check(
    'is_site_url 用后缀匹配而非 Contains',
    /ends_with\(&format!\("\."\)\)\.as_str\(\)|ends_with\(&format!\("\{\}\{\}", "\."/.test(bridge) ||
      /host\.ends_with/.test(bridge),
    'Contains 会把 facesworld.gn0.cc.evil.com 判成站内',
  );

  check(
    'macOS 的 open_external 同样校验 scheme',
    /fn open_external\(url: &str\)[\s\S]{0,300}starts_with\("http:\/\/"\) \|\| lower\.starts_with\("https:\/\/"\)/.test(mac),
  );

  check(
    'Linux 的 open_external 同样校验 scheme（xdg-open / gio 仅接单个 URL 参数）',
    /fn open_external\(url: &str\)[\s\S]{0,300}starts_with\("http:\/\/"\) \|\| lower\.starts_with\("https:\/\/"\)/.test(linux) &&
      /Command::new\(program\)\s*\.args\(&args\)/.test(linux),
  );
}

// ============================================================
// 3. 资源包下载：确认 + 来源限制
// ============================================================

console.log('\n【资源包下载】\n');

{
  check(
    '下载前要求确认（Windows / macOS）',
    /fn confirm_install_pack/.test(win) && /fn confirm_install_pack/.test(mac),
    '任意 zip 落进 resourcepacks 等于本地代码执行',
  );

  check(
    '确认框默认停在"否"（Windows MB_DEFBUTTON2）',
    /MB_YESNO \| MB_ICONWARNING \| MB_DEFBUTTON2/.test(win),
    '手滑点到下载时回车不该直接装上会执行代码的包',
  );

  check(
    'macOS 确认框默认按钮为取消（第二个按钮才安装）',
    /confirm_install_pack\(&name\)/.test(mac) && /NSAlertSecondButtonReturn/.test(mac),
  );

  check(
    '只接管本站来源',
    /!is_site_url\(&uri, &site_host\)/.test(win) && /!is_site_url\(&uri, &dl_site\)/.test(mac),
    '站外 zip 不该自动装进 resourcepacks',
  );

  check(
    '拒绝时保持不接管（交给浏览器正常下载）',
    /if !confirm_install_pack\(&name\) \{\s*return false;/.test(mac),
  );

  check(
    'Linux 同样要求确认、只接管本站来源、拒绝时返回 false',
    /fn confirm_install_pack/.test(linux) &&
      /!is_site_url\(&uri, &dl_site\)/.test(linux) &&
      /if !confirm_install_pack\(&name\) \{\s*return false;/.test(linux),
  );
  check(
    'Linux 确认框默认按钮为取消（GTK MessageDialog，第二个按钮才安装）',
    /dialog\.add_button\("取消", gtk::ResponseType::Cancel\);\s*dialog\.add_button\("安装", gtk::ResponseType::Accept\);\s*dialog\.set_default_response\(gtk::ResponseType::Cancel\);/.test(linux) &&
      /answer == gtk::ResponseType::Accept/.test(linux),
  );
  check(
    'Linux 下载完成回调重新扫描并通知编辑器',
    /with_download_completed_handler/.test(linux) && /__fwReloadPacks/.test(linux),
  );
}

// ============================================================
// 4. 关窗检查未保存
// ============================================================

console.log('\n【关窗保护】\n');

{
  check(
    '关窗时检查脏文件（Windows）',
    /fn check_dirty_before_close[\s\S]{0,400}DIRTY_COUNT_SCRIPT/.test(win),
  );

  check(
    '关窗时检查脏文件（macOS）',
    /fn check_dirty_before_close[\s\S]{0,400}DIRTY_COUNT_SCRIPT/.test(mac),
  );

  check(
    '确认框默认停在"否"（关窗，Windows）',
    /未保存的改动会丢失[\s\S]{0,600}MB_DEFBUTTON2/.test(win),
  );

  check(
    '确认框默认按钮为取消（关窗，macOS）',
    /fn confirm_close_with_unsaved[\s\S]{0,600}NSAlertSecondButtonReturn/.test(mac),
  );

  check(
    '关窗时检查脏文件（Linux）',
    /fn check_dirty_before_close[\s\S]{0,400}DIRTY_COUNT_SCRIPT/.test(linux) &&
      /__fwHostState/.test(linux),
  );
  check(
    '确认框默认按钮为取消（关窗，Linux）',
    /fn confirm_close_with_unsaved[\s\S]{0,700}gtk::ResponseType::Cancel/.test(linux),
  );
}

// ============================================================
// 5. 注释与实现一致性
// ============================================================

console.log('\n【注释与实现一致】\n');

{
  check(
    'bridge 注释与实际方案一致（令牌走 sessionStorage）',
    /sessionStorage\.setItem\('fw:hostToken'/.test(bridge) && /sessionStorage\.setItem\('fw:editorToken'/.test(bridge),
  );

  // 资源包：目录先于 zip 加载
  const dirFirst = packs.indexOf('fn load_from_directory') < packs.indexOf('fn load_from_zip');
  const reload = packs.slice(packs.indexOf('pub fn reload'), packs.indexOf('fn load_from_directory', packs.indexOf('pub fn reload')));
  check(
    '资源包加载顺序是目录先于 zip',
    /load_from_directory|load_from_zip/.test(reload) &&
      reload.indexOf('load_from_directory') < reload.indexOf('load_from_zip'),
  );
  check('packs.rs 有 load_from_directory / load_from_zip', dirFirst);
  check(
    '去重注释与实际顺序一致（成功优先、同 id 先到生效）',
    /成功的排前面|先目录/.test(packs),
  );
}

// ============================================================
// 6. 编辑器前端：内容指纹让重载真的生效
// ============================================================

console.log('\n【资源包重载】\n');

{
  const packsJs = fs.readFileSync(path.join(WEB, 'services', 'packs.js'), 'utf8');
  check('清单返回内容指纹 rev', /"rev":/ .test(server) || /rev/.test(server));
  check('前端把 rev 拼进资源 URL', /__rev=/.test(packsJs));
  check('LoadedPack 带 content_hash', /content_hash/.test(packs));
  check('目录形态按内容算指纹', /fn compute_content_hash/.test(packs) || /content_hash/.test(packs));
}

// ============================================================
// 7. 基础安全项（回归）
// ============================================================

console.log('\n【基础安全】\n');

{
  check(
    '只监听回环地址',
    /TcpListener::bind\("127\.0\.0\.1:0"\)/.test(server) || /TcpListener::bind\(\("127\.0\.0\.1", port\)\)/.test(server),
  );
  check('令牌用 CSPRNG 生成', /getrandom::getrandom/.test(server));
  check('令牌比较用固定时间算法', /constant_time_eq/.test(server));
  check('没有关闭 Web 安全', !/disable-web-security/i.test(win));
  check('Linux 不把令牌拼进 URL', !/__fw_token=/.test(codeOnly(linux)));
  check('Linux 通过初始化脚本注入令牌', /with_initialization_script\(editor_bootstrap_script/.test(linux) && /with_initialization_script\(bootstrap\)/.test(linux));
  check('Linux 只同步本站域 Cookie 且登出清空代理会话', /fn sync_session_to_editor[\s\S]{0,900}ends_with\(&site_host\)/.test(linux) && /fn site_logout[\s\S]{0,400}clear_session_cookies\(\)/.test(linux));
  check('Linux 单实例锁在启动本地服务之前获取', (() => { const run = linux.indexOf('pub(crate) fn run()'); const a = linux.indexOf('acquire_single_instance(&state_dir)', run); const b = linux.indexOf('ensure_server(&home_url, &packs, &state_dir)', run); return a > 0 && b > 0 && a < b; })());
  check('zip-slip 防护在位', /path_starts_with_ignore_case|normalize_path/.test(packs) && /压缩包内含非法路径/.test(packs));
  check(
    '预览 iframe 未开 allow-scripts',
    !/sandbox="[^"]*allow-scripts/.test(fs.readFileSync(path.join(WEB, 'workbench', 'shell.js'), 'utf8')),
  );
}

console.log('\n' + (failures === 0 ? '全部通过' : '失败 ' + failures + ' 项'));
process.exitCode = failures === 0 ? 0 : 1;

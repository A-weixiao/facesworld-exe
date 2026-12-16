// 桌面壳的安全与契约自检
//
// 这个脚本补的是"没有测试闭环"那个缺口。它检查的是**源码层面的契约**，
// 而不是运行时行为（那需要真机，见 check-app-layout.mjs 等）。
//
// 守的是这样几类问题：注释写着 A、代码做的是 B，而且不会编译报错、
// 只在真机上表现成安全问题或功能静默失效。
//
// 跑法：node check-security.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');
const WEB = path.join(__dirname, 'src', 'web');

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log((cond ? 'PASS' : 'FAIL').padEnd(5), name, detail || '');
}

function read(p) {
  return fs.readFileSync(p, 'utf8');
}

// 宿主源码按职责拆成了多个文件（Program.cs + ShellForm.*.cs + AppStyles.cs）。
// 这些断言守的是契约（谁读了什么、谁调用了什么），不是"某一行在哪个文件"，
// 所以把 src 下的 C# 源码拼起来匹配 —— 以后继续拆文件也不必再改这里。
function readHost() {
  return fs
    .readdirSync(SRC)
    .filter((f) => f.endsWith('.cs'))
    .sort()
    .map((f) => read(path.join(SRC, f)))
    .join('\n\n// ---- file boundary ----\n\n');
}

const program = readHost();
const server = read(path.join(SRC, 'EditorServer.cs'));
const packs = read(path.join(SRC, 'ResourcePacks.cs'));
const downloads = read(path.join(SRC, 'PackDownloads.cs'));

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
  // 令牌不能拼进任何 URL 字符串
  const programCode = codeOnly(program);
  const serverCode = codeOnly(server);

  check(
    'Program.cs 不再把 __fw_token 拼进 URL',
    !/__fw_token=/.test(programCode),
    '应改为 AddScriptToExecuteOnDocumentCreated 注入 sessionStorage',
  );

  check(
    'Program.cs 用注入方式下发令牌',
    /AddScriptToExecuteOnDocumentCreatedAsync/.test(program) &&
      /fw:hostToken/.test(program) &&
      /fw:editorToken/.test(program),
  );

  check(
    '代理不转发 X-FW-Token 到上游',
    // 必须精确匹配"跳过这条头"的语句本身。
    // 早先写成 /X-FW-Token[\s\S]{0,80}continue/ 会被注释里的字样误命中 ——
    // 变异测试（把这条语句改成 X-FW-Token-DISABLED）就没拦住。
    /if\s*\(\s*key\.Equals\("X-FW-Token",\s*StringComparison\.OrdinalIgnoreCase\)\s*\)\s*continue;/.test(
      serverCode,
    ),
    '转发出去会落到站点与 Cloudflare 日志',
  );

  // 查询参数通道仍要保留（<link>/<script> 无法设请求头），但要能确认
  check(
    'CheckToken 仍接受查询参数（资源加载需要）',
    /req\.QueryString\["__fw_token"\]/.test(server),
  );
}

// ============================================================
// 2. 外部链接：scheme 白名单
// ============================================================

console.log('\n【外部链接白名单】\n');

{
  const openExternal = program.slice(program.indexOf('private static void OpenExternal'));
  const body = openExternal.slice(0, openExternal.indexOf('\n    }'));

  // 只保留真正的条件判断行，排除注释与字符串。
  const bodyCode = codeOnly(body);

  check(
    'OpenExternal 校验 scheme',
    /Uri\.UriSchemeHttp/.test(bodyCode) && /Uri\.UriSchemeHttps/.test(bodyCode),
    '远程页面可用 ms-settings: / file: 调起系统组件',
  );

  // 必须是一个"真的会生效"的条件。
  // 早先只断言出现了 `!= UriSchemeHttp`，于是把条件改成 `if (false && ...)`
  // 也能过 —— 变异测试暴露了这个漏洞。
  check(
    '非 http(s) 的判断不是被短路掉的空条件',
    !/if\s*\(\s*(false|true)\s*&&/.test(bodyCode) &&
      /if\s*\(\s*uri\.Scheme\s*!=\s*Uri\.UriSchemeHttp/.test(bodyCode),
    '条件被 && false 短路时等同没有校验',
  );

  check(
    '非 http(s) 直接拒绝（return 而非继续）',
    /Scheme\s*!=\s*Uri\.UriSchemeHttp[\s\S]{0,300}return;/.test(bodyCode),
  );

  check(
    'NewWindowRequested 区分站内/站外',
    /NewWindowRequested[\s\S]{0,600}IsSiteUrl/.test(program),
    '原先无条件 OpenExternal，站内链接也会被弹到系统浏览器',
  );

  check('存在 IsSiteUrl 判定', /private bool IsSiteUrl/.test(program));

  check(
    'IsSiteUrl 用后缀匹配而非 Contains',
    /EndsWith\("\.\s*"\s*\+\s*siteHost/.test(program) ||
      /EndsWith\(\s*"\." \+/.test(program),
    'Contains 会把 facesworld.gn0.cc.evil.com 判成站内',
  );
}

// ============================================================
// 3. 资源包下载：确认 + 来源限制
// ============================================================

console.log('\n【资源包下载】\n');

{
  check(
    '下载前要求确认',
    /Func<string, bool> confirm|ConfirmInstallPack/.test(downloads + program),
    '任意 zip 落进 resourcepacks 等于本地代码执行',
  );

  check(
    '确认框默认停在"否"',
    /MessageBoxDefaultButton\.Button2/.test(program),
    '手滑点到下载时回车不该直接装上会执行代码的包',
  );

  check(
    '只接管本站来源',
    /IsSiteUrl\(uri, siteHost\)/.test(downloads),
    '站外 zip 不该自动装进 resourcepacks',
  );

  check(
    '拒绝时保持 e.Handled = false（交给浏览器正常下载）',
    /if\s*\(!confirm\(name\)\)\s*\{\s*return;/.test(downloads),
  );
}

// ============================================================
// 4. 关窗检查未保存
// ============================================================

console.log('\n【关窗保护】\n');

{
  check(
    'FormClosing 不再是空实现',
    /FormClosing \+= OnFormClosing/.test(program),
    '原先是 (_,_) => SaveWindowState()，没有任何未保存检查',
  );

  check(
    '关窗时检查脏文件',
    /dirtyCount/.test(program),
    '关标签和退出登录都有确认，唯独关整个应用没有',
  );

  check(
    '确认框默认停在"否"（关窗）',
    /未保存的改动会丢失[\s\S]{0,300}Button2/.test(program),
  );
}

// ============================================================
// 5. 注释与实现一致性
// ============================================================

console.log('\n【注释与实现一致】\n');

{
  // 令牌：注释说"不放 URL"，代码也真的不放了
  check(
    'EditorServer 注释与实际方案一致',
    !/InjectHostBootstrap/.test(server),
    '那个函数从未存在过，注释指向它会误导后续维护',
  );

  check(
    'EditorServer 注释指明注入到的存储键',
    /fw:hostToken/.test(server) && /fw:editorToken/.test(server),
  );

  // 资源包：注释说目录优先，代码也是目录先加载
  const dirFirst =
    packs.indexOf('LoadFromDirectory(dir, manifestPath)') < packs.indexOf('LoadFromZip(file)');
  check('资源包加载顺序是目录先于 zip', dirFirst);
  check(
    '去重注释与实际顺序一致',
    /目录优先/.test(packs),
    '原先注释成"zip 优先"，与代码相反',
  );

  // 下载：文件头注释描述的是新行为
  check(
    'PackDownloads 头部说明了为什么需要确认',
    /本地代码执行|执行代码/.test(downloads),
  );
}

// ============================================================
// 6. 编辑器前端：内容指纹让重载真的生效
// ============================================================

console.log('\n【资源包重载】\n');

{
  const packsJs = read(path.join(WEB, 'services', 'packs.js'));

  check(
    '清单返回内容指纹 rev',
    /rev = p\.ContentHash/.test(server),
    '没有指纹时改内容后重载会被判为"已插过"而跳过',
  );

  check(
    '前端把 rev 拼进资源 URL',
    /__rev=/.test(packsJs),
    '去重键是 URL，内容变了 URL 必须变',
  );

  const loadedPack = packs;
  check(
    'LoadedPack 带 ContentHash',
    /ContentHash/.test(loadedPack),
  );

  check(
    '目录形态按内容算指纹',
    /ComputeContentHash\(dir, manifest, manifestPath\)/.test(loadedPack),
  );
}

// ============================================================
// 7. 基础安全项（回归）
// ============================================================

console.log('\n【基础安全】\n');

{
  check(
    '只监听回环地址',
    /IPAddress\.Loopback|127\.0\.0\.1/.test(server) && !/IPAddress\.Any/.test(server),
  );

  check('令牌用 CSPRNG 生成', /RandomNumberGenerator\.GetBytes/.test(server));
  check('令牌比较用固定时间算法', /FixedTimeEquals/.test(server));

  check(
    '没有关闭 Web 安全',
    !/disable-web-security/i.test(program),
  );

  check(
    'zip-slip 防护在位',
    /Path\.GetFullPath\(target\)/.test(packs) && /StartsWith\(root/.test(packs),
  );

  check(
    '预览 iframe 未开 allow-scripts',
    !/sandbox="[^"]*allow-scripts/.test(read(path.join(WEB, 'workbench', 'shell.js'))),
  );
}

console.log('\n' + (failures === 0 ? '全部通过' : '失败 ' + failures + ' 项'));
process.exitCode = failures === 0 ? 0 : 1;

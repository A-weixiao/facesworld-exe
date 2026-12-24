// 编辑器构建脚本
//
// 产出物全部落在 src/dist/ 下，由 Rust 外壳（build.rs）作为内嵌资源加载：
//
//   src/dist/index.html     入口页
//   src/dist/app.js         编辑器主 bundle（Monaco + 全部界面逻辑）
//   src/dist/app.css        界面样式
//   src/dist/worker/*.js    三个 Web Worker（editor / html / css）
//
// 源码分层（esbuild 从 src/web/app.js 逐个 bundle 进去，无需在脚本里列举）：
//
//   src/web/core/          事件、可释放对象、服务容器
//   src/web/platform/      命令、快捷键、通知、存储
//   src/web/services/      账号、文档、主题、资源包、工作台、宿主桥
//   src/web/workbench/     视图与装配
//   src/web/app.js         入口：只负责启动
//
// 为什么把 Monaco 打进 app.js 而不是从 CDN 拉：
//   应用要能离线打开，不能依赖用户网络。整包 4 MB 出头，桌面应用完全
//   承受得起，换来的是断网也能改稿。
//
// 为什么要单独打 Worker：
//   Monaco 的语言服务（HTML/CSS 的语法校验、折叠、格式化）跑在 Worker 里。
//   不打包 Worker 就没有错误提示，退化成纯文本高亮。
//
// 为什么 Worker 用 iife 而不是 esm：
//   module worker 对 MIME 与同源要求更严，在自定义资源响应下容易静默失败。
//   iife + classic worker 最稳。

import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, 'src');
const WEB = path.join(SRC, 'web');
const OUT = path.join(SRC, 'dist');

const MONACO = path.join(__dirname, 'node_modules', 'monaco-editor', 'esm');

const watch = process.argv.includes('--watch');

// ============================================================
// 静态文件
// ============================================================

// 自测用的调试句柄。正式构建关掉，避免把内部状态挂到 window 上。
const DEV_HOOKS = process.argv.includes('--selfcheck');

function copyStatic() {
  fs.mkdirSync(OUT, { recursive: true });
  // 只复制界面样式。app.css 由 esbuild 从 Monaco 的 ESM 里抽出来，
  // 覆盖掉它就是覆盖编辑器内核样式（图标字体、控件布局全丢）。
  fs.copyFileSync(path.join(WEB, 'index.html'), path.join(OUT, 'index.html'));
  fs.copyFileSync(path.join(WEB, 'ui.css'), path.join(OUT, 'ui.css'));
}

// ============================================================
// esbuild 配置
// ============================================================

const common = {
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome110'],
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'error',
  define: {
    __FW_DEV_HOOKS__: DEV_HOOKS ? 'true' : 'false',
  },
};

const appOptions = Object.assign({}, common, {
  entryPoints: [path.join(WEB, 'app.js')],
  outfile: path.join(OUT, 'app.js'),
  loader: {
    '.ttf': 'file',
    '.woff': 'file',
    '.woff2': 'file',
    '.svg': 'file',
    '.png': 'file',
  },
  assetNames: 'assets/[name]-[hash]',
});

// monaco-editor 的 ESM 里 import 了 css，esbuild 会把它抽成同名 .css 文件。
// 这些是编辑器内核样式（codicon 图标字体等），必须一并加载，
// 否则折叠箭头、提示框图标会变成方框。
const workers = [
  { name: 'editor', entry: path.join(MONACO, 'vs/editor/editor.worker.js') },
  { name: 'html', entry: path.join(MONACO, 'vs/language/html/html.worker.js') },
  { name: 'css', entry: path.join(MONACO, 'vs/language/css/css.worker.js') },
];

// codicon 是 Monaco 的图标字体（折叠箭头、提示框图标等），以 .ttf 形式被
// CSS 引用。用 file loader 让它单独落盘，再由 CSS 里的相对路径引用。
const assetLoader = {
  '.ttf': 'file',
  '.woff': 'file',
  '.woff2': 'file',
  '.svg': 'file',
  '.png': 'file',
};

function workerOptions(entry, outfile) {
  return Object.assign({}, common, {
    entryPoints: [entry],
    outfile,
    loader: assetLoader,
    // 已实测：压缩后的 Worker 功能正常（格式化与校验走的是同一套 RPC），
    // 所以这里保持压缩。曾怀疑压缩破坏了 Worker 协议，实际不是。
    minify: !watch,
  });
}

// ============================================================
// 执行
// ============================================================

function reportSizes() {
  const rows = [];
  const walk = (dir, prefix) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, prefix + ent.name + '/');
      else rows.push([prefix + ent.name, fs.statSync(full).size]);
    }
  };
  walk(OUT, '');

  let total = 0;
  for (const [name, size] of rows.sort((a, b) => b[1] - a[1])) {
    total += size;
    console.log('  ' + (size / 1024).toFixed(0).padStart(7) + ' KB  ' + name);
  }
  console.log('  ' + (total / 1024 / 1024).toFixed(2).padStart(7) + ' MB  总计');
}

async function buildAll() {
  const t0 = Date.now();
  copyStatic();

  const jobs = [esbuild.build(appOptions)];
  for (const w of workers) {
    jobs.push(esbuild.build(workerOptions(w.entry, path.join(OUT, 'worker', w.name + '.js'))));
  }
  await Promise.all(jobs);

  reportSizes();
  console.log(`构建完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

if (watch) {
  copyStatic();
  const ctxs = [esbuild.context(appOptions)];
  for (const w of workers) {
    ctxs.push(esbuild.context(workerOptions(w.entry, path.join(OUT, 'worker', w.name + '.js'))));
  }
  const resolved = await Promise.all(ctxs);
  await Promise.all(resolved.map((c) => c.watch()));

  // 静态文件（index.html / ui.css）不经过 esbuild，watch 模式下单独盯。
  // 原先这两个文件改了要手动复制到 dist，容易忘记——于是自测跑的是旧样式。
  for (const name of ['index.html', 'ui.css']) {
    const srcPath = path.join(WEB, name);
    fs.watchFile(srcPath, { interval: 300 }, function () {
      try {
        fs.copyFileSync(srcPath, path.join(OUT, name));
        console.log('已更新 dist/' + name);
      } catch (e) {
        console.warn('复制 ' + name + ' 失败:', e.message);
      }
    });
  }

  console.log('监听中（src/web/** 与 index.html / ui.css 都会自动重建）…');
} else {
  await buildAll();
}

// 图标构建：从 logo.svg 生成各处需要的格式
//
// 为什么需要这一步，而不是到处直接引 .svg：
//
//   Windows exe 图标   只认 .ico（系统在资源管理器里读的是这个格式）
//   VS Code 扩展       Marketplace 只接受 .png，且要求 128×128
//   网站 favicon       浏览器支持 SVG，但也需要 .ico 兜底老环境
//
// 所以 logo.svg 是**唯一源文件**，其余格式都由它生成。
// 改了图标只改 logo.svg，跑一次这个脚本即可。
//
// 用法：
//   node build-icons.mjs            只补缺失/过期的
//   node build-icons.mjs --force    全部重生成
//
// 依赖 sharp（SVG 光栅化）+ 手写 ICO 容器（sharp 不直接输出 .ico）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 三个仓库是**平级**的兄弟目录：
//
//   E:\GitHub\
//     ├── facesworld-pc\editor\   ← 本脚本
//     ├── facesworld\
//     └── facesworld-editor\
//
// 所以从 editor/ 往上两级就是这三个仓库的共同父目录。
// 图标源文件放在本仓库的 editor/assets/ 下（随版本控制），
// 不要放在父目录 —— 那不是仓库，文件既不会被提交也不会随包分发。
const WORKSPACE = path.resolve(__dirname, '..', '..');

const SOURCE = path.join(__dirname, 'assets', 'logo.svg');

const force = process.argv.includes('--force');

// ============================================================
// 目标产出
// ============================================================

/**
 * 每项：
 *   dest 输出路径
 *   size 边长（正方形）
 *   kind 'png' | 'ico'
 *   icoSizes 仅 ico：容器里要打包哪几个尺寸
 */
const TARGETS = [
  // ---- 应用 ----
  // exe 图标：Windows 会在不同位置用不同尺寸，多尺寸能避免模糊
  {
    dest: path.join(__dirname, '..', 'src', 'appicon.ico'),
    kind: 'ico',
    icoSizes: [16, 24, 32, 48, 64, 128, 256],
  },

  // Linux 桌面图标：hicolor 主题的 PNG 尺寸阶梯（16..512），由 scripts/bundle-linux.sh 安装到
  // <prefix>/share/icons/hicolor/<size>x<size>/apps/cc.gn0.facesworld.png 与桌面入口引用。
  ...[16, 24, 32, 48, 64, 128, 256, 512].map(function (size) {
    return {
      dest: path.join(__dirname, '..', 'src', 'icons', 'hicolor', size + 'x' + size, 'apps', 'cc.gn0.facesworld.png'),
      kind: 'png',
      size: size,
    };
  }),

  // ---- Android ----
  //
  // Android 不接受 SVG 作为启动图标（Resources 系统只认位图），
  // 所以这里必须生成各密度位图。五种密度对应：
  //   mdpi 48 / hdpi 72 / xhdpi 96 / xxhdpi 144 / xxxhdpi 192
  //
  // ic_launcher_round 用同一张图：圆形遮罩由系统在运行时套上，
  // 我们不需要预先画一个圆。
  ...['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'].map(function (density) {
    const size = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 }[density];
    const dir = path.join(
      WORKSPACE,
      'facesworld-android',
      'app',
      'src',
      'main',
      'res',
      'mipmap-' + density,
    );
    return [
      { dest: path.join(dir, 'ic_launcher.png'), kind: 'png', size: size },
      { dest: path.join(dir, 'ic_launcher_round.png'), kind: 'png', size: size },
    ];
  }).flat(),

  // 自适应图标（API 26+）：前景透明、背景纯色，由系统组合
  //
  // 前景图要留出安全边距：系统会裁掉外圈约 18%，
  // 图形必须落在中间 66% 的"安全区"里，否则会被切掉边角。
  {
    dest: path.join(
      WORKSPACE,
      'facesworld-android',
      'app',
      'src',
      'main',
      'res',
      'drawable',
      'ic_launcher_foreground.png',
    ),
    kind: 'png-inset',
    size: 432,
    insetRatio: 0.34,
  },

  // ---- VS Code 扩展 ----
  // Marketplace 要求 128×128 PNG
  {
    dest: path.join(WORKSPACE, 'facesworld-editor', 'icon.png'),
    kind: 'png',
    size: 128,
  },

  // ---- 网站 ----
  //
  // 网站主要用 **SVG favicon**（见 facesworld/functions/_lib/meta.js），
  // 下面这些 PNG 只保留"平台强制要求"的几处：
  //
  //   favicon.svg        主图标，纯矢量，所有现代浏览器
  //   apple-touch-icon   iOS"添加到主屏幕"只认 PNG（180×180）
  //   android-chrome-*   PWA manifest 的图标，Android 不认 SVG
  //
  // 不再生成 favicon-16/32.png 与 favicon.ico —— 现代浏览器都支持
  // SVG favicon，多备一套只会让"改了图标没生效"更难查（哪份是生效的？）。
  { dest: path.join(WORKSPACE, 'facesworld', 'favicon.svg'), kind: 'copy' },

  // iOS 主屏幕图标：平台强制，必须 PNG
  { dest: path.join(WORKSPACE, 'facesworld', 'apple-touch-icon.png'), kind: 'png', size: 180 },

  // PWA manifest 图标：Android 强制，必须 PNG
  { dest: path.join(WORKSPACE, 'facesworld', 'android-chrome-192x192.png'), kind: 'png', size: 192 },
  { dest: path.join(WORKSPACE, 'facesworld', 'android-chrome-512x512.png'), kind: 'png', size: 512 },

  // 旧版 favicon 已不再引用。若文件还在，删掉以免混淆。
  { dest: path.join(WORKSPACE, 'facesworld', 'favicon.ico'), kind: 'delete' },
  { dest: path.join(WORKSPACE, 'facesworld', 'favicon-16x16.png'), kind: 'delete' },
  { dest: path.join(WORKSPACE, 'facesworld', 'favicon-32x32.png'), kind: 'delete' },
];

// ============================================================
// ICO 容器
// ============================================================

/**
 * 把若干张 PNG 打包成 .ico。
 *
 * ICO 格式本身很简单：6 字节头 + 每张图 16 字节目录项 + 图像数据。
 * 现代 Windows 支持目录项里直接放 PNG 数据（而不是老的 BMP），
 * 这样带 alpha 通道的小图标不会糊。
 *
 * 结构：
 *   0-1   reserved (0)
 *   2-3   type (1 = icon)
 *   4-5   count
 *   然后每个图像一个 16 字节目录项：
 *     宽(1) 高(1) 调色板(1) 保留(1) 平面(2) 位深(2) 数据长度(4) 数据偏移(4)
 *     宽高为 256 时写 0
 */
function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(count, 4);

  const dirSize = 16 * count;
  let offset = 6 + dirSize;

  const dirEntries = [];
  for (const item of pngBuffers) {
    const entry = Buffer.alloc(16);
    // 256 用 0 表示（1 字节存不下 256）
    entry.writeUInt8(item.size >= 256 ? 0 : item.size, 0);
    entry.writeUInt8(item.size >= 256 ? 0 : item.size, 1);
    entry.writeUInt8(0, 2); // 调色板颜色数
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(item.buffer.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += item.buffer.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffers.map((i) => i.buffer)]);
}

// ============================================================
// 执行
// ============================================================

function needsBuild(dest) {
  if (force) return true;
  if (!fs.existsSync(dest)) return true;

  const srcTime = fs.statSync(SOURCE).mtimeMs;
  const destTime = fs.statSync(dest).mtimeMs;
  return srcTime > destTime;
}

async function renderPng(svg, size) {
  return await sharp(svg, { density: 384 })
    .resize(size, size, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/**
 * 渲染一张"带内缩"的图：图形占中间，四周留透明。
 *
 * 用于 Android 自适应图标的前景层。系统会把图裁成圆形/圆角方形，
 * 并吃掉外圈约 18%；图形必须落在中间约 66% 的安全区内。
 *
 * 这里用 insetRatio 表示每边留白的比例（0.34 → 图形占中间 32% 宽）。
 * 之所以留这么多：图标本身是"=|"笑脸，线条细，贴边会被裁得只剩一部分。
 */
async function renderPngInset(svg, size, insetRatio) {
  const inner = Math.max(1, Math.round(size * (1 - insetRatio * 2)));
  const icon = await sharp(svg, { density: 384 })
    .resize(inner, inner, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();

  const offset = Math.round((size - inner) / 2);
  return await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: icon, left: offset, top: offset }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function main() {
  if (!fs.existsSync(SOURCE)) {
    console.error('找不到源文件：' + SOURCE);
    process.exit(1);
  }

  const svg = fs.readFileSync(SOURCE);
  console.log('源：' + SOURCE + '（' + svg.length + ' 字节）\n');

  let built = 0;
  let skipped = 0;

  for (const t of TARGETS) {
    if (!needsBuild(t.dest)) {
      skipped++;
      continue;
    }

    fs.mkdirSync(path.dirname(t.dest), { recursive: true });

    if (t.kind === 'png') {
      const buf = await renderPng(svg, t.size);
      fs.writeFileSync(t.dest, buf);
      console.log('  PNG ' + t.size + '×' + t.size + '  ' + rel(t.dest) + '  ' + kb(buf));
    } else if (t.kind === 'png-inset') {
      const buf = await renderPngInset(svg, t.size, t.insetRatio || 0.3);
      fs.writeFileSync(t.dest, buf);
      console.log(
        '  PNG ' + t.size + '×' + t.size + ' 内缩  ' + rel(t.dest) + '  ' + kb(buf),
      );
    } else if (t.kind === 'copy') {
      fs.copyFileSync(SOURCE, t.dest);
      console.log('  SVG (复制)       ' + rel(t.dest) + '  ' + kb(svg));
    } else if (t.kind === 'delete') {
      // 清理不再引用的旧格式。留着的坏处是：以后改图标时，
      // 浏览器可能仍然请求并显示这份旧文件，看起来像"改了没生效"。
      if (fs.existsSync(t.dest)) {
        fs.unlinkSync(t.dest);
        console.log('  已删除旧格式      ' + rel(t.dest));
        built++;
      }
      continue;
    } else {
      const items = [];
      for (const s of t.icoSizes) {
        items.push({ size: s, buffer: await renderPng(svg, s) });
      }
      const ico = buildIco(items);
      fs.writeFileSync(t.dest, ico);
      console.log(
        '  ICO [' + t.icoSizes.join(',') + ']  ' + rel(t.dest) + '  ' + kb(ico),
      );
    }
    built++;
  }

  console.log('\n生成 ' + built + ' 个，跳过 ' + skipped + ' 个（源未变）');

  if (built > 0) {
    console.log(
      '\n注意：窗口图标是编译期嵌入的（include_bytes!），换图标后要重新 cargo build --release。',
    );
  }
}

function rel(p) {
  return path.relative(WORKSPACE, p).replace(/\\/g, '/');
}

function kb(buf) {
  return (buf.length / 1024).toFixed(1) + ' KB';
}

main().catch(function (e) {
  console.error('生成失败：' + (e && e.message));
  process.exit(1);
});

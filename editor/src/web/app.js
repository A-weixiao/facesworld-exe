// Face's World 编辑器 —— 入口
//
// 布局参考 VS Code：
//
//   ┌────┬────────────┬──────────────────────────────┐
//   │活动│  侧栏       │  标签页                       │
//   │栏  │  文件树     ├──────────────────────────────┤
//   │    │             │  编辑区                       │
//   │    │             ├──────────────────────────────┤
//   │    │             │  状态栏                       │
//   └────┴────────────┴──────────────────────────────┘
//
// ── 架构（参照 VS Code 的分层） ─────────────────────────────
//
//   core/          基础设施：事件、可释放对象、服务容器
//   platform/      平台能力：命令、快捷键、通知、存储
//   services/      业务服务：账号、文档、主题、资源包、工作台状态、宿主桥
//   workbench/     视图与装配：标签栏、侧栏、状态栏、预览、命令面板
//
// 依赖方向严格单向：workbench → services → platform → core。
// 反向依赖一律通过事件（core/event.js）解开。
//
// ── 为什么不用 VS Code 的源码 ─────────────────────────────
//
// VS Code 的 workbench 与文件系统、扩展宿主、Electron 深度耦合，剥出来比
// 重新写一遍更贵。这里只取它"好用"的部分——Monaco 编辑器内核、分层方式、
// 命令与快捷键的抽象、命令面板——其余按本站的实际需求实现。

import { startWorkbench } from './workbench/workbench.js';

startWorkbench().catch(function (e) {
  console.error('[editor] 启动失败', e);
  document.body.innerHTML =
    '<div style="padding:40px;font-family:sans-serif;color:#c0c0c0;background:#141414;height:100vh">' +
    '<h2>编辑器启动失败</h2><pre style="white-space:pre-wrap">' +
    String(e && e.stack ? e.stack : e) +
    '</pre></div>';
});

// 编辑器侧脚本示例
//
// 包里的 JS 与编辑器自身的脚本权限相同——能读 DOM、能发请求。
// 所以资源包只能装信任来源的，这一点在下载站的发布规范里也要写明。
//
// 这一段做两件小事，用来证明脚本真的被加载并执行了：
//   1. 给 <html> 加一个标记类，方便 CSS 定向
//   2. 在控制台留一行，便于排查"为什么没生效"

(function () {
  'use strict';

  // 脚本可能被多个页面重复加载（SPA 切换），加个幂等标记
  if (window.__fwPackMonoLoaded) return;
  window.__fwPackMonoLoaded = true;

  const html = document.documentElement;
  html.classList.add('fw-pack-mono');

  // 暴露一点状态，供"资源包"面板与调试读取
  window.fwPackMono = {
    id: 'sample-mono',
    loadedAt: Date.now(),
  };

  console.info('[pack:sample-mono] 编辑器脚本已加载');
})();

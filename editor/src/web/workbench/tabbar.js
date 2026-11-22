// 视图：标签栏
//
// 从 app.js 的 renderTabs() 搬过来，改动：
//   · 订阅 WorkbenchService 的事件，而不是由调用方"记得重绘"
//   · 关闭动作走命令，不再就地调 closeTab
//   · 监听器统一进 DisposableStore，重绘时整批释放
//
// 重绘策略仍是"清空重画"：标签数量是个位数，逐个 diff 的复杂度不划算。
// 关键是重画前把旧节点的监听释放掉，否则开几十个标签后会积一堆死监听。

import { DisposableStore, on } from '../core/lifecycle.js';
import { el, clear } from './dom.js';
import { IWorkbenchService } from '../services/workbench.js';
import { ICommandService } from '../platform/commands.js';

export class TabBarView {
  constructor(host, services) {
    this._host = host;
    this._services = services;
    this._store = new DisposableStore();
    this._rowStore = null;

    const workbench = services.get(IWorkbenchService);
    this._workbench = workbench;

    this._store.add(
      workbench.onDidChangeTabs(() => {
        this.render();
      }),
    );

    this.render();
  }

  render() {
    const workbench = this._workbench;
    const host = clear(this._host);

    // 上一批标签节点的监听在这里统一释放
    if (this._rowStore) this._rowStore.dispose();
    this._rowStore = new DisposableStore();
    const rowStore = this._rowStore;

    for (const tab of workbench.tabs) {
      const node = el('div', 'tab' + (tab.path === workbench.activePath ? ' active' : ''));
      node.title = tab.path;
      // 自测脚本靠 data-path 定位标签（原先靠序号，脆弱）
      node.setAttribute('data-path', tab.path);

      node.appendChild(el('span', 'tab-kind', workbench.iconFor(tab)));
      node.appendChild(el('span', 'tab-label', tab.virtual ? tab.path : tab.label));

      if (tab.dirty) {
        node.appendChild(el('span', 'tab-dirty', '●'));
      }

      const close = el('button', 'tab-close', '✕', { type: 'button', title: '关闭' });
      rowStore.add(
        on(close, 'click', (e) => {
          e.stopPropagation();
          this._services
            .get(ICommandService)
            .executeCommand('workbench.action.closeTab', tab.path)
            .catch((err) => console.error('[tabs] 关闭失败', err));
        }),
      );
      node.appendChild(close);

      rowStore.add(
        on(node, 'click', () => {
          this._services
            .get(ICommandService)
            .executeCommand('workbench.action.activateTab', tab.path)
            .catch((err) => console.error('[tabs] 切换失败', err));
        }),
      );

      // 中键关闭
      rowStore.add(
        on(node, 'auxclick', (e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          this._services
            .get(ICommandService)
            .executeCommand('workbench.action.closeTab', tab.path)
            .catch((err) => console.error('[tabs] 关闭失败', err));
        }),
      );

      host.appendChild(node);
    }
  }

  dispose() {
    if (this._rowStore) this._rowStore.dispose();
    this._store.dispose();
  }
}

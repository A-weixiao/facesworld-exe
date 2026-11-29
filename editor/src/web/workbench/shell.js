// 视图：预览面板 + 欢迎页 + 活动栏
//
// 这三个都够小，放一个文件里。它们共同点是"跟着别处的状态走"：
//   · 预览跟着活动标签与编辑器内容
//   · 欢迎页跟着有没有打开的标签
//   · 活动栏跟着当前侧栏视图
//
// 改造前这三者的显隐由调用它们的函数顺手设置（openTab 里 hideWelcome，
// closeTab 里 showWelcome），漏一处就是"关了最后一个标签但欢迎页没回来"。

import { DisposableStore, on } from '../core/lifecycle.js';
import { el, clear } from './dom.js';
import { IWorkbenchService } from '../services/workbench.js';
import { IAuthService } from '../services/auth.js';
import { ICommandService } from '../platform/commands.js';

/**
 * 活动栏里的按钮定义。加一个入口只需往这里加一行。
 *
 * 注意这里**没有**登录 / 退出按钮。
 *
 * 原先活动栏底部有个 ◑ 图标，点一下已登录时退出、未登录时登录 —— 一个
 * 按钮两种语义，还没有文字说明，用户看不出它是干什么的（反馈里"左下角
 * 莫名有一个退出登录"说的就是它）。
 *
 * 现在账号相关操作统一放在状态栏右侧的账号卡片上：未登录显示「登录」、
 * 已登录显示头像+用户名（点头像进个人主页）。退出登录不再独占一个
 * 图标，而是收进命令面板（Ctrl+Shift+P）——那本来就是低频操作。
 */
export const ACTIVITY_ITEMS = [
  { view: 'files', icon: '▤', title: '资源管理器（Ctrl+O）' },
  { view: 'components', icon: '◧', title: '组件库（Ctrl+Alt+C）' },
  { view: 'history', icon: '◷', title: '历史版本' },
  { view: 'packs', icon: '◈', title: '资源包' },
  { action: 'newDraft', icon: '＋', title: '新建草稿' },
  { action: 'refresh', icon: '⟳', title: '刷新列表' },
];

export class ActivityBarView {
  constructor(host, services, onSelectView) {
    this._host = host;
    this._services = services;
    this._onSelectView = onSelectView;
    this._store = new DisposableStore();
    this._current = 'files';

    this._build();
  }

  _build() {
    const host = clear(this._host);

    for (const item of ACTIVITY_ITEMS) {
      if (item.gap) {
        host.appendChild(el('div', 'actbar-gap'));
        continue;
      }

      const btn = el('button', 'actbar-btn', null, { type: 'button', title: item.title });
      btn.appendChild(el('span', 'act-icon', item.icon));

      if (item.view) {
        btn.setAttribute('data-view', item.view);
        this._store.add(
          on(btn, 'click', () => this._onSelectView(item.view)),
        );
      } else {
        btn.setAttribute('data-action', item.action);
        this._store.add(on(btn, 'click', () => this._runAction(item.action)));
      }

      host.appendChild(btn);
    }

    this.setActive(this._current);
  }

  setActive(view) {
    this._current = view;
    this._host.querySelectorAll('.actbar-btn[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === view);
    });
  }

  _runAction(action) {
    const commands = this._services.get(ICommandService);

    // 账号相关不再走活动栏（见 ACTIVITY_ITEMS 上的说明），
    // 这里只保留与文件/数据有关的动作。
    let id = '';
    if (action === 'newDraft') id = 'workbench.action.newDraft';
    else if (action === 'refresh') id = 'workbench.action.refreshFiles';

    if (!id) return;
    commands.executeCommand(id).catch((e) => console.error('[actbar] 命令失败', id, e));
  }

  dispose() {
    this._store.dispose();
  }
}

/**
 * 欢迎页。
 *
 * 只在"一个标签都没开"时出现。原先的 showWelcome / hideWelcome 由各个
 * 调用点在恰当时机手动调，容易漏；现在订阅标签集合，自然跟着走。
 */
export class WelcomeView {
  constructor(dom, services) {
    this._dom = dom;
    this._services = services;
    this._store = new DisposableStore();

    const workbench = services.get(IWorkbenchService);
    this._store.add(
      workbench.onDidChangeTabs(() => this._update()),
    );

    const auth = services.get(IAuthService);
    this._store.add(auth.onDidChangeUser(() => this._updateButton()));

    this._updateButton();
    this._update();
  }

  _update() {
    const workbench = this._services.get(IWorkbenchService);
    const shouldShow = workbench.tabs.length === 0;

    this._dom.welcome.hidden = !shouldShow;
    if (shouldShow) {
      this._dom.editorHost.classList.add('has-welcome');
    } else {
      this._dom.editorHost.classList.remove('has-welcome');
    }
  }

  _updateButton() {
    const auth = this._services.get(IAuthService);
    const btn = this._dom.welcomeLogin;
    if (btn) btn.textContent = auth.isLoggedIn ? '开始' : '登录 / 注册';
  }

  dispose() {
    this._store.dispose();
  }
}

/**
 * 预览面板。
 *
 * 预览用编辑器里的完整 HTML 直接渲染。页面里的绝对路径（/css/common.css
 * 等）由外壳的代理转发到线上站点，所以预览效果与真实部署基本一致。
 * sandbox 属性只为防止脚本拿到父窗口——那是编辑器本体。
 */
export class PreviewView {
  constructor(dom, services, getEditor) {
    this._dom = dom;
    this._services = services;
    this._getEditor = getEditor;
    this._store = new DisposableStore();
    this._open = false;

    this._store.add(
      on(dom.previewBar.querySelector('#btnPreviewClose') || dom.previewClose, 'click', () =>
        this.hide(),
      ),
    );

    const workbench = services.get(IWorkbenchService);
    this._store.add(
      workbench.onDidChangeTabs(() => {
        if (this._open) this.refresh();
      }),
    );
  }

  get isOpen() {
    return this._open;
  }

  toggle() {
    if (this._open) this.hide();
    else this.show();
  }

  show() {
    const workbench = this._services.get(IWorkbenchService);
    if (!workbench.activeTab) {
      this._services.get(ICommandService); // 只为确认服务可用
      return false;
    }
    this._open = true;
    this._dom.preview.hidden = false;
    this.refresh();
    return true;
  }

  hide() {
    this._open = false;
    this._dom.preview.hidden = true;
  }

  refresh() {
    const workbench = this._services.get(IWorkbenchService);
    const tab = workbench.activeTab;
    if (!tab) return;

    const editor = this._getEditor();
    const text = editor ? editor.getValue() : '';
    this._dom.previewFrame.srcdoc = text;

    const label = this._dom.previewBar.querySelector('.preview-path');
    if (label) label.textContent = tab.path;
  }

  dispose() {
    this._store.dispose();
  }
}

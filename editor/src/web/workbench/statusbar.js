// 视图：状态栏
//
// 左：当前文件路径 / 可编辑状态 / 骨架锁定行数
// 右：保存入口 / 账号卡片
//
// 改造前 renderStatus() 每次全量重画，包括账号卡片——于是每次保存、
// 每次切标签都重建一次 <img>，头像闪一下。现在账号卡片是独立的子视图，
// 只在用户变化时重画。

import { DisposableStore, on, timeout } from '../core/lifecycle.js';
import { el, clear } from './dom.js';
import { IAuthService } from '../services/auth.js';
import { IWorkbenchService } from '../services/workbench.js';
import { ICommandService } from '../platform/commands.js';

export class StatusBarView {
  constructor(dom, services) {
    this._dom = dom;
    this._services = services;
    this._store = new DisposableStore();
    this._editor = null;
    this._flashTimer = null;

    const workbench = services.get(IWorkbenchService);
    const auth = services.get(IAuthService);

    this._store.add(workbench.onDidChangeTabs(() => this.render()));
    this._store.add(auth.onDidChangeUser(() => this.render()));

    this.render();
  }

  /** 编辑器就绪后注入：状态栏要读骨架锁定行数。 */
  attachEditor(editor) {
    this._editor = editor;
    this.render();
  }

  render() {
    const workbench = this._services.get(IWorkbenchService);
    const tab = workbench.activeTab;

    const left = clear(this._dom.statusLeft);
    const right = clear(this._dom.statusRight);

    if (tab) {
      left.appendChild(this._item(tab.path, 'path'));
      left.appendChild(this._item(tab.kind === 'readonly' ? '只读' : '可编辑', 'mode'));

      if (this._editor && tab.kind !== 'readonly') {
        const locked = this._editor.getLockedCount();
        if (locked) {
          const item = this._item('骨架 ' + locked, 'lock');
          item.title = '这些行由站点模板定义，已锁定';
          left.appendChild(item);
        }
      }
    } else {
      left.appendChild(this._item('就绪', ''));
    }

    // 右侧：保存入口
    const save = this._item('保存 Ctrl+S', 'clickable');
    this._store.add(
      on(save, 'click', () => {
        this._services
          .get(ICommandService)
          .executeCommand('workbench.action.files.save')
          .catch((e) => console.error('[status] 保存失败', e));
      }),
    );
    right.appendChild(save);

    // 右侧：账号卡片（独立渲染，避免头像闪）
    right.appendChild(new AccountChip(this._services).render());
  }

  _item(text, cls) {
    return el('span', 'status-item' + (cls ? ' ' + cls : ''), text);
  }

  /** 短暂提示（保存中 / 已保存）。不重画整条状态栏。 */
  flash(text) {
    const host = this._dom.statusLeft;
    if (!host) return;

    const existing = host.querySelector('.status-flash');
    const span = existing || this._item(text, 'flash');
    span.textContent = text;

    if (!existing) host.appendChild(span);

    if (this._flashTimer) this._flashTimer.dispose();
    this._flashTimer = timeout(function () {
      span.remove();
    }, 2600);
  }

  dispose() {
    if (this._flashTimer) this._flashTimer.dispose();
    this._store.dispose();
  }
}

/**
 * 账号卡片。
 *
 * 与站点的 .acc-user 同构：圆角、1px 边框、底色比状态栏亮一档、
 * 头像圆形、名字在右。已登录显示头像+用户名并可点进个人主页，
 * 未登录显示「登录」。
 */
class AccountChip {
  constructor(services) {
    this._services = services;
  }

  render() {
    const auth = this._services.get(IAuthService);
    const user = auth.user;

    const chip = el('button', 'account-chip' + (user ? '' : ' guest'), null, {
      type: 'button',
    });

    if (user) {
      const av = el('span', 'account-chip-avatar');
      if (user.avatar_url) {
        const img = el('img', null, null, { alt: '' });
        img.src = user.avatar_url;
        av.appendChild(img);
      } else {
        av.textContent = String(user.username || '?').charAt(0).toUpperCase();
      }
      chip.appendChild(av);
      chip.appendChild(el('span', 'account-chip-name', user.username));
      chip.title = '打开个人主页';
      chip.addEventListener('click', () => {
        this._services
          .get(ICommandService)
          .executeCommand('workbench.action.openProfile')
          .catch((e) => console.error('[status] 打开主页失败', e));
      });
    } else {
      chip.textContent = '登录 / 注册';
      chip.title = "登录或注册 Face's World 账号";
      chip.addEventListener('click', () => {
        this._services
          .get(ICommandService)
          .executeCommand('workbench.action.login')
          .catch((e) => console.error('[status] 登录失败', e));
      });
    }

    return chip;
  }
}

// 视图：命令面板（Ctrl+Shift+P）
//
// 参考 VS Code 的 src/vs/workbench/browser/parts/quickinput/ 里的
// QuickPick，按本项目体量砍到最小：一个输入框 + 一个结果列表 + 键盘导航。
//
// ── 为什么值得做 ─────────────────────────────────────────
//
// 改造前的编辑器有 6 个快捷键，全部硬编码在 bindShortcuts() 里，用户只能
// 靠欢迎页那四行提示知道它们。功能一多就不可发现——资源包作者追加的
// 命令更是完全没有入口。
//
// 有了命令面板：
//   · 所有命令集中列出，可搜索
//   · 每条命令显示自己的快捷键（从 KeybindingService 反查）
//   · 资源包注册的命令自动出现
//   · 用户不必记快捷键

import { DisposableStore, on } from '../core/lifecycle.js';
import { el, clear } from './dom.js';
import { ICommandService } from '../platform/commands.js';
import { INotificationService } from '../platform/notification.js';

/**
 * 命令面板。
 *
 * 由一个 overlay + 输入框 + 列表构成。打开时把焦点交给输入框，
 * Esc 关闭，上下键选择，回车执行。
 */
export class CommandPalette {
  constructor(services, keybindingService) {
    this._services = services;
    this._keybindings = keybindingService;
    this._store = new DisposableStore();
    this._isOpen = false;
    this._items = [];
    this._filtered = [];
    this._selected = 0;
    this._overlay = null;

    this._build();
  }

  get isOpen() {
    return this._isOpen;
  }

  _build() {
    const overlay = el('div', 'fw-command-palette');
    overlay.hidden = true;

    const box = el('div', 'fw-command-box');

    const input = el('input', 'fw-command-input', null, {
      type: 'text',
      placeholder: '输入命令名…（Esc 关闭）',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    input.setAttribute('id', 'commandPaletteInput');
    box.appendChild(input);

    const list = el('div', 'fw-command-list');
    list.setAttribute('id', 'commandPaletteList');
    box.appendChild(list);

    overlay.appendChild(box);

    this._overlay = overlay;
    this._input = input;
    this._list = list;

    // 点遮罩关闭（点面板本体不关）
    this._store.add(
      on(overlay, 'mousedown', (e) => {
        if (e.target === overlay) this.close();
      }),
    );

    this._store.add(on(input, 'input', () => this._applyFilter()));
    this._store.add(on(input, 'keydown', (e) => this._onInputKey(e)));

    document.body.appendChild(overlay);
  }

  open(prefix) {
    if (this._isOpen) {
      this.close();
      return;
    }

    this._isOpen = true;
    this._overlay.hidden = false;

    // 每次打开都重新取命令：资源包可能刚刚注册了新命令
    this._items = this._collectItems();
    this._input.value = prefix || '';
    this._applyFilter();

    // 下一帧聚焦：display 变化后立刻 focus 在部分浏览器里不生效
    const input = this._input;
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  close() {
    this._isOpen = false;
    this._overlay.hidden = true;
    this._input.value = '';
    this._filtered = [];
    this._selected = 0;
  }

  toggle() {
    if (this._isOpen) this.close();
    else this.open('');
  }

  /** 收集命令 + 快捷键 + 分组。 */
  _collectItems() {
    const commands = this._services.get(ICommandService);
    const list = commands.listCommands();

    return list.map((c) => ({
      id: c.id,
      label: c.label,
      category: c.category,
      detail: c.detail,
      enabled: c.enabled,
      // 优先用注册时写的快捷键，没有就从绑定表反查
      keybinding: c.keybinding || (this._keybindings ? this._keybindings.lookupKeybinding(c.id) : ''),
    }));
  }

  _applyFilter() {
    const kw = String(this._input.value || '').trim().toLowerCase();

    this._filtered = !kw
      ? this._items.slice()
      : this._items.filter((item) => {
          const hay = [item.label, item.category, item.id, item.detail].join(' ').toLowerCase();
          return hay.indexOf(kw) !== -1;
        });

    this._selected = 0;
    this._renderList();
  }

  _renderList() {
    const list = clear(this._list);

    if (!this._filtered.length) {
      list.appendChild(el('div', 'fw-command-empty', '没有匹配的命令'));
      return;
    }

    this._filtered.forEach((item, i) => {
      const row = el(
        'div',
        'fw-command-item' + (i === this._selected ? ' active' : '') + (item.enabled ? '' : ' disabled'),
      );
      row.setAttribute('data-command', item.id);

      const main = el('div', 'fw-command-main');
      if (item.category) {
        main.appendChild(el('span', 'fw-command-category', item.category + ': '));
      }
      main.appendChild(el('span', 'fw-command-label', item.label));
      row.appendChild(main);

      if (item.keybinding) {
        row.appendChild(el('span', 'fw-command-key', item.keybinding));
      }

      // 鼠标悬停跟随高亮，点击直接执行
      row.addEventListener('mouseenter', () => {
        this._selected = i;
        this._renderList();
      });
      row.addEventListener('click', () => this._execute(i));

      list.appendChild(row);
    });
  }

  _onInputKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!this._filtered.length) return;
      this._selected = Math.min(this._selected + 1, this._filtered.length - 1);
      this._renderList();
      this._scrollIntoView();
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!this._filtered.length) return;
      this._selected = Math.max(this._selected - 1, 0);
      this._renderList();
      this._scrollIntoView();
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      this._execute(this._selected);
      return;
    }
  }

  _scrollIntoView() {
    const active = this._list.querySelector('.fw-command-item.active');
    if (active && active.scrollIntoView) {
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  _execute(index) {
    const item = this._filtered[index];
    if (!item) return;
    if (!item.enabled) return;

    this.close();

    this._services
      .get(ICommandService)
      .executeCommand(item.id)
      .catch((err) => {
        console.error('[palette] 命令失败：' + item.id, err);
        try {
          const notify = this._services.get(INotificationService);
          notify.error('命令执行失败：' + ((err && err.message) || err));
        } catch (e) {
          /* 通知服务不可用 */
        }
      });
  }

  dispose() {
    if (this._overlay && this._overlay.parentElement) {
      this._overlay.parentElement.removeChild(this._overlay);
    }
    this._store.dispose();
  }
}

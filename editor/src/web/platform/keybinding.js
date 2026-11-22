// 平台层：快捷键
//
// 参考 VS Code 的 src/vs/platform/keybinding/common/keybindingsRegistry.ts。
//
// 改造前的 bindShortcuts() 是一长串 if：每加一个快捷键就往那个函数里塞一段，
// 而且要自己记得 e.preventDefault()、自己判断"是不是在输入框里"。三个问题：
//   1. 顺序即优先级，后来的条件写宽一点就会吃掉前面的
//   2. 快捷键与命令一一硬编码，命令面板列不出"这个操作有快捷键"
//   3. 资源包无法追加快捷键（它没法改源码）
//
// 这里改成声明式注册表：每条绑定是 { keys, command, when }，按权重排序，
// 命中就执行命令。命令面板因此能反查快捷键，资源包也能追加。

import { Disposable } from '../core/lifecycle.js';
import { INotificationService } from './notification.js';

/**
 * 把键盘事件归一成可比较的字符串。
 *
 * 形式：Ctrl+Shift+P / Ctrl+S / F2 / Ctrl+Tab
 * 修饰键固定顺序（Ctrl → Shift → Alt → Meta），否则 `Ctrl+Shift+P` 与
 * `Shift+Ctrl+P` 会被当成两条不同的绑定。
 */
export function normalizeKeyEvent(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');
  if (e.metaKey) parts.push('Meta');

  let key = e.key;
  if (!key) return '';

  // 单字符统一成大写，让 'p' 与 'P' 命中同一条绑定
  if (key.length === 1) {
    key = key.toUpperCase();
  } else {
    // 非单字符的键名保持原样：Tab / Escape / F2 / ArrowUp …
    // 但 ' '（空格）的 e.key 是单字符空格，上面已经处理成 ' ' 了
  }

  // 纯修饰键按下时 e.key 是 'Control' / 'Shift' 等，不该触发绑定
  if (['Control', 'Shift', 'Alt', 'Meta'].indexOf(key) !== -1) return '';

  parts.push(key);
  return parts.join('+');
}

/** 解析 "Ctrl+Shift+P" 这类字符串成结构，用于校验与展示。 */
export function parseKeybinding(str) {
  const raw = String(str || '').trim();
  if (!raw) return null;
  const tokens = raw.split('+').map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) return null;
  return { raw, tokens };
}

/**
 * 判断事件是否来自可输入控件。
 *
 * 在输入框里按 Ctrl+S 应该保存（阻止浏览器"另存为"），
 * 但按单字母 'f' 不该触发快捷键——所以绑定要能声明 when。
 */
export function isInTextField(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  // Monaco 的编辑区是 contenteditable 的 div，但它的 tag 不是 input
  return false;
}

/**
 * 判断事件是否发生在编辑器内部（Monaco）。
 *
 * Monaco 自己会处理很多按键（Ctrl+F 查找、Ctrl+Z 撤销）。对我们的全局
 * 绑定来说，只有"编辑器没有占用"的那些才该冒泡上来——但 Monaco 会
 * preventDefault 并 stopPropagation，所以通常轮不到我们。
 * 这里主要用来给绑定声明 `when: 'editorFocus'` 之类的条件。
 */
export function isInEditor(target) {
  if (!target) return false;
  let node = target;
  while (node && node !== document.body) {
    if (node.classList && node.classList.contains('monaco-editor')) return true;
    node = node.parentElement;
  }
  return false;
}

/** 上下文条件表。key → () => boolean */
export class ContextKeyService {
  constructor() {
    this._keys = new Map();
  }

  set(key, getter) {
    this._keys.set(key, typeof getter === 'function' ? getter : () => !!getter);
    return new Disposable(() => this._keys.delete(key));
  }

  get(key) {
    const fn = this._keys.get(key);
    if (!fn) return false;
    try {
      return !!fn();
    } catch (e) {
      console.error('[context] 取值失败：' + key, e);
      return false;
    }
  }

  /** 求值一个 when 表达式。支持 'key'、'!key'、'a && b'、'a || b'。 */
  evaluate(expr) {
    if (!expr) return true;
    const text = String(expr).trim();
    if (!text) return true;

    // 只支持两种运算符，按 || 优先级最低切分
    if (text.indexOf('||') !== -1) {
      return text.split('||').some((part) => this.evaluate(part));
    }
    if (text.indexOf('&&') !== -1) {
      return text.split('&&').every((part) => this.evaluate(part));
    }
    if (text.charAt(0) === '!') {
      return !this.evaluate(text.slice(1));
    }
    return this.get(text);
  }
}

/**
 * 快捷键服务。
 *
 * 绑定按权重从高到低匹配；权重相同则后注册的优先（与 VS Code 一致：
 * 资源包追加的绑定可以覆盖内置的）。
 */
export class KeybindingService {
  constructor(commandService, contextKeys, accessor) {
    this._commandService = commandService;
    this._contextKeys = contextKeys;
    this._accessor = accessor;
    this._bindings = [];
    this._seq = 0;
    this._handler = null;
    this._target = null;
  }

  /**
   * 注册一条绑定。
   *
   * options:
   *   keys       'Ctrl+S' 或 ['Ctrl+S', 'Ctrl+Shift+S']
   *   command    要执行的命令 id
   *   args       传给命令的参数；传函数则在触发时求值（用于"当前标签"这类
   *              只有按下键那刻才知道的值）
   *   when       上下文条件，例如 'hasActiveTab'
   *   weight     默认 0，越大越优先
   *   allowInInput  是否允许在输入框里触发（默认 false，但带 Ctrl 的通常要 true）
   */
  register(keys, command, options) {
    const opt = options || {};
    const list = Array.isArray(keys) ? keys : [keys];

    const entry = {
      keys: list,
      command: command,
      args: opt.args || [],
      when: opt.when || '',
      weight: opt.weight || 0,
      allowInInput: opt.allowInInput === true,
      seq: this._seq++,
    };
    this._bindings.push(entry);

    // 按 weight 降序、seq 升序排好，匹配时从头扫
    this._bindings.sort((a, b) => b.weight - a.weight || a.seq - b.seq);

    return new Disposable(() => {
      const i = this._bindings.indexOf(entry);
      if (i !== -1) this._bindings.splice(i, 1);
    });
  }

  /** 反查某命令绑定了哪些快捷键，供命令面板展示。 */
  lookupKeybinding(command) {
    for (const b of this._bindings) {
      if (b.command === command && b.keys.length) return b.keys[0];
    }
    return '';
  }

  /** 全部绑定（调试用）。 */
  listBindings() {
    return this._bindings.map((b) => ({
      keys: b.keys.slice(),
      command: b.command,
      when: b.when,
      weight: b.weight,
    }));
  }

  /** 挂到某个 DOM 节点上开始监听。 */
  attach(target) {
    this._target = target || document;
    this._handler = (e) => this._onKeyDown(e);
    this._target.addEventListener('keydown', this._handler, true);
    return new Disposable(() => this.detach());
  }

  detach() {
    if (this._target && this._handler) {
      this._target.removeEventListener('keydown', this._handler, true);
    }
    this._target = null;
    this._handler = null;
  }

  _onKeyDown(e) {
    const combo = normalizeKeyEvent(e);
    if (!combo) return;

    const inField = isInTextField(e.target);

    for (const b of this._bindings) {
      if (b.keys.indexOf(combo) === -1) continue;

      // 输入框里的纯字母键不该被抢走，但用户明确允许的（Ctrl+S 之类）除外
      if (inField && !b.allowInInput) continue;

      if (b.when && !this._contextKeys.evaluate(b.when)) continue;

      e.preventDefault();
      e.stopPropagation();

      // 参数可以是静态数组，也可以是"按键那一刻才求值"的函数
      let args;
      try {
        args = typeof b.args === 'function' ? b.args() || [] : b.args || [];
      } catch (e) {
        console.error('[keybinding] 求值参数失败：' + b.command, e);
        args = [];
      }

      // 命令执行失败不能只打在 console 里：用户按了键没反应，
      // 唯一的线索就是这里。抛给通知服务。
      Promise.resolve()
        .then(() => this._commandService.executeCommand(b.command, ...args))
        .catch((err) => {
          console.error('[keybinding] 命令执行失败：' + b.command, err);
          try {
            const notify = this._accessor.get(INotificationService);
            if (notify) notify.error('操作失败：' + ((err && err.message) || err));
          } catch (e) {
            // 通知服务不可用就只留 console
          }
        });

      return;
    }
  }
}

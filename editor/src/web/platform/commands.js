// 平台层：命令
//
// 参考 VS Code 的 src/vs/platform/commands/common/commands.ts。
//
// ── 为什么要把操作改成"命令" ──────────────────────────────
//
// 改造前，同一件事往往有三份实现：
//   保存：状态栏的「保存 Ctrl+S」、bindShortcuts 里的 Ctrl+S、变量面板里
//         的按钮，各自调一次 saveCurrent()
//   关闭标签：标签上的 ✕、中键、Ctrl+W，三处
//   预览：工具栏按钮、Ctrl+P
//
// 三份实现意味着三处可能不一致：比如 Ctrl+W 走的是 closeTab(activePath)，
// 而 ✕ 走的是 closeTab(tab.path)，前者在"活动标签已关闭但 activePath 未更新"
// 的瞬间会关掉错的标签。
//
// 命令化之后只有一份实现。快捷键、按钮、命令面板、甚至宿主（Rust）发来的
// 消息，统统走 executeCommand('workbench.action.files.save')。顺带得到了
// 命令面板（Ctrl+Shift+P）——这是 VS Code 里最常用的入口，本项目原先没有。

import { Disposable, DisposableStore } from '../core/lifecycle.js';
import { createDecorator } from '../core/instantiation.js';

/** 命令服务的标识。 */
export const ICommandService = createDecorator('commandService');

/**
 * 命令注册表。
 *
 * 一个 id 可以注册多个 handler（VS Code 就是这么设计的：后来的覆盖先来的），
 * 执行时取最后一个。这里保留这条语义，因为资源包可能想覆盖内置命令。
 */
export class CommandRegistry {
  constructor() {
    this._commands = new Map();
    this._onDidRegister = null;
    this._disposed = false;
  }

  /**
   * 注册命令。
   *
   * handler 的第一个参数是 ServicesAccessor（需要时自己 get 服务），
   * 之后的参数原样透传。
   */
  registerCommand(id, handler, metadata) {
    if (!id) throw new Error('命令必须要有 id');
    if (typeof handler !== 'function') throw new Error('命令 ' + id + ' 的 handler 不是函数');

    const entry = { id, handler, metadata: metadata || null };
    const list = this._commands.get(id) || [];
    list.push(entry);
    this._commands.set(id, list);

    return new Disposable(() => {
      const arr = this._commands.get(id);
      if (!arr) return;
      const i = arr.indexOf(entry);
      if (i !== -1) arr.splice(i, 1);
      if (!arr.length) this._commands.delete(id);
    });
  }

  /** 取当前生效的 handler（最后注册的那个）。 */
  getCommand(id) {
    const list = this._commands.get(id);
    if (!list || !list.length) return null;
    return list[list.length - 1];
  }

  /** 是否存在该命令。 */
  hasCommand(id) {
    return !!this.getCommand(id);
  }

  /** 全部命令的元数据，供命令面板列出。 */
  listCommands() {
    const out = [];
    for (const [id, list] of this._commands) {
      const last = list[list.length - 1];
      out.push({
        id: id,
        label: (last.metadata && last.metadata.label) || id,
        category: (last.metadata && last.metadata.category) || '',
        detail: (last.metadata && last.metadata.detail) || '',
        // 不可执行的命令（例如纯占位）在面板里置灰
        enabled: !(last.metadata && last.metadata.enabled === false),
        // 有快捷键的显示在右侧
        keybinding: (last.metadata && last.metadata.keybinding) || '',
      });
    }

    // 先按类别、再按名称排。
    //
    // 原先是纯按名称排：中文名称用 localeCompare 排出来是拼音序，
    // "保存 / 打开 / 登录 / 关闭" 会按 b/d/g 乱序铺开，同类的操作被
    // 拆得七零八落。按类别分组后，"文件"那一组始终连在一起。
    // 未分类的排最后，避免它们插在中间。
    out.sort((a, b) => {
      const ca = a.category || '\uffff';
      const cb = b.category || '\uffff';
      if (ca !== cb) return ca.localeCompare(cb, 'zh-CN');
      return a.label.localeCompare(b.label, 'zh-CN');
    });
    return out;
  }

  dispose() {
    this._disposed = true;
    this._commands.clear();
  }
}

/**
 * 命令服务：注册表 + 执行。
 *
 * 与注册表分开是因为执行需要 accessor（拿服务）与错误处理，
 * 而注册表可以独立存在（自测里单测它）。
 */
export class CommandService {
  constructor(accessor) {
    this._accessor = accessor;
    this._registry = new CommandRegistry();
    this._onWillExecute = [];
    this._onDidExecute = [];
    this._store = new DisposableStore();
    this._running = new Set();
  }

  registerCommand(id, handler, metadata) {
    return this._registry.registerCommand(id, handler, metadata);
  }

  hasCommand(id) {
    return this._registry.hasCommand(id);
  }

  getCommand(id) {
    return this._registry.getCommand(id);
  }

  listCommands() {
    return this._registry.listCommands();
  }

  /** 订阅"即将执行"与"已执行"，用于统计与调试。 */
  onWillExecute(listener) {
    this._onWillExecute.push(listener);
    return new Disposable(() => {
      const i = this._onWillExecute.indexOf(listener);
      if (i !== -1) this._onWillExecute.splice(i, 1);
    });
  }

  onDidExecute(listener) {
    this._onDidExecute.push(listener);
    return new Disposable(() => {
      const i = this._onDidExecute.indexOf(listener);
      if (i !== -1) this._onDidExecute.splice(i, 1);
    });
  }

  /**
   * 执行命令。
   *
   * 返回 Promise，让调用方决定等不等。错误不吞：命令里的异常会向上抛，
   * 由最外层（快捷键绑定 / 按钮点击）统一报给用户。吞掉错误会让"按了没反应"
   * 变成最难查的一类问题。
   */
  async executeCommand(id, ...args) {
    const cmd = this._registry.getCommand(id);
    if (!cmd) {
      throw new Error('命令不存在：' + id);
    }

    // 同一个命令 + 同一组参数的重入：例如保存还没回来又按了一次 Ctrl+S。
    // 这里直接忽略重复调用，而不是排队——排队会让用户按下十次后连存十次。
    //
    // ⚠ 锁必须带上参数。
    //
    // 原先只按 id 加锁（this._running.has(id)），而 'workbench.action.files.save'
    // 这个 id 与"保存哪个文件"无关。于是：
    //   标签 A 的保存还没返回 → 切到标签 B → 按 Ctrl+S
    //   → 命中锁 → 直接 return undefined，不抛错也不提示
    //   → B 的修改被静默丢弃
    //
    // 用户完全看不出发生了什么，属于最难排查的一类数据丢失。
    // 加上参数后，A 与 B 是两个不同的键，各自独立执行。
    const lockKey = this._lockKey(id, args);

    if (this._running.has(lockKey)) return undefined;
    this._running.add(lockKey);

    for (const fn of this._onWillExecute) {
      try {
        fn({ commandId: id, args });
      } catch (e) {
        console.error('[command] onWillExecute 监听抛错', e);
      }
    }

    try {
      return await cmd.handler(this._accessor, ...args);
    } finally {
      this._running.delete(lockKey);
      for (const fn of this._onDidExecute) {
        try {
          fn({ commandId: id, args });
        } catch (e) {
          console.error('[command] onDidExecute 监听抛错', e);
        }
      }
    }
  }

  /**
   * 生成重入锁的键：命令 id + 参数指纹。
   *
   * 参数里可能有对象（例如历史版本的 rev 记录），用 JSON 序列化会因键序不同
   * 得出不同的键 —— 那反而会把"同一个目标"判成两次。这里只取一层原始值，
   * 对象按主要标识字段拼，够用于本项目全部命令。
   */
  _lockKey(id, args) {
    if (!args || !args.length) return id;

    const parts = args.map((a) => {
      if (a === null || a === undefined) return '';
      const t = typeof a;
      if (t === 'string' || t === 'number' || t === 'boolean') return String(a);
      if (t === 'object') {
        // 优先用能区分目标的字段
        if (a.path != null) return 'path:' + a.path;
        if (a.sha != null) return 'sha:' + a.sha;
        if (a.id != null) return 'id:' + a.id;
      }
      // 兜底：退化为按 id 加锁（宁可保守，也不要误判成两个目标）
      return '';
    });

    // 所有参数都取不出区分特征时，保持原来的"按 id 加锁"语义
    if (parts.every((p) => p === '')) return id;

    return id + '|' + parts.join('|');
  }

  dispose() {
    this._store.dispose();
    this._registry.dispose();
    this._onWillExecute.length = 0;
    this._onDidExecute.length = 0;
  }
}

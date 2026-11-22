// 服务层：工作台（标签页 + 脏状态 + 活动文件）
//
// 改造前，标签页是 app.js 里的 `state.tabs` 与 `state.activePath`，
// 以及 6 个直接操作它们的函数（openTab / activateTab / closeTab /
// renderTabs / markDirty / updateHistoryPath）。谁都可能改这两个字段，
// 改完必须记得调 renderTabs()——漏一次界面就与实际状态不符。
//
// 这里把"哪些文件开着、哪个是活动的、哪些有未保存改动"收成一份状态，
// 变更通过事件广播。界面只负责画，不再负责同步。

import { createDecorator } from '../core/instantiation.js';
import { Emitter } from '../core/event.js';
import { isDraftPath, baseName } from '../skeleton.js';

export const IWorkbenchService = createDecorator('workbenchService');

export class WorkbenchService {
  constructor() {
    // tab: { path, kind: 'edit'|'readonly', dirty, virtual, label }
    this._tabs = [];
    this._activePath = null;

    this._onDidChangeTabs = new Emitter();
    /** 标签集合或活动标签变化。payload: { tabs, activePath } */
    this.onDidChangeTabs = this._onDidChangeTabs.event;

    this._onDidChangeDirty = new Emitter();
    /** 某个标签的脏状态变化。payload: { path, dirty } */
    this.onDidChangeDirty = this._onDidChangeDirty.event;
  }

  get tabs() {
    return this._tabs;
  }

  get activePath() {
    return this._activePath;
  }

  get activeTab() {
    return this._tabs.find((t) => t.path === this._activePath) || null;
  }

  get hasDirty() {
    return this._tabs.some((t) => t.dirty);
  }

  get dirtyCount() {
    return this._tabs.filter((t) => t.dirty).length;
  }

  findTab(path) {
    return this._tabs.find((t) => t.path === path) || null;
  }

  /**
   * 打开（或切到）一个标签。
   *
   * 返回 { tab, created }：created 让调用方知道要不要去读文件内容。
   * 把"是否已存在"的判断留在这里，界面就不必再自己查一遍。
   */
  open(path, options) {
    const opt = options || {};
    let tab = this.findTab(path);
    let created = false;

    if (!tab) {
      tab = {
        path: path,
        kind: opt.kind || 'edit',
        dirty: false,
        virtual: !!opt.virtual,
        label: opt.label || baseName(path),
      };
      this._tabs.push(tab);
      created = true;
    } else if (opt.kind) {
      // 同一个文件可能先以只读打开、后来以可编辑打开（或反之）
      tab.kind = opt.kind;
    }

    this._activePath = path;
    this._onDidChangeTabs.fire({ tabs: this._tabs, activePath: this._activePath });
    return { tab, created };
  }

  /** 切到已打开的标签。 */
  activate(path) {
    const tab = this.findTab(path);
    if (!tab) return false;
    if (this._activePath === path) return true;
    this._activePath = path;
    this._onDidChangeTabs.fire({ tabs: this._tabs, activePath: this._activePath });
    return true;
  }

  /**
   * 关闭标签。
   *
   * 返回关闭后应该激活的路径（可能为 null）。
   * 脏检查由调用方做——因为"要不要弹确认框"是界面的事，不是状态的。
   */
  close(path) {
    const i = this._tabs.findIndex((t) => t.path === path);
    if (i === -1) return this._activePath;

    this._tabs.splice(i, 1);

    if (this._activePath === path) {
      // 关掉活动标签后优先停在右边的邻居，没有就取左边最后一个。
      // 与 VS Code 的行为一致：用户预期"下一个"而不是"第一个"。
      const next = this._tabs[i] || this._tabs[i - 1] || null;
      this._activePath = next ? next.path : null;
    }

    this._onDidChangeTabs.fire({ tabs: this._tabs, activePath: this._activePath });
    return this._activePath;
  }

  /** 标记脏。返回是否发生了变化（避免重复重绘）。 */
  markDirty(path) {
    const tab = this.findTab(path);
    if (!tab || tab.dirty) return false;
    tab.dirty = true;
    this._onDidChangeDirty.fire({ path, dirty: true });
    this._onDidChangeTabs.fire({ tabs: this._tabs, activePath: this._activePath });
    return true;
  }

  /** 标记已保存。 */
  markSaved(path) {
    const tab = this.findTab(path);
    if (!tab || !tab.dirty) return false;
    tab.dirty = false;
    this._onDidChangeDirty.fire({ path, dirty: false });
    this._onDidChangeTabs.fire({ tabs: this._tabs, activePath: this._activePath });
    return true;
  }

  /** 下一个标签（Ctrl+Tab）。 */
  nextTab() {
    if (this._tabs.length < 2) return null;
    const i = this._tabs.findIndex((t) => t.path === this._activePath);
    const next = this._tabs[(i + 1) % this._tabs.length];
    return next ? next.path : null;
  }

  /** 上一个标签。 */
  previousTab() {
    if (this._tabs.length < 2) return null;
    const i = this._tabs.findIndex((t) => t.path === this._activePath);
    const prev = this._tabs[(i - 1 + this._tabs.length) % this._tabs.length];
    return prev ? prev.path : null;
  }

  clear() {
    this._tabs = [];
    this._activePath = null;
    this._onDidChangeTabs.fire({ tabs: [], activePath: null });
  }

  /** 标签图标：历史快照 / 草稿 / 页面。界面直接用。 */
  iconFor(tab) {
    if (tab.virtual) return '◷';
    return isDraftPath(tab.path) ? '✎' : '▤';
  }

  dispose() {
    this._onDidChangeTabs.dispose();
    this._onDidChangeDirty.dispose();
  }
}

WorkbenchService.deps = [];

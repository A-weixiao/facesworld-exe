// 视图：侧栏
//
// 四个视图合一：资源管理器（草稿 + 页面）、组件库、历史版本、资源包。
//
// 改造前这是三个函数互相调：renderSidebar() 判断该调 renderFileTree /
// renderHistory / renderPacks 中的哪一个，而这三个函数又会自己去改
// sidebarTitle、filter 的显隐。标题与显隐这种"视图外壳"的状态散在三个
// 渲染函数里，加第四个视图就要改三处。
//
// 现在拆成：外壳（标题 + 筛选框）+ 四个 renderer。外壳只管"现在该显示谁"，
// renderer 只管画自己的内容。加第五个视图只需往 VIEWS 加一行 + 一个方法。

import { DisposableStore, on } from '../core/lifecycle.js';
import { el, clear } from './dom.js';
import { baseName } from '../skeleton.js';
import { relativeTime as uiRelativeTime } from '../ui.js';
import { COMPONENTS, groupComponents } from './components.js';
import { IAuthService } from '../services/auth.js';
import { IDocumentService } from '../services/document.js';
import { IWorkbenchService } from '../services/workbench.js';
import { IPackService } from '../services/packs.js';
import { ICommandService } from '../platform/commands.js';

/** 视图定义。加新视图只需往这里加一行。 */
const VIEWS = {
  files: { title: '资源管理器', showFilter: true },
  history: { title: '历史版本', showFilter: false },
  packs: { title: '资源包', showFilter: false },
  components: { title: '组件库', showFilter: true },
};

export class SidebarView {
  constructor(dom, services) {
    this._dom = dom;
    this._services = services;
    this._store = new DisposableStore();
    this._bodyStore = null;
    this._view = 'files';
    this._filter = '';

    // 历史数据由本视图自己持有（它只服务这一个面板）
    this._history = [];
    this._historyPath = null;
    this._historyLoading = false;

    const auth = services.get(IAuthService);
    const docs = services.get(IDocumentService);
    const workbench = services.get(IWorkbenchService);
    const packs = services.get(IPackService);

    this._store.add(docs.onDidChangeLists(() => this.render()));
    this._store.add(docs.onDidChangeLoading(() => this.render()));
    this._store.add(workbench.onDidChangeTabs(() => this.render()));
    this._store.add(packs.onDidChange(() => this.render()));

    this._store.add(
      auth.onDidChangeUser(() => {
        // 换人之后历史不再属于当前上下文
        this._history = [];
        this._historyPath = null;
        this.render();
      }),
    );

    this._store.add(
      on(dom.filter, 'input', () => {
        this._filter = dom.filter.value;
        this.render();
      }),
    );

    this.render();
  }

  get view() {
    return this._view;
  }

  setView(view) {
    if (!VIEWS[view]) return;

    // 换视图就清掉筛选词。
    //
    // 每个视图的筛选框是同一个输入框，词却各管各的：在资源管理器里搜过
    // "region"，切到组件库后那个词还在，而组件库里没有名字含 "region" 的
    // 东西——用户看到的是"组件库是空的"。清掉比留着更符合预期。
    if (view !== this._view) {
      this._filter = '';
      if (this._dom.filter) this._dom.filter.value = '';
    }

    this._view = view;
    this.render();
    if (view === 'history' && this._historyPath && !this._history.length) {
      this.loadHistory();
    }
  }

  /** 打开文件时通知侧栏更新历史目标。 */
  setHistoryPath(path) {
    if (this._historyPath === path) return;
    this._historyPath = path;
    this._history = [];
    if (this._view === 'history') this.loadHistory();
  }

  async loadHistory() {
    const path = this._historyPath;
    if (!path) return;
    const auth = this._services.get(IAuthService);
    if (!auth.isLoggedIn) return;

    this._historyLoading = true;
    if (this._view === 'history') this.render();

    try {
      const docs = this._services.get(IDocumentService);
      this._history = await docs.listHistory(path, 40);
    } catch (e) {
      this._history = [];
      if (this._view === 'history') {
        this._historyLoading = false;
        this.render();
        const body = clear(this._dom.sidebarBody);
        body.appendChild(el('div', 'side-hint', '历史读取失败：' + (e && e.message ? e.message : e)));
        return;
      }
    } finally {
      this._historyLoading = false;
    }

    if (this._view === 'history') this.render();
  }

  // ============================================================
  // 渲染
  // ============================================================

  render() {
    const config = VIEWS[this._view] || VIEWS.files;

    this._dom.sidebarTitle.textContent = config.title;
    this._dom.filter.parentElement.hidden = !config.showFilter;

    // 每次重绘前释放上一批监听：侧栏里每行都是 <button>，反复重绘会积
    // 一堆指向已卸载节点的监听（改造前的实现就是这个问题）。
    if (this._bodyStore) this._bodyStore.dispose();
    this._bodyStore = new DisposableStore();

    const body = clear(this._dom.sidebarBody);

    if (this._view === 'packs') {
      this._renderPacks(body);
    } else if (this._view === 'history') {
      this._renderHistory(body);
    } else if (this._view === 'components') {
      this._renderComponents(body);
    } else {
      this._renderFiles(body);
    }
  }

  _track(disposable) {
    if (this._bodyStore) this._bodyStore.add(disposable);
    return disposable;
  }

  // ---------- 资源管理器 ----------

  _renderFiles(body) {
    const auth = this._services.get(IAuthService);
    const docs = this._services.get(IDocumentService);

    if (!auth.isLoggedIn) {
      body.appendChild(
        el('div', 'side-empty', '登录后可以查看并编辑你的草稿。还没有账号？直接注册。'),
      );

      const actions = el('div', 'side-auth-actions');
      const loginBtn = el('button', 'btn primary', '登录', { type: 'button' });
      const registerBtn = el('button', 'btn', '注册', { type: 'button' });
      this._track(on(loginBtn, 'click', () => this._run('workbench.action.login')));
      this._track(on(registerBtn, 'click', () => this._run('workbench.action.register')));
      actions.appendChild(loginBtn);
      actions.appendChild(registerBtn);
      body.appendChild(actions);
      return;
    }

    // 我的草稿
    const draftSection = this._section('我的草稿', docs.drafts.length, () =>
      this._run('workbench.action.refreshFiles'),
    );
    if (docs.draftsLoading) {
      draftSection.appendChild(el('div', 'side-hint', '正在加载…'));
    } else {
      const mine = docs.editableDrafts();
      const filtered = this._filterItems(mine);
      if (!filtered.length) {
        draftSection.appendChild(
          el('div', 'side-hint', mine.length ? '没有匹配的草稿' : '还没有草稿，点右上角新建'),
        );
      } else {
        for (const d of filtered) {
          draftSection.appendChild(this._fileRow(d, 'draft'));
        }
      }
    }
    body.appendChild(draftSection);

    // 正式页面
    const pageSection = this._section('正式页面', docs.pages.length, () =>
      this._run('workbench.action.refreshFiles'),
    );
    if (docs.pagesLoading) {
      pageSection.appendChild(el('div', 'side-hint', '正在加载…'));
    } else {
      const minePages = docs.editablePages();
      const filteredPages = this._filterItems(minePages);
      if (!filteredPages.length) {
        pageSection.appendChild(
          el('div', 'side-hint', minePages.length ? '没有匹配的页面' : '没有可编辑的页面'),
        );
      } else {
        for (const p of filteredPages) {
          pageSection.appendChild(this._fileRow(p, 'page'));
        }
      }
    }
    body.appendChild(pageSection);
  }

  _filterItems(items) {
    const kw = this._filter.trim().toLowerCase();
    if (!kw) return items;
    return items.filter((item) => {
      const hay = [item.title || '', item.path || '', item.author || []]
        .join(' ')
        .toLowerCase();
      return hay.indexOf(kw) !== -1;
    });
  }

  _section(title, count, onRefresh) {
    const wrap = el('div', 'side-section');
    const head = el('div', 'side-head');

    head.appendChild(el('span', 'side-head-title', title + (count ? ' (' + count + ')' : '')));

    if (onRefresh) {
      const btn = el('button', 'icon-btn', '⟳', { type: 'button', title: '刷新' });
      this._track(on(btn, 'click', onRefresh));
      head.appendChild(btn);
    }

    wrap.appendChild(head);
    return wrap;
  }

  _fileRow(record, source) {
    const workbench = this._services.get(IWorkbenchService);
    const path = record.path;
    const active = workbench.activePath === path;

    const row = el('button', 'file-row' + (active ? ' active' : ''), null, {
      type: 'button',
      title: path,
    });
    row.setAttribute('data-path', path);
    row.setAttribute('data-source', source);

    row.appendChild(el('span', 'file-name', record.title || baseName(path)));

    const meta = el('span', 'file-meta');
    if (record.status) {
      meta.textContent = statusLabel(record.status);
      meta.classList.add('status-' + record.status);
    } else if (source === 'page') {
      meta.textContent = '页面';
    }
    row.appendChild(meta);

    this._track(
      on(row, 'click', () => {
        this._services
          .get(ICommandService)
          .executeCommand('workbench.action.openFile', path, source)
          .catch((e) => console.error('[sidebar] 打开失败', e));
      }),
    );

    return row;
  }

  // ---------- 历史 ----------

  _renderHistory(body) {
    if (!this._historyPath) {
      body.appendChild(el('div', 'side-hint', '打开一个文件后可以查看历史版本。'));
      return;
    }

    body.appendChild(el('div', 'side-subhead', baseName(this._historyPath)));

    if (this._historyLoading) {
      body.appendChild(el('div', 'side-hint', '正在读取…'));
      return;
    }
    if (!this._history.length) {
      body.appendChild(el('div', 'side-hint', '没有历史记录。'));
      return;
    }

    this._history.forEach((rev, i) => {
      const row = el('button', 'hist-row', null, { type: 'button' });
      row.setAttribute('data-sha', rev.sha || '');

      row.appendChild(el('span', 'hist-time', relativeTime(rev.committedAt)));
      row.appendChild(el('span', 'hist-user', rev.user || rev.authorName || '系统'));
      row.appendChild(el('span', 'hist-action', rev.action || ''));

      this._track(
        on(row, 'click', () => {
          this._services
            .get(ICommandService)
            .executeCommand('workbench.action.openRevision', rev, i === 0)
            .catch((e) => console.error('[sidebar] 打开历史失败', e));
        }),
      );

      body.appendChild(row);
    });
  }

  // ---------- 资源包 ----------

  _renderPacks(body) {
    const packs = this._services.get(IPackService).packs;

    if (!packs.length) {
      body.appendChild(el('div', 'side-hint', 'resourcepacks 目录里还没有资源包。'));
      body.appendChild(
        el(
          'div',
          'side-hint',
          '从下载中心下载的资源会自动放进应用目录下的 resourcepacks/，' +
            '也可以手动把 zip 拖进去，然后点下面的按钮重载。',
        ),
      );
    }

    for (const p of packs) {
      const row = el('div', 'pack-row' + (p.error ? ' error' : ''));
      row.appendChild(el('div', 'pack-title', p.name || p.id));

      const bits = [];
      if (p.version) bits.push('v' + p.version);
      if (p.author) bits.push(p.author);
      if (p.app && (p.app.css || []).length + (p.app.js || []).length) bits.push('编辑器');
      if (p.site && (p.site.css || []).length + (p.site.js || []).length) bits.push('站点');
      row.appendChild(el('div', 'pack-meta', bits.join(' · ') || p.source || ''));

      if (p.error) {
        row.appendChild(el('div', 'pack-error', p.error));
      } else if (p.description) {
        row.appendChild(el('div', 'pack-desc', p.description));
      }

      body.appendChild(row);
    }
  }

  _run(command, ...args) {
    this._services
      .get(ICommandService)
      .executeCommand(command, ...args)
      .catch((e) => console.error('[sidebar] 命令失败：' + command, e));
  }

  // ---------- 组件库 ----------

  /**
   * 组件库：按分组列出可插入的 HTML 片段，点击插到光标处。
   *
   * 为什么放在侧栏而不是弹窗：用户插完组件通常要紧接着改内容，
   * 侧栏常驻才能"插一个、改一个、再插一个"。弹窗每次都要重开。
   *
   * 只读文件不隐藏列表，只是点不动——用户仍能看到"有哪些组件"，
   * 这比整片空白（"为什么这里什么都没有"）清楚。
   */
  _renderComponents(body) {
    const workbench = this._services.get(IWorkbenchService);
    const tab = workbench.activeTab;

    if (!tab) {
      body.appendChild(el('div', 'side-hint', '先打开一个文件，再插入组件。'));
      return;
    }

    const readOnly = tab.kind === 'readonly' || tab.virtual;

    if (readOnly) {
      body.appendChild(el('div', 'side-hint', '这个文件是只读的，组件插不进去。'));
    }

    const kw = this._filter.trim().toLowerCase();
    const matched = COMPONENTS.filter(function (c) {
      if (!kw) return true;
      return (c.name + ' ' + c.group + ' ' + c.id).toLowerCase().indexOf(kw) !== -1;
    });

    if (!matched.length) {
      body.appendChild(el('div', 'side-hint', '没有匹配的组件。'));
      return;
    }

    for (const g of groupComponents(matched)) {
      const section = el('div', 'side-section');
      const head = el('div', 'side-head');
      head.appendChild(el('span', 'side-head-title', g.group + ' (' + g.items.length + ')'));
      section.appendChild(head);

      for (const c of g.items) {
        // title 用片段本身（多行也无所谓，浏览器会把换行压成空格）：
        // 用户悬停就知道这东西插进去长什么样，不用先点了才知道。
        const row = el('button', 'comp-row' + (readOnly ? ' disabled' : ''), null, {
          type: 'button',
          title: c.snippet.trim(),
        });
        row.setAttribute('data-component', c.id);
        if (readOnly) row.disabled = true;

        row.appendChild(el('span', 'comp-name', c.name));
        // 右侧给一个小标记，让用户知道这是"插入"而不是"打开"
        row.appendChild(el('span', 'comp-mark', '＋'));

        if (!readOnly) {
          this._track(
            on(row, 'click', () => {
              this._services
                .get(ICommandService)
                .executeCommand('workbench.action.insertComponent', c.id)
                .catch((e) => console.error('[components] 插入失败', e));
            }),
          );
        }

        section.appendChild(row);
      }

      body.appendChild(section);
    }
  }

  dispose() {
    if (this._bodyStore) this._bodyStore.dispose();
    this._store.dispose();
  }
}

function statusLabel(s) {
  if (s === 'pending') return '待审';
  if (s === 'ready') return '可上线';
  if (s === 'revision') return '修改中';
  return s || '';
}

/**
 * 相对时间。
 *
 * 直接用 ui.js 的实现——它已经处理了"刚刚 / N 分钟前 / 昨天"这些中文措辞。
 * 这里包一层只是为了避免视图层到处 import ui。
 */
function relativeTime(input) {
  try {
    return uiRelativeTime(input);
  } catch (e) {
    return String(input || '');
  }
}

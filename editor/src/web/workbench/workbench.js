// 工作台启动器
//
// 这是新版 app.js 的主体：装配服务、建视图、注册命令与快捷键。
//
// ── 与改造前的结构差异 ───────────────────────────────────────
//
// 改造前（1819 行单文件）：
//   全局 state ─┬─ 18 个函数直接读写它
//               └─ 每个写点自己记得调 renderXxx()
//
// 现在：
//   services（容器） ── 状态与事件
//        │
//        ├── views（订阅事件，只负责画）
//        └── commands（唯一写入口，写状态 → 事件 → 界面响应）
//
// 于是"改了状态但界面没刷新"这类问题在结构上就不出现了。

import { createServices } from '../services.js';
import {
  IAuthService,
  IDocumentService,
  IThemeService,
  IPackService,
  IWorkbenchService,
  IHostBridgeService,
  INotificationService,
  ICommandService,
} from '../services.js';
import { ContextKeyService, KeybindingService } from '../platform/keybinding.js';
import { createEditor } from '../monaco-setup.js';
import { normalizePath, isDraftPath } from '../skeleton.js';
import { errorText } from '../platform/notification.js';
import { AuthError } from '../api.js';

import { TabBarView } from './tabbar.js';
import { SidebarView } from './sidebar.js';
import { StatusBarView } from './statusbar.js';
import { ActivityBarView, WelcomeView, PreviewView } from './shell.js';
import { CommandPalette } from './command-palette.js';
import { registerCommands } from './commands.js';
import { DisposableStore } from '../core/lifecycle.js';

/**
 * 启动工作台。
 *
 * 顺序有讲究：
 *   1. 装配服务（不构造）
 *   2. 先装宿主桥 —— 它要挂 window 钩子，晚一步就可能错过外壳推来的主题
 *   3. 建编辑器（Monaco 初始化较慢，但必须早于视图，视图要读它的状态）
 *   4. 建视图
 *   5. 注册命令与快捷键
 *   6. 拉数据
 */
export async function startWorkbench() {
  const dom = cacheDom();
  const services = createServices();
  const store = new DisposableStore();

  // ============================================================
  // 1. 宿主桥：尽早挂钩子
  // ============================================================

  const host = services.get(IHostBridgeService);
  host.install();

  const theme = services.get(IThemeService);
  const auth = services.get(IAuthService);
  const docs = services.get(IDocumentService);
  const workbench = services.get(IWorkbenchService);
  const packs = services.get(IPackService);
  const notify = services.get(INotificationService);
  const commands = services.get(ICommandService);

  // 主题：先按系统偏好铺一次，避免首屏闪成默认深色
  document.documentElement.setAttribute('data-theme', theme.theme);

  // 宿主随时可能推主题（早到的消息由桥接服务的队列兜住）
  store.add(
    host.onDidReceiveTheme((t) => {
      theme.applyHostTheme(t);
    }),
  );
  store.add(
    host.onDidLoadPacks(() => {
      commands.executeCommand('workbench.action.reloadPacks').catch(() => {});
    }),
  );
  store.add(
    host.onDidRequestSessionReload(() => {
      context.refreshSession().catch((e) => console.warn('[session] 重读失败', e));
    }),
  );

  // 主动向宿主索要一次主题：它可能在页面加载完成前就推过，那次会丢
  host.requestTheme();

  // 所有未保存改动都已保存（脏文件数归零）时通知宿主。
  // 自动更新若因未保存改动被暂缓，宿主收到后会重新检查并安装新版。
  store.add(
    workbench.onDidChangeDirty(() => {
      if (workbench.dirtyCount === 0) host.notifySaved();
    }),
  );
  // ============================================================
  // 2. 编辑器
  // ============================================================

  let editor = null;

  editor = createEditor(dom.editorHost, {
    tabSize: auth.tabSize,
    theme: theme.theme,
    onChange: (path) => {
      workbench.markDirty(path);
    },
    onLockBlocked: () => {
      status.flash('该行已锁定');
    },
  });

  store.add(
    theme.onDidChangeTheme(({ theme: next }) => {
      editor.setTheme(next);
    }),
  );

  store.add(
    auth.onDidChangeUser(({ user }) => {
      if (user && user.tab_size) editor.setTabSize(user.tab_size);
    }),
  );

  // ============================================================
  // 3. 视图
  // ============================================================

  // 命令要驱动界面，所以得先有界面句柄；但界面里的按钮又要调命令。
  // 用一个"先声明后填充"的 context 打破这个环。
  const context = {
    getEditor: () => editor,
    preview: null,
    openFile: null,
    openTab: null,
    activateTab: null,
    closeTab: null,
    newDraft: null,
    setView: null,
    focusFilter: null,
    flash: null,
    renderStatus: null,
    reloadHistory: null,
    relayout: null,
    showCommandPalette: null,
    getHistoryPath: () => sidebar._historyPath,
    refreshSession: null,
  };

  const tabBar = new TabBarView(dom.tabs, services);
  store.add(tabBar);

  const sidebar = new SidebarView(dom, services);
  store.add(sidebar);

  const status = new StatusBarView(dom, services);
  status.attachEditor(editor);
  store.add(status);

  const welcome = new WelcomeView(dom, services);
  store.add(welcome);

  const preview = new PreviewView(dom, services, () => editor);
  context.preview = preview;
  store.add(preview);

  const activity = new ActivityBarView(dom.actbar, services, (view) => {
    context.setView(view);
  });
  store.add(activity);

  const palette = new CommandPalette(services, null);
  store.add(palette);

  // ============================================================
  // 4. 命令
  // ============================================================

  registerCommands(services, context);

  // ============================================================
  // 5. 界面动作（补齐 context，命令通过它们驱动界面）
  // ============================================================

  context.showCommandPalette = () => {
    palette.open('');
  };

  /**
   * 需要登录时的统一入口。
   *
   * 不再弹编辑器自己的登录框 —— 转给宿主去开站点那套。见
   * services/host-bridge.js 的 requestSiteAuth。
   *
   * 返回 true 表示宿主已经接手；false 表示不在宿主里，调用方需要自己
   * 给用户一个交代（通常是把待办动作挂起并提示去网站登录）。
   */
  const askSiteLogin = () => host.requestSiteAuth('login');

  context.setView = (view) => {
    sidebar.setView(view);
    activity.setActive(view);
  };

  context.focusFilter = () => {
    if (dom.filter) dom.filter.focus();
  };

  context.flash = (text) => {
    if (!text) return;
    status.flash(text);
  };

  context.renderStatus = () => status.render();
  context.reloadHistory = () => sidebar.loadHistory();
  context.relayout = () => editor.layout();

  /**
   * 打开一个文件：已开则切过去，没开则读取后开标签。
   *
   * 与改造前的关键差别：这里只管"取数 + 开标签"，不处理 401 之外的用户提示，
   * 也不直接碰编辑器存内容的细节——那些在 editor.open 与服务里。
   */
  context.openFile = async function (path, source) {
    const normalized = normalizePath(path);

    // 已打开就直接切过去
    if (workbench.findTab(normalized)) {
      context.activateTab(normalized);
      return;
    }

    try {
      const data = await docs.read(normalized, source);
      context.openTab(normalized, data.content, data.canEdit ? 'edit' : 'readonly');
      sidebar.setHistoryPath(normalized);
    } catch (e) {
      if (e instanceof AuthError) {
        auth.setPendingAction(() => context.openFile(path, source));
        askSiteLogin();
        return;
      }
      notify.alert('打开失败：' + errorText(e), { type: 'error' });
    }
  };

  /**
   * 在标签里显示内容。
   *
   * 第二个参数 text 传 undefined 表示"只切过去，不要覆盖内容"。
   * 这个约定沿用旧实现——传 null 或空串会把文件清空。
   */
  context.openTab = function (path, text, kind, options) {
    const opt = options || {};
    const { tab } = workbench.open(path, {
      kind: kind || 'edit',
      virtual: opt.virtual,
      label: opt.virtual ? path : undefined,
    });

    if (text !== undefined) {
      editor.open(tab.path, text, tab.kind);
      if (opt.revealEdit) editor.gotoEditRegion();
      workbench.markSaved(tab.path);
    }

    // 锁定行数要在 open 之后才统计得出来（paintLocked 在 open 里跑），
    // 而 workbench.open 触发的那次 render 发生时还是旧数据。这里补一次。
    status.render();

    // 打开真实文件后把焦点移进编辑器，省一次点击
    if (tab.kind === 'edit' && !tab.virtual) {
      setTimeout(() => editor.focus(), 0);
    }
  };

  context.activateTab = function (path) {
    if (!workbench.activate(path)) return;
    // 第二个参数显式 undefined：只切过去，不覆盖内容
    editor.open(path, undefined, undefined);
    sidebar.setHistoryPath(path);
    // 每个文件的锁定行数不同，切过去之后重算一次
    status.render();
  };

  context.closeTab = async function (path) {
    const tab = workbench.findTab(path);
    if (!tab) return;

    if (tab.dirty) {
      const ok = await notify.confirm('《' + tab.label + '》有未保存的修改，确定关闭？', {
        title: '关闭文件',
        type: 'warn',
        okLabel: '放弃修改',
      });
      if (!ok) return;
    }

    editor.close(path);
    const next = workbench.close(path);
    if (next) {
      editor.open(next, undefined, undefined);
    }
  };

  context.newDraft = async function () {
    if (!auth.isLoggedIn) {
      auth.setPendingAction(() => context.newDraft());
      askSiteLogin();
      return;
    }

    const name = await notify.prompt({
      title: '新建草稿',
      message: '文件名只能用英文小写字母、数字和连字符，例如 entity-2',
      placeholder: 'entity-2',
      required: true,
      okLabel: '下一步',
    });
    if (!name) return;

    const clean = String(name).trim().toLowerCase().replace(/\.html?$/i, '');
    if (!/^[a-z0-9-]+$/.test(clean)) {
      notify.alert('文件名只能用英文小写字母、数字和连字符。', { type: 'warn' });
      return;
    }

    const title = await notify.prompt({
      title: '页面标题',
      message: '显示在页面顶部与列表里的名字，可以用中文。',
      placeholder: '例如：第二实体',
      required: true,
      okLabel: '创建',
    });
    if (!title) return;

    try {
      const data = await docs.createDraft({
        type: 'page',
        fileName: clean,
        title: title,
        tags: [],
      });
      if (!data || !data.success) {
        throw new Error((data && data.error) || '创建失败');
      }
      notify.success('草稿已创建');
      await docs.loadDrafts(true);
      if (data.entry && data.entry.path) {
        await context.openFile(data.entry.path, 'draft');
      }
    } catch (e) {
      if (e instanceof AuthError) {
        auth.setPendingAction(() => context.newDraft());
        askSiteLogin();
      } else {
        notify.alert('创建失败：' + errorText(e), { type: 'error' });
      }
    }
  };

  context.refreshSession = async function () {
    const before = auth.user ? auth.user.id : null;
    await auth.refresh();
    const after = auth.user ? auth.user.id : null;

    if (before !== after) {
      if (auth.isLoggedIn) {
        await docs.loadAll();
      } else {
        docs.clear();
        workbench.clear();
        editor.closeAll();
      }
      sidebar.render();
      status.render();
      welcome._updateButton();
    }
  };

  // ============================================================
  // 6. 快捷键
  // ============================================================

  const contextKeys = new ContextKeyService();
  contextKeys.set('hasActiveTab', () => !!workbench.activeTab);
  contextKeys.set('isLoggedIn', () => auth.isLoggedIn);
  contextKeys.set('hasDirty', () => workbench.hasDirty);
  contextKeys.set('paletteOpen', () => palette.isOpen);

  const keybindings = new KeybindingService(commands, contextKeys, services.accessor);

  // 文件
  keybindings.register('Ctrl+S', 'workbench.action.files.save', { allowInInput: true });
  keybindings.register('Ctrl+O', 'workbench.action.showFiles', { allowInInput: true });

  // Ctrl+W 要关的是"当前标签"，args 传函数在按键那一刻求值——
  // 静态数组在注册时还不知道用户会打开哪个文件。
  keybindings.register('Ctrl+W', 'workbench.action.closeTab', {
    allowInInput: true,
    when: 'hasActiveTab',
    args: () => {
      const tab = workbench.activeTab;
      return tab ? [tab.path] : [];
    },
  });

  // 视图
  keybindings.register('Ctrl+P', 'workbench.action.togglePreview', {
    allowInInput: true,
    when: 'hasActiveTab',
  });
  keybindings.register('Ctrl+Shift+T', 'workbench.action.toggleTheme', { allowInInput: true });
  keybindings.register('Ctrl+Tab', 'workbench.action.nextTab', { allowInInput: true });
  keybindings.register('Ctrl+Shift+Tab', 'workbench.action.previousTab', { allowInInput: true });

  // 组件库：给一个快捷键，写页面时最常用
  keybindings.register('Ctrl+Alt+C', 'workbench.action.showComponents', {
    allowInInput: true,
  });

  // 命令面板：VS Code 习惯，放在最高权重，任何上下文都能开
  keybindings.register('Ctrl+Shift+P', 'workbench.action.showCommands', {
    allowInInput: true,
    weight: 100,
  });
  keybindings.register('F1', 'workbench.action.showCommands', { weight: 100 });

  // 格式化
  keybindings.register('Shift+Alt+F', 'workbench.action.formatDocument', { allowInInput: true });

  // 筛选框聚焦（沿用 F2，老用户习惯）
  keybindings.register('F2', 'workbench.action.showFiles', { when: 'isLoggedIn' });

  store.add(keybindings.attach(document));

  // ============================================================
  // 7. 工具栏按钮
  // ============================================================

  const btnFormat = document.getElementById('btnFormat');
  const btnPreview = document.getElementById('btnPreview');
  const btnPreviewClose = document.getElementById('btnPreviewClose');
  const welcomeLogin = document.getElementById('welcomeLogin');

  if (btnFormat) {
    btnFormat.addEventListener('click', () => {
      commands.executeCommand('workbench.action.formatDocument').catch(() => {});
    });
  }
  if (btnPreview) {
    btnPreview.addEventListener('click', () => {
      commands.executeCommand('workbench.action.togglePreview').catch(() => {});
    });
  }
  if (btnPreviewClose) {
    btnPreviewClose.addEventListener('click', () => preview.hide());
  }
  if (welcomeLogin) {
    welcomeLogin.addEventListener('click', () => {
      if (auth.isLoggedIn) context.setView('files');
      else askSiteLogin();
    });
  }

  // ============================================================
  // 8. 数据
  // ============================================================

  await auth.refresh();
  status.render();

  await packs.load().catch(function (e) {
    console.warn('[packs] 加载失败', e);
  });

  if (auth.isLoggedIn) {
    await docs.loadAll();
  }

  sidebar.render();
  welcome._updateButton();

  // 支持 ?path=/drafts/x.html 直接打开
  const params = new URLSearchParams(location.search);
  const target = params.get('path');
  if (target) {
    if (!auth.isLoggedIn) {
      auth.setPendingAction(() => context.openFile(target, isDraftPath(target) ? 'draft' : 'page'));
      askSiteLogin();
    } else {
      await context.openFile(target, isDraftPath(target) ? 'draft' : 'page');
    }
  }

  // 窗口尺寸变化时重排编辑器
  window.addEventListener('resize', () => {
    editor.layout();
  });

  // 未保存时离开页面要拦一下
  window.addEventListener('beforeunload', (e) => {
    if (workbench.hasDirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // 宿主读取用的只读状态钩子。
  //
  // **必须无条件挂载**，不能放进下面的 __FW_DEV_HOOKS__ 分支里。
  //
  // 原先旧宿主读
  // window.__fwWorkbench.workbench.dirtyCount 来判断"关窗前有没有未保存改动"，
  // 而这个对象只在自测构建（--selfcheck）里存在。生产包里：
  //
  //   src/dist/app.js 里 "__fwWorkbench" 命中 0
  //
  // 于是宿主读一个永远不存在的变量 → dirtyCount 恒为 0 → 确认框永不出现
  // → 关窗直接丢未保存内容。上一次"修复关窗提示"修在了拿不到数据上。
  //
  // 这里只暴露最小面：一个只读的 getter。不暴露 services / commands，
  // 那属于自测句柄的范畴。
  Object.defineProperty(window, '__fwHostState', {
    value: Object.freeze({
      get dirtyCount() {
        return workbench.dirtyCount;
      },
      get tabCount() {
        return workbench.tabs.length;
      },
      get activePath() {
        return workbench.activePath;
      },
    }),
    writable: false,
    configurable: false,
  });

  // 自测句柄：只在非生产构建里挂出去
  if (typeof __FW_DEV_HOOKS__ !== 'undefined' && __FW_DEV_HOOKS__) {
    window.__editorTest = editor;
    // 自测脚本原先读 __fwState.tabs / activePath，这里保留同名结构
    window.__fwState = {
      get tabs() {
        return workbench.tabs;
      },
      get activePath() {
        return workbench.activePath;
      },
      get user() {
        return auth.user;
      },
      get packs() {
        return packs.packs;
      },
      services: services,
      commands: commands,
      keybindings: keybindings,
      palette: palette,
    };
    window.__fwWorkbench = {
      services: services,
      workbench: workbench,
      commands: commands,
      keybindings: keybindings,
      palette: palette,
      context: context,
    };
  }

  return {
    services: services,
    editor: editor,
    dispose: () => {
      store.dispose();
      editor.dispose();
    },
  };
}

// ============================================================
// DOM 缓存
// ============================================================

function cacheDom() {
  return {
    app: document.getElementById('app'),
    actbar: document.getElementById('actbar'),
    sidebar: document.getElementById('sidebar'),
    sidebarTitle: document.getElementById('sidebarTitle'),
    sidebarBody: document.getElementById('sidebarBody'),
    filter: document.getElementById('fileFilter'),
    tabs: document.getElementById('tabs'),
    editorHost: document.getElementById('editorHost'),
    welcome: document.getElementById('welcome'),
    welcomeLogin: document.getElementById('welcomeLogin'),
    statusLeft: document.getElementById('statusLeft'),
    statusRight: document.getElementById('statusRight'),
    preview: document.getElementById('previewPane'),
    previewFrame: document.getElementById('previewFrame'),
    previewBar: document.getElementById('previewBar'),
  };
}

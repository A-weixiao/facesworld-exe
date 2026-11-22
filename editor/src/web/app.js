// Face's World 编辑器 —— 应用外壳
//
// 布局参考 VS Code：
//
//   ┌────┬────────────┬──────────────────────────────┐
//   │活动│  侧栏       │  标签页                       │
//   │栏  │  文件树     ├──────────────────────────────┤
//   │    │             │  编辑区                       │
//   │    │             ├──────────────────────────────┤
//   │    │             │  状态栏                       │
//   └────┴────────────┴──────────────────────────────┘
//
// 为什么自己写而不是用 VS Code 的源码：
//   VS Code 的 workbench 与文件系统、扩展宿主、Electron 深度耦合，
//   剥出来比重新写一遍更贵。这里只取它"好用"的部分——Monaco 编辑器内核、
//   布局、快捷键习惯，其余按本站的实际需求实现。

import { api, AuthError, withToken } from './api.js';
import * as ui from './ui.js';
import { toast } from './ui.js';
import { createEditor } from './monaco-setup.js';
import {
  buildSavePayload,
  analyze,
  baseName,
  isDraftPath,
  isThemeCss,
  normalizePath,
} from './skeleton.js';

// ============================================================
// 应用状态
// ============================================================

const state = {
  user: null,
  // 主题：跟随系统偏好，不在编辑器内单独存
  theme: detectTheme(),
  tabSize: 2,
  // 打开的文件：{ path, mode: 'page'|'theme', kind: 'edit'|'readonly', dirty }
  tabs: [],
  activePath: null,
  // 树数据
  drafts: [],
  pages: [],
  draftsLoading: false,
  pagesLoading: false,
  filter: '',
  // 侧栏当前视图：files | history | packs
  view: 'files',
  history: [],
  historyPath: null,
  // 资源包清单（来自 /__packs.json）
  packs: [],
  // 登录后待执行的动作（登录成功再继续）
  pendingAction: null,
};

let editor = null;

// ============================================================
// DOM 引用
// ============================================================

const dom = {};

function cacheDom() {
  dom.app = document.getElementById('app');
  dom.actbar = document.getElementById('actbar');
  dom.sidebar = document.getElementById('sidebar');
  dom.sidebarTitle = document.getElementById('sidebarTitle');
  dom.sidebarBody = document.getElementById('sidebarBody');
  dom.filter = document.getElementById('fileFilter');
  dom.tabs = document.getElementById('tabs');
  dom.editorHost = document.getElementById('editorHost');
  dom.welcome = document.getElementById('welcome');
  dom.statusLeft = document.getElementById('statusLeft');
  dom.statusRight = document.getElementById('statusRight');
  dom.preview = document.getElementById('previewPane');
  dom.previewFrame = document.getElementById('previewFrame');
  dom.previewBar = document.getElementById('previewBar');
}

// ============================================================
// 主题
// ============================================================
//
// 编辑器**没有**自己的主题设置，完全跟随站点。
//
// 为什么不能自己读：
//   编辑器页面在 http://127.0.0.1:<端口>，站点在 https://facesworld.gn0.cc
//   —— 不同源，localStorage 互不可见。站点的主题偏好存在站点那边的
//   localStorage['theme'] 里，编辑器读不到。
//
// 所以由宿主（C#）转达：它从维基窗口读出实际计算后的色值，推给这里。
// 这样连"自定义颜色主题"（用户自己选的紫/绿/…）也能一起跟随，
// 而不只是深色/浅色两档。

/**
 * 系统偏好。宿主没推过主题时的初值。
 *
 * 只在"宿主还没发话"的极短时间内生效，避免首屏闪成默认深色。
 */
function detectTheme() {
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
  } catch (e) {
    // 老环境没有 matchMedia
  }
  return 'dark';
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  if (editor) editor.setTheme(state.theme);
}

/**
 * 切换主题：只在本次会话内临时生效。
 *
 * 不持久化是刻意的 —— 主题是站点/账号的设置，编辑器不该有一份独立的。
 * 刷新或重开编辑器会重新跟随站点。
 */
function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  applyTheme();
  renderStatus();
}

// ============================================================
// 侧栏：文件树
// ============================================================

function matchesFilter(item) {
  const kw = state.filter.trim().toLowerCase();
  if (!kw) return true;
  const hay = [item.title || '', item.path || '', item.author || '']
    .join(' ')
    .toLowerCase();
  return hay.indexOf(kw) !== -1;
}

function renderFileTree() {
  const body = dom.sidebarBody;
  body.innerHTML = '';

  if (!state.user) {
    const tip = document.createElement('div');
    tip.className = 'side-empty';
    tip.textContent = '登录后可以查看并编辑你的草稿。还没有账号？直接注册。';
    body.appendChild(tip);

    // 未登录：侧栏给出「登录」与「注册」两个入口
    const actions = document.createElement('div');
    actions.className = 'side-auth-actions';

    const loginBtn = document.createElement('button');
    loginBtn.className = 'btn primary';
    loginBtn.type = 'button';
    loginBtn.textContent = '登录';
    loginBtn.addEventListener('click', function () {
      openAuth('login');
    });

    const registerBtn = document.createElement('button');
    registerBtn.className = 'btn';
    registerBtn.type = 'button';
    registerBtn.textContent = '注册';
    registerBtn.addEventListener('click', function () {
      openAuth('register');
    });

    actions.appendChild(loginBtn);
    actions.appendChild(registerBtn);
    body.appendChild(actions);
    return;
  }

  // ---- 我的草稿 ----
  const draftSection = section('我的草稿', state.drafts.length, function () {
    loadDrafts(true);
  });

  if (state.draftsLoading) {
    draftSection.appendChild(hint('正在加载…'));
  } else {
    const mine = state.drafts.filter(function (d) {
      return d.authorId === state.user.id || state.user.is_owner;
    });
    const filtered = mine.filter(matchesFilter);

    if (!filtered.length) {
      draftSection.appendChild(
        hint(mine.length ? '没有匹配的草稿' : '还没有草稿，点右上角新建'),
      );
    } else {
      filtered.forEach(function (d) {
        draftSection.appendChild(fileRow(d.path, d.title || baseName(d.path), d, 'draft'));
      });
    }
  }
  body.appendChild(draftSection);

  // ---- 正式页面 ----
  const pageSection = section('正式页面', state.pages.length, function () {
    loadPages(true);
  });

  if (state.pagesLoading) {
    pageSection.appendChild(hint('正在加载…'));
  } else {
    const minePages = state.pages.filter(function (p) {
      return p.authorId === state.user.id || state.user.is_owner;
    });
    const filteredPages = minePages.filter(matchesFilter);

    if (!filteredPages.length) {
      pageSection.appendChild(hint(minePages.length ? '没有匹配的页面' : '没有可编辑的页面'));
    } else {
      filteredPages.forEach(function (p) {
        pageSection.appendChild(fileRow(p.path, p.title || baseName(p.path), p, 'page'));
      });
    }
  }
  body.appendChild(pageSection);
}

function section(title, count, onRefresh) {
  const wrap = document.createElement('div');
  wrap.className = 'side-section';

  const head = document.createElement('div');
  head.className = 'side-head';

  const label = document.createElement('span');
  label.className = 'side-head-title';
  label.textContent = title + (count ? ' (' + count + ')' : '');
  head.appendChild(label);

  if (onRefresh) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn';
    btn.title = '刷新';
    btn.textContent = '⟳';
    btn.addEventListener('click', onRefresh);
    head.appendChild(btn);
  }

  wrap.appendChild(head);
  return wrap;
}

function hint(text) {
  const node = document.createElement('div');
  node.className = 'side-hint';
  node.textContent = text;
  return node;
}

function fileRow(path, title, record, source) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'file-row' + (state.activePath === path ? ' active' : '');
  row.title = path;

  const name = document.createElement('span');
  name.className = 'file-name';
  name.textContent = title;
  row.appendChild(name);

  const meta = document.createElement('span');
  meta.className = 'file-meta';
  if (record && record.status) {
    meta.textContent = statusLabel(record.status);
    meta.classList.add('status-' + record.status);
  } else if (source === 'page') {
    meta.textContent = '页面';
  }
  row.appendChild(meta);

  row.addEventListener('click', function () {
    openFile(path, source === 'draft' ? 'draft' : 'page');
  });

  return row;
}

function statusLabel(s) {
  if (s === 'pending') return '待审';
  if (s === 'ready') return '可上线';
  if (s === 'revision') return '修改中';
  return s || '';
}

// ============================================================
// 侧栏：历史
// ============================================================

async function renderHistory() {
  const body = dom.sidebarBody;
  body.innerHTML = '';

  if (!state.historyPath) {
    body.appendChild(hint('打开一个文件后可以查看历史版本。'));
    return;
  }

  const head = document.createElement('div');
  head.className = 'side-subhead';
  head.textContent = baseName(state.historyPath);
  body.appendChild(head);

  if (!state.history.length) {
    body.appendChild(hint('没有历史记录。'));
    return;
  }

  state.history.forEach(function (rev, i) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'hist-row';

    const time = document.createElement('span');
    time.className = 'hist-time';
    time.textContent = ui.relativeTime(rev.committedAt);
    row.appendChild(time);

    const user = document.createElement('span');
    user.className = 'hist-user';
    user.textContent = rev.user || rev.authorName || '系统';
    row.appendChild(user);

    const action = document.createElement('span');
    action.className = 'hist-action';
    action.textContent = rev.action || '';
    row.appendChild(action);

    row.addEventListener('click', function () {
      openRevision(rev, i === 0);
    });

    body.appendChild(row);
  });
}

async function openRevision(rev, isLatest) {
  try {
    const data = await api.getRevision(state.historyPath.replace(/^\//, ''), rev.sha);
    const label = '历史 · ' + baseName(state.historyPath) + ' @ ' + rev.sha.slice(0, 7);
    openTab(label, data.content, 'readonly', { path: label, virtual: true });
    toast('已打开历史版本（只读）', 'info');
    void isLatest;
  } catch (e) {
    ui.alert('打开历史版本失败：' + ui.errorText(e), { type: 'error' });
  }
}

// ============================================================
// 标签页
// ============================================================

function openTab(path, text, kind, options) {
  const opt = options || {};
  let tab = state.tabs.find(function (t) {
    return t.path === path;
  });

  if (!tab) {
    tab = { path: path, kind: kind, dirty: false, virtual: !!opt.virtual };
    state.tabs.push(tab);
  }

  state.activePath = path;
  editor.open(path, text, kind);
  renderTabs();
  renderStatus();
  hideWelcome();
  if (opt.revealEdit) editor.gotoEditRegion();
}

function activateTab(path) {
  state.activePath = path;
  // 第二个参数必须显式传 undefined：表示"只切过去，不要覆盖内容"。
  // 传 null 或空串都会把文件清空。
  editor.open(path, undefined, undefined);
  renderTabs();
  renderStatus();
  hideWelcome();
}

async function closeTab(path, force) {
  const tab = state.tabs.find(function (t) {
    return t.path === path;
  });
  if (!tab) return;

  if (tab.dirty && !force) {
    const ok = await ui.confirm('《' + baseName(path) + '》有未保存的修改，确定关闭？', {
      title: '关闭文件',
      type: 'warn',
      okLabel: '放弃修改',
    });
    if (!ok) return;
  }

  state.tabs = state.tabs.filter(function (t) {
    return t.path !== path;
  });
  editor.close(path);

  if (state.activePath === path) {
    const next = state.tabs[state.tabs.length - 1];
    if (next) {
      activateTab(next.path);
    } else {
      state.activePath = null;
      renderTabs();
      renderStatus();
      showWelcome();
    }
  } else {
    renderTabs();
  }
}

function renderTabs() {
  const host = dom.tabs;
  host.innerHTML = '';

  state.tabs.forEach(function (tab) {
    const node = document.createElement('div');
    node.className = 'tab' + (tab.path === state.activePath ? ' active' : '');
    node.title = tab.path;

    const kind = document.createElement('span');
    kind.className = 'tab-kind';
    kind.textContent = tab.virtual ? '◷' : isDraftPath(tab.path) ? '✎' : '▤';
    node.appendChild(kind);

    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = tab.virtual ? tab.path : baseName(tab.path);
    node.appendChild(label);

    if (tab.dirty) {
      const dot = document.createElement('span');
      dot.className = 'tab-dirty';
      dot.textContent = '●';
      node.appendChild(dot);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.textContent = '✕';
    close.title = '关闭';
    close.addEventListener('click', function (e) {
      e.stopPropagation();
      closeTab(tab.path);
    });
    node.appendChild(close);

    node.addEventListener('click', function () {
      activateTab(tab.path);
    });

    // 中键关闭
    node.addEventListener('auxclick', function (e) {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.path);
      }
    });

    host.appendChild(node);
  });
}

function markDirty(path) {
  const tab = state.tabs.find(function (t) {
    return t.path === path;
  });
  if (!tab) return;
  if (!tab.dirty) {
    tab.dirty = true;
    renderTabs();
  }
}

// ============================================================
// 状态栏
// ============================================================

function renderStatus() {
  const left = dom.statusLeft;
  const right = dom.statusRight;
  left.innerHTML = '';
  right.innerHTML = '';

  const tab = state.tabs.find(function (t) {
    return t.path === state.activePath;
  });

  if (tab) {
    left.appendChild(statusItem(tab.path, 'path'));
    left.appendChild(statusItem(tab.kind === 'readonly' ? '只读' : '可编辑', 'mode'));

    if (editor && tab.kind !== 'readonly') {
      const locked = editor.getLockedCount();
      if (locked) {
        const item = statusItem('骨架 ' + locked, 'lock');
        item.title = '这些行由站点模板定义，已锁定';
        left.appendChild(item);
      }
    }
  } else {
    left.appendChild(statusItem('就绪', ''));
  }

  // 右侧
  //
  // 不再有独立的「深色/浅色」按钮：主题跟随账号/系统，不该是编辑器自己的
  // 持久设置。快捷切换（Ctrl+Shift+T）保留，但只在本次会话内生效。
  const saveBtn = statusItem('保存 Ctrl+S', 'clickable');
  saveBtn.addEventListener('click', function () {
    saveCurrent();
  });
  right.appendChild(saveBtn);

  // 账号：用卡片样式，与标题栏和站点右上角那张一致
  right.appendChild(accountChip());
}

/**
 * 账户卡片（状态栏右侧）。
 *
 * 与站点的 .acc-user 同构：圆角、1px 边框、底色比状态栏亮一档、
 * 头像圆形、名字在右。已登录显示头像+用户名并可点进个人主页，
 * 未登录显示「登录」。
 */
function accountChip() {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'account-chip' + (state.user ? '' : ' guest');

  if (state.user) {
    const av = document.createElement('span');
    av.className = 'account-chip-avatar';

    if (state.user.avatar_url) {
      const img = document.createElement('img');
      img.src = state.user.avatar_url;
      img.alt = '';
      av.appendChild(img);
    } else {
      av.textContent = String(state.user.username || '?').charAt(0).toUpperCase();
    }

    const name = document.createElement('span');
    name.className = 'account-chip-name';
    name.textContent = state.user.username;

    chip.appendChild(av);
    chip.appendChild(name);
    chip.title = '打开个人主页';

    chip.addEventListener('click', function () {
      if (state.user.id != null) {
        window.open('/users/' + encodeURIComponent(state.user.id), '_blank', 'noopener');
      }
    });
  } else {
    chip.textContent = '登录 / 注册';
    chip.title = '登录或注册 Face\'s World 账号';
    chip.addEventListener('click', function () {
      openAuth('login');
    });
  }

  return chip;
}

function statusItem(text, cls) {
  const span = document.createElement('span');
  span.className = 'status-item' + (cls ? ' ' + cls : '');
  span.textContent = text;
  return span;
}

function setStatusFlash(text) {
  const node = dom.statusLeft.querySelector('.status-flash');
  if (node) {
    node.textContent = text;
    return;
  }
  const span = statusItem(text, 'flash');
  dom.statusLeft.appendChild(span);
  setTimeout(function () {
    span.remove();
  }, 2600);
}

// ============================================================
// 打开文件
// ============================================================

async function openFile(path, source) {
  const normalized = normalizePath(path);

  // 已打开就直接切过去
  if (state.tabs.some(function (t) {
    return t.path === normalized;
  })) {
    activateTab(normalized);
    return;
  }

  try {
    // 板式 CSS 走另一个接口
    if (isThemeCss(normalized)) {
      const data = await api.getThemeContent(normalized.replace(/^\//, ''));
      if (!data || typeof data.content !== 'string') {
        throw new Error((data && data.error) || '读取失败');
      }
      const canEdit = data.canEdit !== false;
      openTab(normalized, data.content, canEdit ? 'edit' : 'readonly');
      updateHistoryPath(normalized);
      return;
    }

    // 正式页面的只读（非作者）源码
    if (source === 'page' && !canEditPage(normalized)) {
      const text = await api.getPageSource(normalized.replace(/^\//, ''));
      openTab(normalized, text, 'readonly');
      updateHistoryPath(normalized);
      return;
    }

    const data = await api.getPageContent(normalized.replace(/^\//, ''));
    if (!data || typeof data.content !== 'string') {
      throw new Error((data && data.error) || '读取失败');
    }
    openTab(normalized, data.content, 'edit', { revealEdit: true });
    updateHistoryPath(normalized);
  } catch (e) {
    if (e instanceof AuthError) {
      requireLogin(function () {
        openFile(path, source);
      });
      return;
    }
    ui.alert('打开失败：' + ui.errorText(e), { type: 'error' });
  }
}

function canEditPage(path) {
  if (!state.user) return false;
  if (state.user.is_owner) return true;
  const rec =
    state.pages.find(function (p) {
      return normalizePath(p.path) === path;
    }) ||
    state.drafts.find(function (d) {
      return normalizePath(d.path) === path;
    });
  return !!rec && rec.authorId === state.user.id;
}

function updateHistoryPath(path) {
  if (state.historyPath === path) return;
  state.historyPath = path;
  state.history = [];
  if (state.view === 'history') loadHistory();
}

async function loadHistory() {
  if (!state.historyPath || !state.user) return;
  try {
    const data = await api.listHistory(state.historyPath.replace(/^\//, ''), 40);
    state.history = (data && data.revisions) || [];
    if (state.view === 'history') renderHistory();
  } catch (e) {
    state.history = [];
    if (state.view === 'history') {
      dom.sidebarBody.innerHTML = '';
      dom.sidebarBody.appendChild(hint('历史读取失败：' + ui.errorText(e)));
    }
  }
}

// ============================================================
// 保存
// ============================================================

let saving = false;

async function saveCurrent() {
  const tab = state.tabs.find(function (t) {
    return t.path === state.activePath;
  });
  if (!tab) {
    toast('没有打开的文件', 'warn');
    return;
  }
  if (tab.virtual) {
    toast('历史版本是只读快照，不能保存', 'warn');
    return;
  }
  if (tab.kind === 'readonly') {
    toast('这个文件以只读方式打开', 'warn');
    return;
  }
  if (saving) return;

  saving = true;
  setStatusFlash('保存中…');

  try {
    const text = editor.getValue();

    if (isThemeCss(tab.path)) {
      const r = await api.saveThemeContent(tab.path.replace(/^\//, ''), text);
      if (!r || r.success === false) throw new Error((r && r.error) || '保存失败');
    } else {
      const { payload } = buildSavePayload(tab.path.replace(/^\//, ''), text);
      const r = await api.savePage(payload);
      if (!r || r.success === false) throw new Error((r && r.error) || '保存失败');
    }

    editor.markSaved();
    tab.dirty = false;
    renderTabs();
    setStatusFlash('已保存');
    toast('已保存。Cloudflare Pages 约 1 分钟后完成部署。', 'success');

    // 草稿保存后刷新状态（可能撤回审核）
    if (isDraftPath(tab.path)) loadDrafts(true);
  } catch (e) {
    if (e instanceof AuthError) {
      requireLogin(saveCurrent);
    } else if (e.status === 409) {
      const ok = await ui.confirm(
        '保存被拒绝：这个文件已经被别人改过了。\n\n' +
          '继续覆盖会丢掉对方的修改。建议先重新载入最新版本，把你要的改动搬过去。\n\n' +
          '是否现在重新载入（你的本地修改会丢失）？',
        { title: '保存冲突', type: 'danger', okLabel: '重新载入', cancelLabel: '保留我的修改' },
      );
      if (ok) reloadCurrent();
    } else {
      ui.alert('保存失败：' + ui.errorText(e), { type: 'error' });
    }
  } finally {
    saving = false;
    renderStatus();
  }
}

async function reloadCurrent() {
  const tab = state.tabs.find(function (t) {
    return t.path === state.activePath;
  });
  if (!tab) return;

  try {
    if (isThemeCss(tab.path)) {
      const data = await api.getThemeContent(tab.path.replace(/^\//, ''));
      editor.reload(tab.path, data.content);
    } else {
      const data = await api.getPageContent(tab.path.replace(/^\//, ''));
      editor.reload(tab.path, data.content);
    }
    tab.dirty = false;
    renderTabs();
    toast('已重新载入最新内容', 'info');
  } catch (e) {
    ui.alert('重新载入失败：' + ui.errorText(e), { type: 'error' });
  }
}

// ============================================================
// 登录 / 注册
// ============================================================
//
// 用带标签页的面板而不是两步 prompt：
//   · 登录要「用户名 + 密码」两个字段，两次弹窗很啰嗦
//   · 注册还要邮箱、验证码、Cloudflare Turnstile（脚本渲染的 widget），
//     必须能塞任意 DOM
//   · 两个入口放在一起，用户不用先找对按钮

/**
 * Cloudflare Turnstile 的 sitekey。
 *
 * 与站点 js/account.js 里那个是同一个 —— 它标识的是"哪个站点在申请
 * 人机验证"，必须和站点的 Turnstile 配置一致，不能自己生成。
 * 改动这里时要同步改站点那处。
 */
const TURNSTILE_SITEKEY = '0x4AAAAAAE8tJGI6EDjjLnMO';

function openAuth(initialTab) {
  const loginForm = buildLoginForm();
  const registerForm = buildRegisterForm();

  const wrap = document.createElement('div');
  wrap.appendChild(loginForm.el);
  wrap.appendChild(registerForm.el);

  // 初始可见性按入口决定。
  //
  // 早先无条件 registerForm.el.hidden = true，然后靠 panel 的 activeTab
  // 只切换了标签样式 —— 从「注册」进来时标签高亮在注册，表单却是登录，
  // 两边对不上。
  const startOnRegister = initialTab === 'register';
  loginForm.el.hidden = startOnRegister;
  registerForm.el.hidden = !startOnRegister;

  const dlg = ui.panel({
    title: initialTab === 'register' ? '注册账号' : '登录',
    body: wrap,
    tabs: [
      { id: 'login', label: '登录' },
      { id: 'register', label: '注册' },
    ],
    activeTab: initialTab === 'register' ? 'register' : 'login',
    cancelLabel: '关闭',
    onTab: function (id) {
      const isLogin = id === 'login';
      loginForm.el.hidden = !isLogin;
      registerForm.el.hidden = isLogin;
      dlg.setTitle(isLogin ? '登录' : '注册账号');
      dlg.setError('');
      // Turnstile widget 在隐藏容器里渲染会得到 0 尺寸，
      // 显示后需要让它重新渲染一次
      if (!isLogin) registerForm.ensureTurnstile();
    },
  });

  loginForm.onSubmit = async function () {
    const username = loginForm.username();
    const password = loginForm.password();
    if (!username || !password) {
      dlg.setError('请填写用户名和密码');
      return;
    }

    dlg.setBusy(true);
    dlg.setError('');
    try {
      const data = await api.login(username, password);
      dlg.close();
      await afterLogin(data);
    } catch (e) {
      dlg.setError(ui.errorText(e));
    } finally {
      dlg.setBusy(false);
    }
  };

  registerForm.onSubmit = async function () {
    const payload = registerForm.collect();
    if (payload.error) {
      dlg.setError(payload.error);
      return;
    }

    dlg.setBusy(true);
    dlg.setError('');
    try {
      const data = await api.register(payload);
      dlg.close();
      // 注册成功后站点会自动登录（Set-Cookie），再拉一次状态即可
      await afterLogin(data);
      toast('注册成功，已自动登录', 'success');
    } catch (e) {
      dlg.setError(ui.errorText(e));
    } finally {
      dlg.setBusy(false);
    }
  };

  // 从「注册」入口直接进来时，Turnstile 要立刻开始渲染
  // （onTab 只在切换标签时触发，不会为初始状态跑一次）
  if (startOnRegister) {
    registerForm.ensureTurnstile();
  }

  return dlg;
}

function buildLoginForm() {
  const root = document.createElement('div');
  root.className = 'auth-form';

  const user = inputField('用户名', 'text', 'auth-login-user', '你的用户名');
  const pass = inputField('密码', 'password', 'auth-login-pass', '密码');

  root.appendChild(user.wrap);
  root.appendChild(pass.wrap);

  // 回车提交
  [user.input, pass.input].forEach(function (n) {
    n.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (typeof form.onSubmit === 'function') form.onSubmit();
      }
    });
  });

  const submit = document.createElement('button');
  submit.type = 'button';
  submit.className = 'fw-btn primary block';
  submit.textContent = '登录';
  submit.addEventListener('click', function () {
    if (typeof form.onSubmit === 'function') form.onSubmit();
  });
  root.appendChild(submit);

  const form = {
    el: root,
    username: function () {
      return user.input.value.trim();
    },
    password: function () {
      return pass.input.value;
    },
  };

  return form;
}

function buildRegisterForm() {
  const root = document.createElement('div');
  root.className = 'auth-form';

  const user = inputField('用户名', 'text', 'auth-reg-user', '3–20 位字母、数字、下划线');
  const pass = inputField('密码', 'password', 'auth-reg-pass', '至少 8 位');
  const email = inputField('邮箱', 'email', 'auth-reg-email', 'you@example.com');

  // 验证码 + 发送按钮
  const code = inputField('邮箱验证码', 'text', 'auth-reg-code', '6 位数字');
  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'fw-btn send-code';
  sendBtn.textContent = '发送验证码';
  code.wrap.appendChild(sendBtn);

  // Cloudflare Turnstile 容器
  const tsWrap = document.createElement('div');
  tsWrap.className = 'auth-turnstile';
  tsWrap.id = 'authTurnstile';

  root.appendChild(user.wrap);
  root.appendChild(pass.wrap);
  root.appendChild(email.wrap);
  root.appendChild(code.wrap);
  root.appendChild(tsWrap);

  const tip = document.createElement('div');
  tip.className = 'auth-tip';
  tip.innerHTML =
    '注册需要邮箱验证码与人机验证。<br>' +
    '验证码由站点的邮件服务发送，可能需要几十秒。';
  root.appendChild(tip);

  const submit = document.createElement('button');
  submit.type = 'button';
  submit.className = 'fw-btn primary block';
  submit.textContent = '注册';
  submit.addEventListener('click', function () {
    if (typeof form.onSubmit === 'function') form.onSubmit();
  });
  root.appendChild(submit);

  let turnstileReady = false;
  let turnstileToken = '';

  /**
   * 加载并渲染 Turnstile。
   *
   * 必须懒加载：这段脚本会往页面里插一个 iframe，只在用户真的打开
   * 注册页时才需要。站点自己有 CSP 放行 challenges.cloudflare.com。
   */
  function ensureTurnstile() {
    if (turnstileReady) return;
    turnstileReady = true;

    // 回调必须是全局函数：Turnstile 通过 window 上的名字来找
    window.__fwTurnstileDone = function (token) {
      turnstileToken = token;
    };
    window.__fwTurnstileFail = function () {
      turnstileToken = '';
    };

    if (!document.getElementById('cf-turnstile-script')) {
      const s = document.createElement('script');
      s.id = 'cf-turnstile-script';
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
      s.defer = true;
      s.onload = render;
      document.head.appendChild(s);
    } else {
      render();
    }

    function render() {
      try {
        if (!window.turnstile || typeof window.turnstile.render !== 'function') {
          return;
        }
        tsWrap.innerHTML = '';
        window.turnstile.render(tsWrap, {
          sitekey: TURNSTILE_SITEKEY,
          callback: window.__fwTurnstileDone,
          'expired-callback': window.__fwTurnstileFail,
          'error-callback': window.__fwTurnstileFail,
        });
      } catch (e) {
        console.warn('[auth] Turnstile 渲染失败', e);
      }
    }
  }

  // 发送验证码
  let countdown = 0;
  let timer = null;

  sendBtn.addEventListener('click', async function () {
    const addr = email.input.value.trim();
    if (!addr || addr.indexOf('@') === -1) {
      email.input.focus();
      return;
    }
    if (countdown > 0) return;

    sendBtn.disabled = true;
    sendBtn.textContent = '发送中…';
    try {
      const r = await api.sendEmailCode(addr, 'register');
      if (!r || r.success === false) {
        throw new Error((r && r.error) || '发送失败');
      }
      toast('验证码已发送，请查收邮箱', 'success');
      startCountdown(60);
    } catch (e) {
      toast('发送失败：' + ui.errorText(e), 'error');
      sendBtn.disabled = false;
      sendBtn.textContent = '发送验证码';
    }
  });

  function startCountdown(sec) {
    countdown = sec;
    sendBtn.textContent = countdown + 's';
    timer = setInterval(function () {
      countdown--;
      if (countdown <= 0) {
        clearInterval(timer);
        sendBtn.disabled = false;
        sendBtn.textContent = '重新发送';
        return;
      }
      sendBtn.textContent = countdown + 's';
    }, 1000);
  }

  const form = {
    el: root,
    ensureTurnstile: ensureTurnstile,
    collect: function () {
      const u = user.input.value.trim();
      const p = pass.input.value;
      const e = email.input.value.trim();
      const c = code.input.value.trim();

      if (!u) return { error: '请填写用户名' };
      if (!p) return { error: '请填写密码' };
      if (!e) return { error: '请填写邮箱' };
      if (!c) return { error: '请填写邮箱验证码' };
      if (!turnstileToken) return { error: '请先完成人机验证' };

      return {
        username: u,
        password: p,
        email: e,
        emailCode: c,
        turnstileToken: turnstileToken,
        // 蜜罐字段：正常用户看不到也不会填
        website: '',
      };
    },
  };

  return form;
}

/** 生成一个带标签的输入框 */
function inputField(label, type, id, placeholder) {
  const wrap = document.createElement('div');
  wrap.className = 'auth-field';

  const lab = document.createElement('label');
  lab.className = 'auth-label';
  lab.textContent = label;
  lab.htmlFor = id;

  const input = document.createElement('input');
  input.className = 'fw-input';
  input.type = type;
  input.id = id;
  input.placeholder = placeholder || '';
  if (type === 'password') {
    input.autocomplete = 'current-password';
    input.spellcheck = false;
  }

  wrap.appendChild(lab);
  wrap.appendChild(input);
  return { wrap: wrap, input: input };
}

async function afterLogin(data) {
  toast('登录成功：' + ((data && data.user && data.user.username) || ''), 'success');
  await bootstrap();

  const pending = state.pendingAction;
  state.pendingAction = null;
  if (typeof pending === 'function') pending();

  renderSidebar();
  renderStatus();
}

function requireLogin(next) {
  state.pendingAction = typeof next === 'function' ? next : null;
  ui.confirm('这个操作需要登录。现在登录或注册？', {
    title: '需要登录',
    okLabel: '登录 / 注册',
  }).then(function (ok) {
    if (ok) openAuth('login');
    else state.pendingAction = null;
  });
}

async function logout() {
  try {
    await api.logout();
  } catch (e) {
    // 忽略：本地状态照样清
  }
  state.user = null;
  state.drafts = [];
  state.pages = [];
  renderSidebar();
  renderStatus();
  toast('已退出登录', 'info');
}

// ============================================================
// 数据加载
// ============================================================

async function bootstrap() {
  try {
    const data = await api.bootstrap();
    state.user = (data && data.user) || null;
    if (state.user && state.user.tab_size) state.tabSize = state.user.tab_size;
  } catch (e) {
    state.user = null;
  }
}

async function loadDrafts(force) {
  if (!state.user) return;
  if (state.draftsLoading && !force) return;
  state.draftsLoading = true;
  if (state.view === 'files') renderFileTree();

  try {
    state.drafts = await api.listDrafts();
  } catch (e) {
    state.drafts = [];
    toast('草稿列表加载失败：' + ui.errorText(e), 'error');
  } finally {
    state.draftsLoading = false;
    if (state.view === 'files') renderFileTree();
  }
}

async function loadPages(force) {
  if (!state.user) return;
  if (state.pagesLoading && !force) return;
  state.pagesLoading = true;
  if (state.view === 'files') renderFileTree();

  try {
    state.pages = await api.listPages();
  } catch (e) {
    state.pages = [];
    toast('页面列表加载失败：' + ui.errorText(e), 'error');
  } finally {
    state.pagesLoading = false;
    if (state.view === 'files') renderFileTree();
  }
}

// ============================================================
// 新建草稿
// ============================================================

async function newDraft() {
  if (!state.user) {
    requireLogin(newDraft);
    return;
  }

  const name = await ui.prompt({
    title: '新建草稿',
    message: '文件名只能用英文小写字母、数字和连字符，例如 entity-2',
    placeholder: 'entity-2',
    required: true,
    okLabel: '下一步',
  });
  if (!name) return;

  const clean = name.trim().toLowerCase().replace(/\.html?$/i, '');
  if (!/^[a-z0-9-]+$/.test(clean)) {
    ui.alert('文件名只能用英文小写字母、数字和连字符。', { type: 'warn' });
    return;
  }

  const title = await ui.prompt({
    title: '页面标题',
    message: '显示在页面顶部与列表里的名字，可以用中文。',
    placeholder: '例如：第二实体',
    required: true,
    okLabel: '创建',
  });
  if (!title) return;

  try {
    const data = await api.createDraft({
      type: 'page',
      fileName: clean,
      title: title,
      tags: [],
    });
    if (!data || !data.success) {
      throw new Error((data && data.error) || '创建失败');
    }
    toast('草稿已创建', 'success');
    await loadDrafts(true);
    if (data.entry && data.entry.path) {
      openFile(data.entry.path, 'draft');
    }
  } catch (e) {
    if (e instanceof AuthError) requireLogin(newDraft);
    else ui.alert('创建失败：' + ui.errorText(e), { type: 'error' });
  }
}

// ============================================================
// 预览
// ============================================================

let previewOpen = false;

function togglePreview() {
  const tab = state.tabs.find(function (t) {
    return t.path === state.activePath;
  });
  if (!tab) {
    toast('先打开一个文件', 'warn');
    return;
  }

  previewOpen = !previewOpen;
  dom.preview.hidden = !previewOpen;
  if (previewOpen) refreshPreview();
}

function refreshPreview() {
  const tab = state.tabs.find(function (t) {
    return t.path === state.activePath;
  });
  if (!tab) return;

  const text = editor.getValue();

  // 预览用编辑器里的完整 HTML 直接渲染。
  //
  // 页面里的绝对路径（/css/common.css 等）由外壳的代理转发到线上站点，
  // 所以预览效果与真实部署基本一致。加 sandbox 属性只是为了防止脚本
  // 拿到父窗口——那是编辑器本体。
  dom.previewFrame.srcdoc = text;

  const label = dom.previewBar.querySelector('.preview-path');
  if (label) label.textContent = tab.path;
}

// ============================================================
// 资源包（应用侧）
// ============================================================
//
// 资源包里的 app 组决定编辑器的样子。加载方式与站点侧一致：从
// /__packs.json 拿清单，再按相对路径插 <link> / <script>。
//
// 注意加载顺序：包里的 CSS 会覆盖编辑器默认样式（这正是它的用途），
// 所以必须在编辑器自带样式之后插入——也就是运行时插到 head 末尾。

async function loadAppPacks() {
  let manifest;
  try {
    const res = await fetch(withToken('/__packs.json'), { cache: 'no-store' });
    // 404 是正常情况：单独的静态服务（比如自测里直接托管 dist）没有这个
    // 接口，只有应用外壳才有。静默当作"没有资源包"。
    if (!res.ok) {
      state.packs = [];
      return;
    }
    manifest = await res.json();
  } catch (e) {
    state.packs = [];
    return;
  }

  const packs = Array.isArray(manifest && manifest.packs) ? manifest.packs : [];
  state.packs = packs;

  const usable = packs.filter(function (p) {
    return !p.error;
  });

  for (const pack of usable) {
    const appCss = (pack.app && Array.isArray(pack.app.css)) ? pack.app.css : [];
    const appJs = (pack.app && Array.isArray(pack.app.js)) ? pack.app.js : [];

    for (const rel of appCss) {
      await insertStyle(pack.id, rel);
    }
    for (const rel of appJs) {
      await insertScript(pack.id, rel);
    }
  }

  const applied = usable.filter(function (p) {
    return (
      (p.app && ((p.app.css || []).length || (p.app.js || []).length))
    );
  });

  if (applied.length) {
    toast('已加载 ' + applied.length + ' 个资源包', 'info');
  }
}

function packUrl(packId, rel) {
  const segments = String(rel)
    .split('/')
    .map(function (s) {
      return encodeURIComponent(s);
    })
    .join('/');
  // 带令牌：<link>/<script> 设不了请求头
  return withToken('/__packs/' + encodeURIComponent(packId) + '/' + segments);
}

function insertStyle(packId, rel) {
  return new Promise(function (resolve) {
    const href = packUrl(packId, rel);
    if (document.querySelector('link[data-fw-pack="' + href + '"]')) {
      resolve(true);
      return;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.setAttribute('data-fw-pack', href);
    link.onload = function () {
      resolve(true);
    };
    link.onerror = function () {
      toast('资源包样式加载失败：' + rel, 'warn');
      resolve(false);
    };
    document.head.appendChild(link);
  });
}

function insertScript(packId, rel) {
  return new Promise(function (resolve) {
    const src = packUrl(packId, rel);
    if (document.querySelector('script[data-fw-pack="' + src + '"]')) {
      resolve(true);
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.setAttribute('data-fw-pack', src);
    script.setAttribute('data-fw-pack-id', packId);
    script.onload = function () {
      resolve(true);
    };
    script.onerror = function () {
      toast('资源包脚本加载失败：' + rel, 'warn');
      resolve(false);
    };
    document.head.appendChild(script);
  });
}

/** 资源包面板：列出已加载 / 加载失败的包 */
function renderPacks() {
  const body = dom.sidebarBody;
  body.innerHTML = '';

  const packs = state.packs || [];
  if (!packs.length) {
    body.appendChild(hint('resourcepacks 目录里还没有资源包。'));
    const tip = document.createElement('div');
    tip.className = 'side-hint';
    tip.textContent =
      '从下载中心下载的资源会自动放进应用目录下的 resourcepacks/，' +
      '也可以手动把 zip 拖进去，然后点下面的按钮重载。';
    body.appendChild(tip);
  }

  packs.forEach(function (p) {
    const row = document.createElement('div');
    row.className = 'pack-row' + (p.error ? ' error' : '');

    const title = document.createElement('div');
    title.className = 'pack-title';
    title.textContent = p.name || p.id;
    row.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'pack-meta';
    const bits = [];
    if (p.version) bits.push('v' + p.version);
    if (p.author) bits.push(p.author);
    if (p.app && (p.app.css || []).length + (p.app.js || []).length) bits.push('编辑器');
    if (p.site && (p.site.css || []).length + (p.site.js || []).length) bits.push('站点');
    meta.textContent = bits.join(' · ') || p.source || '';
    row.appendChild(meta);

    if (p.error) {
      const err = document.createElement('div');
      err.className = 'pack-error';
      err.textContent = p.error;
      row.appendChild(err);
    } else if (p.description) {
      const desc = document.createElement('div');
      desc.className = 'pack-desc';
      desc.textContent = p.description;
      row.appendChild(desc);
    }

    body.appendChild(row);
  });

  const actions = document.createElement('div');
  actions.className = 'side-actions';

  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'btn block';
  reload.textContent = '重载资源包';
  reload.addEventListener('click', async function () {
    reload.disabled = true;
    reload.textContent = '重载中…';
    try {
      await loadAppPacks();
      renderPacks();
      // 样式可能变了，让 Monaco 重新测量
      if (editor) editor.layout();
      toast('资源包已重载（部分样式需重启应用才完全生效）', 'info');
    } finally {
      reload.disabled = false;
      reload.textContent = '重载资源包';
    }
  });
  actions.appendChild(reload);
  body.appendChild(actions);
}

// ============================================================
// 侧栏视图切换
// ============================================================

function renderSidebar() {
  if (state.view === 'packs') {
    dom.sidebarTitle.textContent = '资源包';
    dom.filter.parentElement.hidden = true;
    renderPacks();
    return;
  }

  const isFiles = state.view === 'files';
  dom.sidebarTitle.textContent = isFiles ? '资源管理器' : '历史版本';
  dom.filter.parentElement.hidden = !isFiles;

  if (isFiles) renderFileTree();
  else renderHistory();
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('.actbar-btn').forEach(function (b) {
    b.classList.toggle('active', b.dataset.view === view);
  });
  renderSidebar();
  if (view === 'history' && state.historyPath && !state.history.length) loadHistory();
}

// ============================================================
// 欢迎页
// ============================================================

function showWelcome() {
  dom.welcome.hidden = false;
  if (editor) dom.editorHost.classList.add('has-welcome');
}

function hideWelcome() {
  dom.welcome.hidden = true;
  dom.editorHost.classList.remove('has-welcome');
  if (editor) setTimeout(function () {
    editor.layout();
  }, 0);
}

// ============================================================
// 快捷键
// ============================================================

function bindShortcuts() {
  document.addEventListener('keydown', function (e) {
    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrent();
      return;
    }

    if (mod && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      setView('files');
      dom.filter.focus();
      return;
    }

    if (mod && e.shiftKey && e.key.toLowerCase() === 't') {
      e.preventDefault();
      toggleTheme();
      return;
    }

    if (mod && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      togglePreview();
      return;
    }

    if (mod && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      if (state.activePath) closeTab(state.activePath);
      return;
    }

    // Ctrl+Tab 切换标签
    if (mod && e.key === 'Tab') {
      e.preventDefault();
      if (state.tabs.length > 1) {
        const idx = state.tabs.findIndex(function (t) {
          return t.path === state.activePath;
        });
        const next = state.tabs[(idx + 1) % state.tabs.length];
        if (next) activateTab(next.path);
      }
      return;
    }

    if (e.key === 'F2' && state.view === 'files') {
      e.preventDefault();
      dom.filter.focus();
      return;
    }
  });

  // 有未保存修改时离开页面要拦一下
  window.addEventListener('beforeunload', function (e) {
    const dirty = state.tabs.some(function (t) {
      return t.dirty;
    });
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// ============================================================
// 启动
// ============================================================

async function main() {
  cacheDom();
  applyTheme();

  // 向宿主索取当前主题。
  //
  // 不能等宿主主动推：它可能在编辑器页面还没加载完时就推过一次
  // （那时 window.__fwApplyHostTheme 还不存在，消息丢失），
  // 结果是编辑器停在系统偏好的默认值上。
  requestHostTheme();

  editor = createEditor(dom.editorHost, {
    tabSize: state.tabSize,
    theme: state.theme,
    onChange: function (path) {
      markDirty(path);
    },
    onLockBlocked: function () {
      setStatusFlash('该行已锁定');
    },
  });

  dom.filter.addEventListener('input', function () {
    state.filter = dom.filter.value;
    renderFileTree();
  });

  document.querySelectorAll('.actbar-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const view = btn.dataset.view;
      if (view === 'new') newDraft();
      else if (view === 'login') (state.user ? logout() : openAuth('login'));
      else if (view === 'refresh') {
        loadDrafts(true);
        loadPages(true);
        if (state.historyPath) loadHistory();
      } else setView(view);
    });
  });

  document.getElementById('btnPreview').addEventListener('click', togglePreview);
  document.getElementById('btnFormat').addEventListener('click', async function () {
    try {
      await editor.format();
    } catch (e) {
      toast('这个文件不支持自动格式化', 'warn');
    }
  });

  document.getElementById('welcomeLogin').addEventListener('click', function () {
    state.user ? setView('files') : openAuth('login');
  });

  bindShortcuts();

  await bootstrap();

  // 资源包要在编辑器起来之后再装：包里的样式是用来覆盖默认样式的，
  // 必须排在自带样式后面。失败不影响使用，所以不 await 它的错误。
  await loadAppPacks().catch(function (e) {
    console.warn('[packs] 加载失败', e);
  });

  // 登录用户默认展开文件列表
  if (state.user) {
    await Promise.all([loadDrafts(), loadPages()]);
  }

  renderSidebar();
  renderStatus();
  showWelcome();

  // 支持 ?path=/drafts/x.html 直接打开
  const params = new URLSearchParams(location.search);
  const target = params.get('path');
  if (target) {
    if (!state.user) {
      requireLogin(function () {
        openFile(target, isDraftPath(target) ? 'draft' : 'page');
      });
    } else {
      openFile(target, isDraftPath(target) ? 'draft' : 'page');
    }
  }

  // 测试句柄：自测脚本据此驱动编辑器做骨架锁定的验证。
  // 只在非生产构建里挂出去——见 build.mjs 的 DEV_HOOKS 定义。
  if (typeof __FW_DEV_HOOKS__ !== 'undefined' && __FW_DEV_HOOKS__) {
    window.__editorTest = editor;
    window.__fwState = state;
  }

  window.addEventListener('resize', function () {
    if (editor) editor.layout();
  });
}

// 供外壳在下载完新资源包后调用（见 Program.cs 的 OnPacksChanged）
window.__fwReloadPacks = async function () {
  try {
    await loadAppPacks();
    if (state.view === 'packs') renderPacks();
    if (editor) editor.layout();
    toast('资源包已更新', 'info');
  } catch (e) {
    console.warn('[packs] 重载失败', e);
  }
};

/**
 * 宿主要求重新读一次会话（见 Program.cs 的 ShowEditorAsync）。
 *
 * 场景：用户在维基窗口登录了，切到编辑器 —— 此时宿刚刚把 Cookie
 * 同步给代理，编辑器需要重新问一次 /api/bootstrap 才知道"已登录"。
 *
 * 不需要刷新页面：bootstrap 成功后直接更新侧栏与状态栏即可。
 */
window.__fwReloadSession = async function () {
  try {
    const before = state.user ? state.user.id : null;
    await bootstrap();
    const after = state.user ? state.user.id : null;

    // 登录状态变了才重绘并拉数据，避免每次切视图都全量刷新
    if (before !== after) {
      if (state.user) {
        await Promise.all([loadDrafts(), loadPages()]);
      } else {
        state.drafts = [];
        state.pages = [];
      }
      renderSidebar();
      renderStatus();
    }
  } catch (e) {
    console.warn('[session] 重新读取登录状态失败', e);
  }
};

/**
 * 宿主推送主题（见 Program.cs 的 PushThemeToEditor）。
 *
 * 收到的是一整套**算好的色值**，不是一个"深色/浅色"标签 ——
 * 因为用户可能设了自定义颜色（紫色、绿色…），编辑器要跟着变，
 * 而不只是切换明暗。
 *
 * 做法是直接覆盖根元素上的 CSS 变量。编辑器自己的样式全部引用这些
 * 变量，所以一处覆盖就能让整个界面跟着变。
 */
window.__fwApplyHostTheme = function (theme) {
  if (!theme) return;


  try {
    const root = document.documentElement;
    const map = {
      '--bg-body': theme.bg,
      '--bg-wrapper': theme.bg,
      '--bg-content': theme.bg,
      '--bg-sidebar': theme.bg,
      '--bg-nav': theme.bg,
      '--bg-card': theme.bg,
      '--nav-hover-bg': theme.bgHover,
      '--nav-active-bg': theme.bgHover,
      '--text-primary': theme.text,
      '--text-secondary': theme.textMuted,
      '--text-muted': theme.textMuted,
      '--text-link': theme.textMuted,
      '--border-main': theme.border,
      '--border-light': theme.border,
      '--border-hover': theme.textMuted,
    };

    Object.keys(map).forEach(function (k) {
      if (map[k]) root.style.setProperty(k, map[k]);
    });

    // Monaco 用主题名而不是 CSS 变量，只能按明暗分两档。
    // 自定义颜色在编辑器里的体现是"界面跟着变"，代码高亮仍是两套之一 ——
    // 给 Monaco 传任意色值需要生成完整的 token 规则，代价远超收益。
    state.theme = theme.isLight ? 'light' : 'dark';
    if (editor) editor.setTheme(state.theme);
    root.setAttribute('data-theme', state.theme);

    renderStatus();
  } catch (e) {
    console.warn('[theme] 应用宿主主题失败', e);
  }
};

// 宿主可能在编辑器页面加载完成之前就推过主题（那时这个函数还不存在）。
// 主动去要一次，避免停在系统偏好的默认值上。
function requestHostTheme() {
  try {
    if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
      window.chrome.webview.postMessage({ type: 'fw:need-theme' });
    }
  } catch (e) {}
}

main().catch(function (e) {
  console.error('[editor] 启动失败', e);
  document.body.innerHTML =
    '<div style="padding:40px;font-family:sans-serif;color:#c0c0c0;background:#141414;height:100vh">' +
    '<h2>编辑器启动失败</h2><pre style="white-space:pre-wrap">' +
    String(e && e.stack ? e.stack : e) +
    '</pre></div>';
});

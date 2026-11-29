// 命令注册：所有"能被触发的动作"都集中在这里
//
// 改造前这些动作是 app.js 里的具名函数，由界面各处直接调用：
//   保存 → saveCurrent()      关标签 → closeTab()     主题 → toggleTheme()
// 于是每个界面都得知道"该调哪个函数"，而同一个动作在多处出现时容易走样。
//
// 现在界面只认命令 id。加一个动作 = 在这里注册一条；改它的实现 = 只改这里。
//
// 每个命令的 metadata 会被命令面板读到，所以 label / category / keybinding
// 要写清楚——它们直接决定用户在 Ctrl+Shift+P 里看到什么。

import { ICommandService } from '../platform/commands.js';
import { IAuthService } from '../services/auth.js';
import { IDocumentService } from '../services/document.js';
import { IWorkbenchService } from '../services/workbench.js';
import { IThemeService } from '../services/theme.js';
import { IPackService } from '../services/packs.js';
import { IHostBridgeService } from '../services/host-bridge.js';
import { INotificationService, errorText } from '../platform/notification.js';
import { AuthError } from '../api.js';
import { baseName, isDraftPath, normalizePath } from '../skeleton.js';
import { findComponent } from './components.js';

/**
 * 注册全部命令。
 *
 * context 由启动器传入，装的是"界面句柄"——命令需要驱动界面的部分
 * （例如保存后刷新预览、切换侧栏视图）。这比让服务反向依赖视图干净。
 */
export function registerCommands(services, context) {
  const commands = services.get(ICommandService);

  const reg = (id, handler, meta) => commands.registerCommand(id, handler, meta);

  // ============================================================
  // 文件
  // ============================================================

  reg(
    'workbench.action.files.save',
    async () => {
      const workbench = services.get(IWorkbenchService);
      const docs = services.get(IDocumentService);
      const auth = services.get(IAuthService);
      const notify = services.get(INotificationService);

      const tab = workbench.activeTab;
      if (!tab) {
        notify.warn('没有打开的文件');
        return;
      }
      if (tab.virtual) {
        notify.warn('历史版本是只读快照，不能保存');
        return;
      }
      if (tab.kind === 'readonly') {
        notify.warn('这个文件以只读方式打开');
        return;
      }

      const editor = context.getEditor();
      if (!editor) return;

      context.flash('保存中…');

      try {
        const text = editor.getValue();
        const result = await docs.write(tab.path, text);

        editor.markSaved();
        workbench.markSaved(tab.path);

        if (result.unchanged) {
          // 内容没变：服务端不会产生新提交，就不该说"已保存"
          context.flash('没有改动');
          notify.info('内容和云端一致，无需保存。');
        } else {
          context.flash('已保存');
          notify.success('已保存。Cloudflare Pages 约 1 分钟后完成部署。');
        }

        // 草稿保存后刷新状态（可能撤回审核）
        if (isDraftPath(tab.path)) docs.loadDrafts(true);
        if (context.preview && context.preview.isOpen) context.preview.refresh();
      } catch (e) {
        if (e instanceof AuthError) {
          // 会话过期：挂起这次保存，交给站点登录；登录完回到编辑器后会补做
          auth.setPendingAction(() => {
            commands.executeCommand('workbench.action.files.save');
          });
          services.get(IHostBridgeService).requestSiteAuth('login');
          return;
        }

        if (e && e.status === 409) {
          const ok = await notify.confirm(
            '保存被拒绝：这个文件已经被别人改过了。\n\n' +
              '继续覆盖会丢掉对方的修改。建议先重新载入最新版本，把你要的改动搬过去。\n\n' +
              '是否现在重新载入（你的本地修改会丢失）？',
            { title: '保存冲突', type: 'danger', okLabel: '重新载入', cancelLabel: '保留我的修改' },
          );
          if (ok) await commands.executeCommand('workbench.action.files.reload');
        } else {
          notify.alert('保存失败：' + errorText(e), { type: 'error' });
        }
      } finally {
        context.flash('');
      }
    },
    { label: '保存文件', category: '文件', keybinding: 'Ctrl+S' },
  );

  reg(
    'workbench.action.files.reload',
    async () => {
      const workbench = services.get(IWorkbenchService);
      const docs = services.get(IDocumentService);
      const notify = services.get(INotificationService);
      const editor = context.getEditor();

      const tab = workbench.activeTab;
      if (!tab || !editor) return;

      try {
        const data = await docs.read(tab.path, isDraftPath(tab.path) ? 'draft' : 'page');
        editor.reload(tab.path, data.content);
        workbench.markSaved(tab.path);
        notify.info('已重新载入最新内容');
      } catch (e) {
        notify.alert('重新载入失败：' + errorText(e), { type: 'error' });
      }
    },
    { label: '重新载入文件', category: '文件' },
  );

  reg(
    'workbench.action.openFile',
    async (_accessor, path, source) => {
      await context.openFile(path, source);
    },
    { label: '打开文件', category: '文件' },
  );

  reg(
    'workbench.action.openRevision',
    async (_accessor, rev, isLatest) => {
      const docs = services.get(IDocumentService);
      const notify = services.get(INotificationService);
      const workbench = services.get(IWorkbenchService);

      const path = context.getHistoryPath();
      if (!path) return;

      try {
        const content = await docs.readRevision(path, rev.sha);
        const label = '历史 · ' + baseName(path) + ' @ ' + String(rev.sha).slice(0, 7);
        context.openTab(label, content, 'readonly', { virtual: true });
        void isLatest;
        notify.info('已打开历史版本（只读）');
        void workbench;
      } catch (e) {
        notify.alert('打开历史版本失败：' + errorText(e), { type: 'error' });
      }
    },
    { label: '打开历史版本', category: '文件' },
  );

  reg(
    'workbench.action.newDraft',
    async () => {
      await context.newDraft();
    },
    { label: '新建草稿', category: '文件' },
  );

  reg(
    'workbench.action.refreshFiles',
    async () => {
      const docs = services.get(IDocumentService);
      await docs.loadAll(true);
      context.reloadHistory();
    },
    { label: '刷新文件列表', category: '文件' },
  );

  // ============================================================
  // 标签页
  // ============================================================

  reg(
    'workbench.action.activateTab',
    async (_accessor, path) => {
      context.activateTab(path);
    },
    { label: '切换到标签', category: '视图' },
  );

  reg(
    'workbench.action.closeTab',
    async (_accessor, path) => {
      await context.closeTab(path);
    },
    { label: '关闭标签', category: '视图', keybinding: 'Ctrl+W' },
  );

  reg(
    'workbench.action.nextTab',
    async () => {
      const workbench = services.get(IWorkbenchService);
      const next = workbench.nextTab();
      if (next) context.activateTab(next);
    },
    { label: '下一个标签', category: '视图', keybinding: 'Ctrl+Tab' },
  );

  reg(
    'workbench.action.previousTab',
    async () => {
      const workbench = services.get(IWorkbenchService);
      const prev = workbench.previousTab();
      if (prev) context.activateTab(prev);
    },
    { label: '上一个标签', category: '视图' },
  );

  // ============================================================
  // 视图
  // ============================================================

  reg(
    'workbench.action.showFiles',
    async () => {
      context.setView('files');
      context.focusFilter();
    },
    { label: '显示资源管理器', category: '视图', keybinding: 'Ctrl+O' },
  );

  reg(
    'workbench.action.showHistory',
    async () => {
      context.setView('history');
    },
    { label: '显示历史版本', category: '视图' },
  );

  reg(
    'workbench.action.showPacks',
    async () => {
      context.setView('packs');
    },
    { label: '显示资源包', category: '视图' },
  );

  reg(
    'workbench.action.showComponents',
    async () => {
      context.setView('components');
    },
    { label: '显示组件库', category: '视图' },
  );

  // ============================================================
  // 组件插入
  // ============================================================

  reg(
    'workbench.action.insertComponent',
    async (_accessor, componentId) => {
      const notify = services.get(INotificationService);
      const workbench = services.get(IWorkbenchService);
      const editor = context.getEditor();

      const component = findComponent(componentId);
      if (!component) {
        notify.warn('找不到组件：' + componentId);
        return;
      }

      const tab = workbench.activeTab;
      if (!tab) {
        notify.warn('先打开一个文件');
        return;
      }
      if (tab.kind === 'readonly' || tab.virtual) {
        notify.warn('这个文件是只读的');
        return;
      }
      if (!editor) return;

      const ok = editor.insert(component.snippet, {
        cursor: component.cursor,
        anchor: component.anchor,
      });

      if (ok) {
        // 插完给一句反馈：片段可能插在视口外，没有提示会以为没生效。
        // 提示里带组件名，用户才能确认"插的是我以为的那个"。
        context.flash('已插入 ' + component.name);
      } else {
        notify.warn('插入失败：当前文件不能编辑');
      }
    },
    { label: '插入组件', category: '组件' },
  );

  reg(
    'workbench.action.togglePreview',
    async () => {
      const open = context.preview ? context.preview.toggle() : false;
      if (!open && context.preview && !context.preview.isOpen) {
        // toggle 里因为"没有活动标签"而没打开发送
        const workbench = services.get(IWorkbenchService);
        if (!workbench.activeTab) {
          services.get(INotificationService).warn('先打开一个文件');
        }
      }
    },
    { label: '切换预览', category: '视图', keybinding: 'Ctrl+P' },
  );

  reg(
    'workbench.action.toggleTheme',
    async () => {
      services.get(IThemeService).toggle();
      context.renderStatus();
    },
    { label: '切换深浅色主题（本次会话）', category: '视图', keybinding: 'Ctrl+Shift+T' },
  );

  reg(
    'workbench.action.formatDocument',
    async () => {
      const editor = context.getEditor();
      const notify = services.get(INotificationService);
      if (!editor) return;
      try {
        await editor.format();
      } catch (e) {
        notify.warn('这个文件不支持自动格式化');
      }
    },
    { label: '格式化文档', category: '视图', keybinding: 'Shift+Alt+F' },
  );

  // ============================================================
  // 账号
  // ============================================================
  //
  // 登录 / 注册不在编辑器里实现，一律交给站点。
  //
  // 理由见 services/host-bridge.js 的 requestSiteAuth：编辑器与站点不同源，
  // 自己维护一套登录 UI 等于把站点的认证逻辑复制一份，然后各自演进 ——
  // 曾经就是这么做的，结果是站点的邮箱登录、协议勾选、邮箱可用性校验
  // 在编辑器里全都没有，只有最基础的用户名 + 密码。
  //
  // 现在点「登录」= 宿主切到维基视图 + 调站点 fw.openAuth()，
  // 用户看到的是网站同一个登录框。

  reg(
    'workbench.action.login',
    async () => {
      const host = services.get(IHostBridgeService);
      const notify = services.get(INotificationService);

      if (host.requestSiteAuth('login')) return;

      // 不在宿主里（浏览器直接打开 dist）：给出明确的下一步，
      // 而不是弹一个和网站长得不一样的假登录框。
      notify.alert('请先在网站页面上登录，然后回到编辑器。', {
        title: '需要登录',
      });
    },
    { label: '登录（使用网站账号）', category: '账号' },
  );

  reg(
    'workbench.action.register',
    async () => {
      const host = services.get(IHostBridgeService);
      const notify = services.get(INotificationService);

      if (host.requestSiteAuth('register')) return;
      notify.alert('请先在网站页面上注册，然后回到编辑器登录。', {
        title: '注册账号',
      });
    },
    { label: '注册账号（使用网站）', category: '账号' },
  );

  reg(
    'workbench.action.logout',
    async () => {
      const host = services.get(IHostBridgeService);
      const notify = services.get(INotificationService);
      const workbench = services.get(IWorkbenchService);
      const docs = services.get(IDocumentService);

      // 退出前先把编辑器自己的状态收干净：未保存的改动丢弃要用户点头
      if (workbench.hasDirty) {
        const ok = await notify.confirm(
          '还有未保存的修改。退出登录会关闭这些文件，确定继续？',
          { title: '退出登录', type: 'warn', okLabel: '退出并放弃修改' },
        );
        if (!ok) return;
      }

      docs.clear();
      workbench.clear();

      // 会话归站点所有，退出必须由站点执行
      if (host.requestSiteLogout()) return;

      const auth = services.get(IAuthService);
      await auth.logout();
      notify.info('已退出登录');
    },
    { label: '退出登录', category: '账号' },
  );

  reg(
    'workbench.action.openProfile',
    async () => {
      const auth = services.get(IAuthService);
      if (!auth.user || auth.user.id == null) return;
      services
        .get(IHostBridgeService)
        .openExternal('/users/' + encodeURIComponent(auth.user.id));
    },
    { label: '打开个人主页', category: '账号' },
  );

  // ============================================================
  // 资源包
  // ============================================================

  reg(
    'workbench.action.reloadPacks',
    async () => {
      const packs = services.get(IPackService);
      try {
        await packs.load();
        context.renderStatus();
        context.relayout();
      } catch (e) {
        console.warn('[packs] 重载失败', e);
      }
    },
    { label: '重新加载资源包', category: '资源包' },
  );

  // ============================================================
  // 命令面板
  // ============================================================

  reg(
    'workbench.action.showCommands',
    async () => {
      context.showCommandPalette();
    },
    { label: '显示所有命令', category: '视图', keybinding: 'Ctrl+Shift+P' },
  );

  void normalizePath;
}

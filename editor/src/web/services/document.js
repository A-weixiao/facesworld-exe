// 服务层：文档（草稿、页面、历史）
//
// 承上启下的位置：往上给界面提供"打开/保存/列表"，往下包住 api.js 与
// skeleton.js 的载荷构造。
//
// 改造前这些逻辑直接长在 app.js 里：openFile 既管取数、又管判断权限、
// 又管开标签；saveCurrent 既取编辑器内容、又构载荷、又处理 409 冲突、
// 又弹提示。任何一个环节想改都得动那个 700 行的函数。
//
// 拆出来之后，界面对文档只做三件事：subscribe 事件、调命令、读列表。

import { createDecorator } from '../core/instantiation.js';
import { Emitter } from '../core/event.js';
import { api } from '../api.js';
import { buildSavePayload, isThemeCss, normalizePath } from '../skeleton.js';
import { IAuthService } from './auth.js';
import { INotificationService } from '../platform/notification.js';

export const IDocumentService = createDecorator('documentService');

export class DocumentService {
  constructor(authService, notificationService) {
    this._auth = authService;
    this._notify = notificationService;

    this._drafts = [];
    this._pages = [];
    this._draftsLoading = false;
    this._pagesLoading = false;

    this._onDidChangeLists = new Emitter();
    /** 草稿/页面列表变化。payload: { drafts, pages } */
    this.onDidChangeLists = this._onDidChangeLists.event;

    this._onDidChangeLoading = new Emitter();
    this.onDidChangeLoading = this._onDidChangeLoading.event;
  }

  get drafts() {
    return this._drafts;
  }

  get pages() {
    return this._pages;
  }

  get draftsLoading() {
    return this._draftsLoading;
  }

  get pagesLoading() {
    return this._pagesLoading;
  }

  /** 当前用户可编辑的草稿。站长能看到全部。 */
  editableDrafts() {
    const user = this._auth.user;
    if (!user) return [];
    return this._drafts.filter((d) => this._auth.canEditAuthor(d.authorId));
  }

  /** 当前用户可编辑的正式页面。 */
  editablePages() {
    const user = this._auth.user;
    if (!user) return [];
    return this._pages.filter((p) => this._auth.canEditAuthor(p.authorId));
  }

  /** 按路径查记录（判断权限时用）。 */
  findRecord(path) {
    const normalized = normalizePath(path);
    const d = this._drafts.find((x) => normalizePath(x.path) === normalized);
    if (d) return { kind: 'draft', record: d };
    const p = this._pages.find((x) => normalizePath(x.path) === normalized);
    if (p) return { kind: 'page', record: p };
    return null;
  }

  async loadDrafts(force) {
    if (!this._auth.user) return;
    if (this._draftsLoading && !force) return;

    this._draftsLoading = true;
    this._onDidChangeLoading.fire({ drafts: true, pages: this._pagesLoading });

    try {
      this._drafts = await api.listDrafts();
    } catch (e) {
      this._drafts = [];
      this._notify.error('草稿列表加载失败：' + (e && e.message ? e.message : e));
    } finally {
      this._draftsLoading = false;
      this._onDidChangeLoading.fire({ drafts: false, pages: this._pagesLoading });
      this._onDidChangeLists.fire({ drafts: this._drafts, pages: this._pages });
    }
  }

  async loadPages(force) {
    if (!this._auth.user) return;
    if (this._pagesLoading && !force) return;

    this._pagesLoading = true;
    this._onDidChangeLoading.fire({ drafts: this._draftsLoading, pages: true });

    try {
      this._pages = await api.listPages();
    } catch (e) {
      this._pages = [];
      this._notify.error('页面列表加载失败：' + (e && e.message ? e.message : e));
    } finally {
      this._pagesLoading = false;
      this._onDidChangeLoading.fire({ drafts: this._draftsLoading, pages: false });
      this._onDidChangeLists.fire({ drafts: this._drafts, pages: this._pages });
    }
  }

  async loadAll(force) {
    await Promise.all([this.loadDrafts(force), this.loadPages(force)]);
  }

  /** 清空（退出登录时）。 */
  clear() {
    this._drafts = [];
    this._pages = [];
    this._onDidChangeLists.fire({ drafts: [], pages: [] });
  }

  /**
   * 读取一个文档。
   *
   * 返回值统一成 { content, kind, canEdit }：
   *   kind     'page' | 'theme'
   *   canEdit  界面据此决定标签是「可编辑」还是「只读」
   *
   * 权限判断留在这里而不是界面：界面不该知道"作者 id 相等就能改"这种规则。
   */
  async read(path, source) {
    const normalized = normalizePath(path);

    // 板式 CSS 走 theme-content 接口，它自己会回 canEdit
    if (isThemeCss(normalized)) {
      const data = await api.getThemeContent(normalized.replace(/^\//, ''));
      if (!data || typeof data.content !== 'string') {
        throw new Error((data && data.error) || '读取失败');
      }
      return { content: data.content, kind: 'theme', canEdit: data.canEdit !== false };
    }

    // 正式页面：非作者只能读原始源码
    const found = this.findRecord(normalized);
    const canEdit = found ? this._auth.canEditAuthor(found.record.authorId) : false;

    if (source === 'page' && !canEdit) {
      const text = await api.getPageSource(normalized.replace(/^\//, ''));
      return { content: text, kind: 'page', canEdit: false };
    }

    const data = await api.getPageContent(normalized.replace(/^\//, ''));
    if (!data || typeof data.content !== 'string') {
      throw new Error((data && data.error) || '读取失败');
    }
    return { content: data.content, kind: 'page', canEdit: true };
  }

  /**
   * 保存一个文档。
   *
   * 两条路径：板式 CSS 整篇写；页面走区间载荷（只提交 style/editable）。
   * 区间构造在 skeleton.buildSavePayload 里，它是纯函数，可单测。
   */
  async write(path, text) {
    const normalized = normalizePath(path);

    if (isThemeCss(normalized)) {
      const r = await api.saveThemeContent(normalized.replace(/^\//, ''), text);
      if (!r || r.success === false) throw new Error((r && r.error) || '保存失败');
      return { mode: 'theme' };
    }

    const built = buildSavePayload(normalized.replace(/^\//, ''), text);
    const r = await api.savePage(built.payload);
    if (!r || r.success === false) throw new Error((r && r.error) || '保存失败');

    // 服务端现在会在"内容没变"时回 unchanged。界面据此不提示"已保存"，
    // 免得用户以为产生了新版本。
    return { mode: built.mode, unchanged: r.unchanged === true };
  }

  async listHistory(path, limit) {
    const data = await api.listHistory(String(path).replace(/^\//, ''), limit || 40);
    return (data && data.revisions) || [];
  }

  async readRevision(path, sha) {
    const data = await api.getRevision(String(path).replace(/^\//, ''), sha);
    return data && data.content;
  }

  /** 新建草稿。 */
  async createDraft(payload) {
    return api.createDraft(payload);
  }

  dispose() {
    this._onDidChangeLists.dispose();
    this._onDidChangeLoading.dispose();
  }
}

DocumentService.deps = [IAuthService, INotificationService];

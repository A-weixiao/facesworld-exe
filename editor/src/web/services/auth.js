// 服务层：账号
//
// 改造前，登录状态是 app.js 里的 `state.user`，由 bootstrap() 直接写，
// 而 bootstrap() 又被 8 个地方各调一次。谁都能改 state.user，改完还得
// 自己记得调 renderSidebar() + renderStatus()。
//
// 现在这里只有一个写入口 `_setUser`，变更通过事件广播。界面订阅即可，
// 不必知道"登录是怎么发生的"。

import { createDecorator } from '../core/instantiation.js';
import { Emitter } from '../core/event.js';
import { ApiError, AuthError, api } from '../api.js';

export const IAuthService = createDecorator('authService');

export class AuthService {
  constructor() {
    this._user = null;
    this._tabSize = 2;
    this._onDidChangeUser = new Emitter();
    /** 用户变化事件。payload: { user, previous } */
    this.onDidChangeUser = this._onDidChangeUser.event;

    // 登录后待执行的动作（例如"点了保存才发现没登录"）
    this._pendingAction = null;
  }

  get user() {
    return this._user;
  }

  get isLoggedIn() {
    return !!this._user;
  }

  get isOwner() {
    return !!(this._user && this._user.is_owner);
  }

  /** 编辑器缩进宽度，取自账号偏好。 */
  get tabSize() {
    return this._tabSize;
  }

  /** 判断某个作者 id 是不是当前用户（站长视为可以编辑任何人的）。 */
  canEditAuthor(authorId) {
    if (!this._user) return false;
    if (this._user.is_owner) return true;
    return authorId != null && authorId === this._user.id;
  }

  _setUser(user) {
    const previous = this._user;
    const prevId = previous ? previous.id : null;
    const nextId = user ? user.id : null;
    this._user = user || null;

    if (user && user.tab_size) this._tabSize = user.tab_size;

    if (prevId !== nextId || !previous !== !user) {
      this._onDidChangeUser.fire({ user: this._user, previous: previous });
    }
  }

  /** 从服务端重新读取当前用户。失败时视为未登录——不是把错误往上抛。 */
  async refresh() {
    try {
      const data = await api.bootstrap();
      this._setUser((data && data.user) || null);
    } catch (e) {
      // 未登录时 /api/account/bootstrap 正常返回 { user: null }，走到这里说明真的出错了
      this._setUser(null);
    }
    return this._user;
  }

  /**
   * 退出登录。
   *
   * 只在**非宿主**环境（浏览器直接打开 dist）下由命令直接调用 ——
   * 那时没有维基 WebView 可以代为登出，只能自己打一次 /api/account/logout。
   * 在桌面应用里，退出由站点执行（见 host-bridge 的 requestSiteLogout），
   * 因为会话 Cookie 归站点所有，删本地副本没有意义。
   */
  async logout() {
    try {
      await api.logout();
    } catch (e) {
      // 服务端登出失败也照样清本地态：用户点了退出就该退出
    }
    this._setUser(null);
  }

  // 说明：这里**不再有** login / register / sendEmailCode。
  //
  // 编辑器的登录注册交给站点（host-bridge.requestSiteAuth），
  // 所以这几个方法失去了唯一调用方。留着它们会让人误以为
  // "编辑器也能自己登录"，从而在别处重新长出一套认证 UI ——
  // 这正是这次要消掉的重复。

  // ---------- 待执行动作 ----------
  //
  // 场景：用户未登录时点了「保存」。我们先弹登录框，登录成功后再把保存
  // 补上，而不是让用户自己重按一次。

  setPendingAction(fn) {
    this._pendingAction = typeof fn === 'function' ? fn : null;
  }

  takePendingAction() {
    const fn = this._pendingAction;
    this._pendingAction = null;
    return fn;
  }

  dispose() {
    this._onDidChangeUser.dispose();
  }
}

// 让服务容器能按装饰器解析
AuthService.deps = [];

export { ApiError, AuthError };

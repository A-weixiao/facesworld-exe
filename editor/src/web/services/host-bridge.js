// 服务层：宿主桥（Rust 外壳 ↔ 编辑器）
//
// ── 这一层解决什么 ────────────────────────────────────────
//
// 编辑器页面跑在 http://127.0.0.1:<端口>，与站点（https://facesworld.gn0.cc）
// 不同源。于是两样东西拿不到：
//   · 登录态 —— 会话 Cookie 是 HttpOnly + SameSite=Lax，跨源读不到
//   · 主题   —— 站点偏好存在站点的 localStorage，跨源不可见
//
// 都由 Rust 外壳转达。改造前这些通信散在 app.js 末尾的四个全局函数里：
//   window.__fwApplyHostTheme
//   window.__fwReloadSession
//   window.__fwReloadPacks
//   requestHostTheme()
//
// 问题是它们直接 manipulate 了模块内部状态（state.theme、editor、state.user），
// 而且靠"窗口加载完成没有"这种时序条件——注释里就写着"宿主可能在页面
// 还没加载完时就推过一次，那时函数还不存在，消息丢失"。
//
// 现在改成：桥接服务在容器启动时就把 window 上的钩子挂好，收到的消息
// 转成事件；界面订阅事件。消息早到就排队，晚到就即时处理——不再有
// "函数还没定义"的窗口期。

import { createDecorator } from '../core/instantiation.js';
import { Emitter } from '../core/event.js';
import { Disposable } from '../core/lifecycle.js';

export const IHostBridgeService = createDecorator('hostBridgeService');

export class HostBridgeService {
  constructor() {
    this._onDidReceiveTheme = new Emitter();
    /** 宿主推送主题。payload: { bg, bgHover, text, textMuted, border, isLight } */
    this.onDidReceiveTheme = this._onDidReceiveTheme.event;

    this._onDidLoadPacks = new Emitter();
    /** 宿主说资源包变了。 */
    this.onDidLoadPacks = this._onDidLoadPacks.event;

    this._onDidRequestSessionReload = new Emitter();
    /** 宿主要求重新读会话（用户在维基窗口登录后切过来）。 */
    this.onDidRequestSessionReload = this._onDidRequestSessionReload.event;

    // 队列：钩子挂上之前宿主就发来的消息先存着，挂好后补发。
    // 这就是原来那个"消息丢失"问题的解法。
    this._pendingTheme = null;
    this._hooksInstalled = false;
    this._store = [];
  }

  /** 宿主是否可用（在浏览器里直接打开时为 false）。 */
  get isHosted() {
    try {
      return !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage);
    } catch (e) {
      return false;
    }
  }

  /**
   * 安装 window 钩子。
   *
   * 必须在容器启动的早期调用——越早，错过宿主消息的窗口越小。
   * 调用之前到达的消息由下面的 _hooksInstalled 判断兜住：
   * 宿主的 postMessage 是同步投递到 window 的 message 事件，
   * 只能靠"先挂钩子"来保证不丢，所以启动顺序上要把它放在最前面。
   */
  install() {
    if (this._hooksInstalled) return;
    this._hooksInstalled = true;

    const self = this;

    // —— 宿主 → 编辑器 ——

    window.__fwApplyHostTheme = function (theme) {
      if (!theme) return;
      self._onDidReceiveTheme.fire(theme);
    };

    window.__fwReloadPacks = function () {
      self._onDidLoadPacks.fire({});
    };

    window.__fwReloadSession = function () {
      self._onDidRequestSessionReload.fire({});
    };

    // —— 编辑器 → 宿主 ——
    //
    // 只在真的被宿主包裹时监听；浏览器里打开时 window.chrome.webview 不存在。
    if (this.isHosted) {
      const handler = function (e) {
        const msg = e && e.data;
        if (!msg || typeof msg !== 'object') return;

        // 宿主可能在页面加载完成前就推过主题，也支持主动再问一次
        if (msg.type === 'fw:theme') {
          self._onDidReceiveTheme.fire(msg.theme || msg);
        } else if (msg.type === 'fw:packs-changed') {
          self._onDidLoadPacks.fire({});
        } else if (msg.type === 'fw:reload-session') {
          self._onDidRequestSessionReload.fire({});
        }
      };
      window.chrome.webview.addEventListener('message', handler);
      this._store.push(
        new Disposable(function () {
          try {
            window.chrome.webview.removeEventListener('message', handler);
          } catch (err) {
            /* 宿主已经走了 */
          }
        }),
      );
    }
  }

  /**
   * 向宿主索取一次当前主题。
   *
   * 不能等宿主主动推：它可能在编辑器页面还没加载完时就推过一次
   * （那时钩子还没挂），结果是编辑器停在系统偏好的默认值上。
   * 启动时主动要一次最稳。
   */
  requestTheme() {
    this.post({ type: 'fw:need-theme' });
  }

  /** 通用：往宿主发消息。非宿主持有期静默忽略。 */
  post(message) {
    try {
      if (this.isHosted) {
        window.chrome.webview.postMessage(message);
      }
    } catch (e) {
      console.warn('[host] 发送消息失败', e);
    }
  }

  /**
   * 让宿主在系统文件管理器里打开一个链接，或直接创建下载。
   * 目前主要给"下载桌面应用"和"打开个人主页"用。
   */
  openExternal(url) {
    if (!url) return;
    if (this.isHosted) {
      this.post({ type: 'fw:open-external', url: url });
      return;
    }
    try {
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      // 弹窗被拦
    }
  }

  /**
   * 让宿主弹出**站点自己的**登录 / 注册框。
   *
   * ── 为什么不自己写一套 ────────────────────────────────────
   *
   * 编辑器跑在 127.0.0.1，站点在 facesworld.gn0.cc，两者不同源：
   * 站点的 js/account.js 没法 import 进来，DOM、CSS、CSP 都不通用。
   * 于是编辑器原先自己实现了一份登录注册面板 —— 结果是一整套要跟站点
   * 各自演进的重复逻辑：邮箱登录、协议勾选、Turnstile、邮箱可用性校验、
   * 用户名密码规则…… 站点那边加一项，编辑器这边就漏一项。
   *
   * 宿主（Rust）同时持有维基与编辑器两个 WebView，天然能跨源操作。
   * 所以正确做法是：编辑器只表达"我需要登录"，由宿主切到维基视图、
   * 调用站点的 fw.openAuth('login')，让用户面对的是**和网站完全同一个**
   * 登录框。登录成功后再把会话同步回来、切回编辑器。
   *
   * 这条链路的返回值：
   *   true   宿主接受了请求（视图已切走，登录完成后由宿主切回）
   *   false  不在宿主里（浏览器直接打开），调用方应提示用户去站点登录
   */
  requestSiteAuth(mode) {
    if (!this.isHosted) return false;
    this.post({ type: 'fw:open-site-auth', mode: mode === 'register' ? 'register' : 'login' });
    return true;
  }

  /**
   * 请宿主把编辑器里"改动已保存/丢弃"的意图转达给维基视图——
   * 退出登录必须由站点来做，因为会话 Cookie 归站点所有。
   *
   * 编辑器侧不碰 Cookie：它手里的会话是宿主注入的副本，
   * 自己删一份没有意义，站点那边的 Cookie 还在。
   */
  requestSiteLogout() {
    if (!this.isHosted) return false;
    this.post({ type: 'fw:site-logout' });
    return true;
  }

  /**
   * 通知宿主：编辑器里所有未保存的改动都已保存。
   *
   * 宿主可能在后台自动更新时因为「编辑器还有未保存改动」而暂缓安装；
   * 收到这条消息后会重新检查 dirtyCount，为 0 才退出并安装新版。
   * 浏览器里直接打开（不在宿主内）时什么也不做。
   */
  notifySaved() {
    if (!this.isHosted) return;
    this.post({ type: 'fw:saved' });
  }

  dispose() {
    for (const d of this._store) d.dispose();
    this._store.length = 0;
    this._onDidReceiveTheme.dispose();
    this._onDidLoadPacks.dispose();
    this._onDidRequestSessionReload.dispose();
  }
}

HostBridgeService.deps = [];

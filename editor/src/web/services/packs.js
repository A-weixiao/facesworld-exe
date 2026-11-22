// 服务层：资源包
//
// 资源包里的 `app` 组决定编辑器的样子。加载方式与站点侧一致：从
// /__packs.json 拿清单，再按相对路径插 <link> / <script>。
//
// 加载顺序很关键：包里的 CSS 会覆盖编辑器默认样式（这正是它的用途），
// 所以必须在编辑器自带样式之后插入——也就是运行时插到 head 末尾。
//
// 从 app.js 搬到服务层之后，界面只剩"读 state.packs 渲染列表"这一件事，
// 不必关心包是怎么插进文档的。

import { createDecorator } from '../core/instantiation.js';
import { Emitter } from '../core/event.js';
import { withToken } from '../api.js';
import { INotificationService } from '../platform/notification.js';

export const IPackService = createDecorator('packService');

export class PackService {
  constructor(notificationService) {
    this._notify = notificationService;
    this._packs = [];
    this._loaded = false;

    this._onDidChange = new Emitter();
    /** 资源包清单变化。payload: { packs } */
    this.onDidChange = this._onDidChange.event;
  }

  get packs() {
    return this._packs;
  }

  /** 已经装好 CSS/JS 的包（用于状态栏计数）。 */
  get appliedPacks() {
    return this._packs.filter(function (p) {
      if (p.error) return false;
      return !!((p.app && (p.app.css || []).length) || (p.app && (p.app.js || []).length));
    });
  }

  /**
   * 读取清单并注入资源。
   *
   * 404 是正常情况：单独的静态服务（自测里直接托管 dist）没有这个接口，
   * 只有应用外壳才有。静默当作"没有资源包"。
   */
  async load() {
    let manifest;
    try {
      const res = await fetch(withToken('/__packs.json'), { cache: 'no-store' });
      if (!res.ok) {
        this._packs = [];
        this._onDidChange.fire({ packs: [] });
        return;
      }
      manifest = await res.json();
    } catch (e) {
      this._packs = [];
      this._onDidChange.fire({ packs: [] });
      return;
    }

    const packs = Array.isArray(manifest && manifest.packs) ? manifest.packs : [];
    this._packs = packs;

    const usable = packs.filter(function (p) {
      return !p.error;
    });

    for (const pack of usable) {
      const appCss = pack.app && Array.isArray(pack.app.css) ? pack.app.css : [];
      const appJs = pack.app && Array.isArray(pack.app.js) ? pack.app.js : [];
      for (const rel of appCss) await this._insertStyle(pack.id, rel, pack.rev);
      for (const rel of appJs) await this._insertScript(pack.id, rel, pack.rev);
    }

    this._loaded = true;
    this._onDidChange.fire({ packs: packs });

    const applied = this.appliedPacks;
    if (applied.length) {
      this._notify.info('已加载 ' + applied.length + ' 个资源包');
    }
  }

  _packUrl(packId, rel, rev) {
    const segments = String(rel)
      .split('/')
      .map(function (s) {
        return encodeURIComponent(s);
      })
      .join('/');
    // 带令牌：<link>/<script> 设不了请求头
    var url = withToken('/__packs/' + encodeURIComponent(packId) + '/' + segments);
    // 带内容指纹：去重键就是完整 URL，内容一变 URL 必须跟着变，
    // 否则改了包里的 CSS 再点「重载资源包」会被当成"已插过"而跳过。
    if (rev) url += (url.indexOf('?') === -1 ? '?' : '&') + '__rev=' + encodeURIComponent(rev);
    return url;
  }

  _insertStyle(packId, rel, rev) {
    const self = this;
    return new Promise(function (resolve) {
      const href = self._packUrl(packId, rel, rev);
      // 已插过就别重复插：包重载时会被再调一次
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
        self._notify.warn('资源包样式加载失败：' + rel);
        resolve(false);
      };
      document.head.appendChild(link);
    });
  }

  _insertScript(packId, rel, rev) {
    const self = this;
    return new Promise(function (resolve) {
      const src = self._packUrl(packId, rel, rev);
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
        self._notify.warn('资源包脚本加载失败：' + rel);
        resolve(false);
      };
      document.head.appendChild(script);
    });
  }

  dispose() {
    this._onDidChange.dispose();
  }
}

PackService.deps = [INotificationService];

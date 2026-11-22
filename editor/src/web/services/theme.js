// 服务层：主题
//
// 编辑器**没有**自己的主题设置，完全跟随站点。原因见下面 apply 的注释。
//
// 改造前这块逻辑分散在三处：app.js 的 detectTheme / applyTheme / toggleTheme，
// 加上末尾 window.__fwApplyHostTheme 里那坨 CSS 变量映射。其中变量映射表
// 与 app.js 自己的状态没有任何关系，却和 editor.setTheme 缠在一起。
//
// 收进服务后：主题只有一个来源（宿主推送），一次广播，界面各自响应。

import { createDecorator } from '../core/instantiation.js';
import { Emitter } from '../core/event.js';

export const IThemeService = createDecorator('themeService');

/**
 * 宿主推来的色值与站点 CSS 变量的对应表。
 *
 * 站点的变量名与宿主传过来的字段名不一样，这里做一次转译。
 * 注意不是 1:1——多个站点变量共用一个宿主色值（比如几种背景都取 bg），
 * 因为编辑器的层次靠边框和明暗差表达，不靠多档底色。
 */
const VARIABLE_MAP = {
  '--bg-body': 'bg',
  '--bg-wrapper': 'bg',
  '--bg-content': 'bg',
  '--bg-sidebar': 'bg',
  '--bg-nav': 'bg',
  '--bg-card': 'bg',
  '--nav-hover-bg': 'bgHover',
  '--nav-active-bg': 'bgHover',
  '--text-primary': 'text',
  '--text-secondary': 'textMuted',
  '--text-muted': 'textMuted',
  '--text-link': 'textMuted',
  '--border-main': 'border',
  '--border-light': 'border',
  '--border-hover': 'textMuted',
};

export class ThemeService {
  constructor() {
    this._theme = detectSystemTheme();
    this._source = 'system';

    this._onDidChangeTheme = new Emitter();
    /** 明暗变化。payload: { theme: 'dark'|'light', source } */
    this.onDidChangeTheme = this._onDidChangeTheme.event;
  }

  /** 'dark' | 'light' */
  get theme() {
    return this._theme;
  }

  /** 'system' | 'host' —— 自测里用它断言"确实收到了宿主推送" */
  get source() {
    return this._source;
  }

  /**
   * 应用宿主推来的整套色值。
   *
   * 收到的是一整套**算好的色值**，不是一个"深色/浅色"标签——因为用户可能
   * 设了自定义颜色（紫色、绿色…），编辑器要跟着变，而不只是切换明暗。
   *
   * 做法是直接覆盖根元素上的 CSS 变量。编辑器样式全部引用这些变量，
   * 所以一处覆盖就能让整个界面跟着变。
   *
   * Monaco 例外：它用主题名而不是 CSS 变量，只能按明暗分两档。给 Monaco
   * 传任意色值需要生成完整的 token 规则，代价远超收益——所以自定义颜色
   * 在编辑器里的体现是"界面跟着变，代码高亮仍是两套之一"。
   */
  applyHostTheme(theme) {
    if (!theme) return;

    try {
      const root = document.documentElement;
      for (const cssVar of Object.keys(VARIABLE_MAP)) {
        const value = theme[VARIABLE_MAP[cssVar]];
        if (value) root.style.setProperty(cssVar, value);
      }

      const next = theme.isLight ? 'light' : 'dark';
      this._source = 'host';
      this._setTheme(next);
    } catch (e) {
      console.warn('[theme] 应用宿主主题失败', e);
    }
  }

  /**
   * 临时切换明暗（Ctrl+Shift+T）。
   *
   * 不持久化是刻意的——主题是站点/账号的设置，编辑器不该有独立的一份。
   * 刷新或重开编辑器会重新跟随站点。
   */
  toggle() {
    this._source = 'manual';
    this._setTheme(this._theme === 'dark' ? 'light' : 'dark');
  }

  /** 回到系统偏好（宿主始终没发话时的兜底）。 */
  useSystemTheme() {
    this._source = 'system';
    this._setTheme(detectSystemTheme());
  }

  _setTheme(next) {
    if (next === this._theme && document.documentElement.getAttribute('data-theme') === next) {
      return;
    }
    this._theme = next;
    document.documentElement.setAttribute('data-theme', next);
    this._onDidChangeTheme.fire({ theme: next, source: this._source });
  }

  dispose() {
    this._onDidChangeTheme.dispose();
  }
}

ThemeService.deps = [];

/**
 * 系统偏好。
 *
 * 只在"宿主还没发话"的极短时间内生效，避免首屏闪成默认深色。
 */
function detectSystemTheme() {
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
  } catch (e) {
    // 老环境没有 matchMedia
  }
  return 'dark';
}

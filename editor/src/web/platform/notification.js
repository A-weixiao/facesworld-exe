// 平台层：通知
//
// 把原来 ui.js 里的 toast / dialog 收进服务，改由容器注入。
//
// 为什么值得做成服务：改造前 app.js 里 40 多处直接 `toast(...)`、
// `ui.alert(...)`、`ui.confirm(...)`。这带来两个后果：
//   · 服务层（文件、鉴权）反向依赖了 UI 模块，无法在无 DOM 环境里跑
//   · 自测里想断言"这里应该弹了个错误"，只能去截图或读 DOM 文本
//
// 变成服务后，服务层只说 `notify.error('...')`，谁去显示、显示成什么样
// 由注入的实现决定。自测注入一个记录器就能断言。

import { createDecorator } from '../core/instantiation.js';
import { toast, dialog, alert, confirm, prompt, panel } from '../ui.js';
import { errorText as uiErrorText } from '../ui.js';

export const INotificationService = createDecorator('notificationService');

/**
 * 默认实现：转给现有的 ui.js。
 *
 * 刻意不重写一套 DOM——ui.js 里的 toast/panel 已经调过样式与动画，
 * 而且与站点视觉一致。这里只做"接口化"。
 */
export class NotificationService {
  info(message, ms) {
    return toast(message, 'info', ms);
  }

  success(message, ms) {
    return toast(message, 'success', ms);
  }

  warn(message, ms) {
    return toast(message, 'warn', ms);
  }

  error(message, ms) {
    return toast(message, 'error', ms);
  }

  /** 模态提示，只有一个「知道了」。 */
  alert(message, options) {
    return alert(message, options);
  }

  /** 确认框，返回 Promise<boolean>。 */
  confirm(message, options) {
    return confirm(message, options);
  }

  /** 文本输入框，返回 Promise<string|null>。 */
  prompt(options) {
    return prompt(options);
  }

  /** 通用面板（登录框用它）。 */
  panel(options) {
    return panel(options);
  }

  /** 通用对话框，参数与 ui.dialog 相同。 */
  dialog(options) {
    return dialog(options);
  }
}

/**
 * 把 Error 转成适合展示的一句话。
 *
 * 直接复用 ui.js 的实现——它已经处理了 401/403/409/429/5xx 各自的措辞。
 * 这里再导出一次，只是为了让服务层不必 import UI 模块。
 */
export function errorText(e) {
  return uiErrorText(e);
}

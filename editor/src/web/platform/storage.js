// 平台层：存储
//
// 编辑器需要在本地记住一些东西（活动栏上次停在哪、侧栏宽度、标签顺序），
// 但不是所有东西都该存：
//   · 主题 —— 不存，跟随站点/账号（见 app.js 里的说明）
//   · 登录态 —— 不存，由会话 Cookie 决定
//   · 未保存内容 —— 不存，草稿在云端
//
// 改造前这些偏好散在 app.js 各处直接调 localStorage，key 是裸字符串，
// 拼错一个字母就静默失效。这里收成一层：前缀统一、取值带类型、失败不抛。

import { createDecorator } from '../core/instantiation.js';

export const IStorageService = createDecorator('storageService');

const PREFIX = 'fw:editor:';

/**
 * 带命名空间的 localStorage 封装。
 *
 * 全部方法都不抛异常：
 *   · 隐私模式下 localStorage 可能直接抛 SecurityError
 *   · 配额满时 setItem 抛 QuotaExceededError
 * 这两件事都不该让编辑器无法启动。读失败返回默认值，写失败静默丢弃。
 */
export class StorageService {
  constructor(prefix) {
    this._prefix = prefix || PREFIX;
    this._available = null;
  }

  /** 探测可用性，结果缓存——每次读写都 try 一次太浪费。 */
  _canUse() {
    if (this._available !== null) return this._available;
    try {
      const k = this._prefix + '__probe__';
      window.localStorage.setItem(k, '1');
      window.localStorage.removeItem(k);
      this._available = true;
    } catch (e) {
      this._available = false;
      console.warn('[storage] localStorage 不可用，偏好不会被记住');
    }
    return this._available;
  }

  get(key, fallback) {
    if (!this._canUse()) return fallback;
    try {
      const raw = window.localStorage.getItem(this._prefix + key);
      if (raw === null) return fallback;
      return JSON.parse(raw);
    } catch (e) {
      // 存了非 JSON（历史数据或别的程序写的）时退回原字符串
      try {
        return window.localStorage.getItem(this._prefix + key);
      } catch (e2) {
        return fallback;
      }
    }
  }

  set(key, value) {
    if (!this._canUse()) return false;
    try {
      window.localStorage.setItem(this._prefix + key, JSON.stringify(value));
      return true;
    } catch (e) {
      console.warn('[storage] 写入失败（可能是配额已满）', e);
      return false;
    }
  }

  remove(key) {
    if (!this._canUse()) return;
    try {
      window.localStorage.removeItem(this._prefix + key);
    } catch (e) {
      // 忽略
    }
  }

  /** 只清本编辑器自己的键，不碰站点存在同一域名下的东西。 */
  clear() {
    if (!this._canUse()) return;
    try {
      const keys = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.indexOf(this._prefix) === 0) keys.push(k);
      }
      for (const k of keys) window.localStorage.removeItem(k);
    } catch (e) {
      // 忽略
    }
  }
}

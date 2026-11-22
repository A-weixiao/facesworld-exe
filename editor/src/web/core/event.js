// 基础层：事件
//
// 参考 VS Code 的 src/vs/base/common/event.ts。这里只保留 Emitter / Event
// 两件东西，去掉泄漏检测、性能采样、事件合并那些运行时用不到的部分。
//
// 改造前编辑器的通信方式是"函数直接调函数"：
//   loadDrafts() 里改完 state 之后，自己再调一次 renderFileTree()
//   每个改状态的地方都得记得通知每个关心它的界面
// 于是 app.js 里散布着 20 多处 "改完顺手重绘"，漏一处就是界面不刷新。
//
// 改成事件后，方向反过来：状态变了就 fire，谁关心谁订阅。新增一个界面
// 不用回头改数据层。

import { Disposable } from './lifecycle.js';

/**
 * 事件订阅函数。
 *
 * 调用返回 disposable，取消订阅即释放。这是 VS Code 的 Event<T> 签名，
 * 保持一致的目的是让看惯 VS Code 源码的人不用重新适应。
 */
function noopEvent() {
  return Disposable.noop();
}

/**
 * 事件源。`event` 属性对外暴露订阅入口，`fire` 只应被拥有者调用。
 *
 * 分发时不直接遍历原数组：监听器内部可能增删监听（很常见，比如
 * "收到事件后取消自己的订阅"）。因此每次 fire 都先把当前列表复制一份。
 */
export class Emitter {
  constructor() {
    this._listeners = [];
    this._disposed = false;
    // 绑定一次，保证 this 引用稳定：它会被当作普通函数传给别处
    this.event = this.event.bind(this);
  }

  get isDisposed() {
    return this._disposed;
  }

  get listenerCount() {
    return this._listeners.length;
  }

  /**
   * 订阅。
   *
   * listener 的返回值会被忽略——这里刻意不支持 VS Code 的
   * `Event<T> = (e) => IDisposable` 那种"返回对象即取消"的写法，
   * 因为在本项目里它只会让人忘记 dispose。
   */
  event(listener) {
    if (this._disposed || typeof listener !== 'function') {
      return Disposable.noop();
    }

    const entry = { fn: listener, once: false, dead: false };
    this._listeners.push(entry);

    const self = this;
    return new Disposable(function () {
      entry.dead = true;
      const i = self._listeners.indexOf(entry);
      if (i !== -1) self._listeners.splice(i, 1);
    });
  }

  /** 只触发一次的订阅。 */
  once(listener) {
    if (this._disposed || typeof listener !== 'function') {
      return Disposable.noop();
    }
    const entry = { fn: listener, once: true, dead: false };
    this._listeners.push(entry);

    const self = this;
    return new Disposable(function () {
      entry.dead = true;
      const i = self._listeners.indexOf(entry);
      if (i !== -1) self._listeners.splice(i, 1);
    });
  }

  /**
   * 广播。
   *
   * 单个监听抛错不会中断其余监听——一个订阅者的 bug 不该让整条链静默死掉。
   * 错误照常打到 console，便于定位。
   */
  fire(payload) {
    if (this._disposed) return;

    // 复制一份：监听器内部可能增删订阅
    const snapshot = this._listeners.slice();
    for (const entry of snapshot) {
      if (entry.dead) continue;

      if (entry.once) {
        entry.dead = true;
        const i = this._listeners.indexOf(entry);
        if (i !== -1) this._listeners.splice(i, 1);
      }

      try {
        entry.fn(payload);
      } catch (e) {
        console.error('[event] 监听器抛错', e);
      }
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._listeners.length = 0;
  }
}

/** 把它们拼起来：既有 event 订阅口，又有 fire。用于对外暴露的只读事件。 */
export function toEvent(emitter) {
  return emitter ? emitter.event : noopEvent;
}

/**
 * 事件聚合器：批量持有订阅，统一释放。
 *
 * 组件的典型写法：
 *   this._subs = new SubscriptionSet();
 *   this._subs.add(state.onDidChange, () => this.render());
 *   dispose() { this._subs.dispose(); }
 */
export class SubscriptionSet {
  constructor() {
    this._items = new Set();
    this._disposed = false;
  }

  add(disposable) {
    if (!disposable) return disposable;
    if (this._disposed) {
      disposable.dispose();
      return disposable;
    }
    this._items.add(disposable);
    return disposable;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (const item of this._items) {
      try {
        item.dispose();
      } catch (e) {
        console.error('[event] 释放订阅失败', e);
      }
    }
    this._items.clear();
  }
}

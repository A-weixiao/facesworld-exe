// 基础层：可释放对象
//
// 参考 VS Code 的 src/vs/base/common/lifecycle.ts，只取真正用得上的部分。
//
// 为什么需要它：改造前的编辑器里，事件监听、定时器、DOM 节点全靠各写各的
// 清理逻辑。重绘一次侧栏就把旧的 `.file-row` 节点丢掉，挂在它们上面的
// click 监听随之变成垃圾；`setStatusFlash` 的 setTimeout 在标签关闭后仍会
// 去碰已经不在文档里的节点。这类问题不会报错，只会让行为偶尔"卡一下"。
//
// 这里的约定很简单：
//   · 任何"注册了监听/定时器"的东西都返回或接受一个 disposable
//   · 组件卸载时统一 dispose，不必逐个记得
//
// 不引入 VS Code 的 DisposableTracker（那是开发期查泄漏用的，运行时零收益）。

/**
 * 一个可释放对象。
 *
 * 只要求 `dispose()` 幂等——重复调用不报错。这条约束让"父容器销毁时
 * 顺手把子对象也销毁"可以写成一行循环，不用先判断状态。
 */
export class Disposable {
  constructor(fn) {
    this._fn = fn || null;
    this._disposed = false;
  }

  get isDisposed() {
    return this._disposed;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const fn = this._fn;
    this._fn = null;
    if (fn) fn();
  }

  /** 把一个普通函数包成 disposable。传 null 时返回空对象。 */
  static of(fn) {
    return fn ? new Disposable(fn) : Disposable.noop();
  }

  /** 什么都不做的 disposable。用于"一定得返回点什么"的分支。 */
  static noop() {
    return new Disposable(null);
  }

  /**
   * 合并多个：任一被释放时全部释放。
   *
   * 传进来的可能是 null（某个可选项没启用），这里直接过滤，
   * 免得调用点写一堆 `x && x.dispose()`。
   */
  static from(...items) {
    const list = items.filter(Boolean);
    return new Disposable(function () {
      for (const item of list) {
        try {
          item.dispose();
        } catch (e) {
          console.error('[disposable] 释放失败', e);
        }
      }
    });
  }
}

/**
 * 一批 disposable 的容器。
 *
 * 与 Disposable.from 的区别：这个可以在生命周期内**继续添加**。
 * 典型用法是组件构造时把每个 addEventListener 都 add 进去，
 * 卸载时 store.dispose() 一次性断干净。
 */
export class DisposableStore {
  constructor() {
    this._items = new Set();
    this._disposed = false;
  }

  get isDisposed() {
    return this._disposed;
  }

  get size() {
    return this._items.size;
  }

  add(item) {
    if (!item) return item;
    if (this._disposed) {
      // 已经销毁了还往里加：立刻销毁它，而不是悄悄留一个永不释放的监听。
      item.dispose();
      return item;
    }
    this._items.add(item);
    return item;
  }

  /** 加入并返回传入值，便于 `const x = store.push(makeThing())` 的写法。 */
  push(item) {
    this.add(item);
    return item;
  }

  delete(item) {
    this._items.delete(item);
  }

  /** 清空但保留容器可继续使用（例如重绘前清掉上一批监听）。 */
  clear() {
    const items = Array.from(this._items);
    this._items.clear();
    for (const item of items) {
      try {
        item.dispose();
      } catch (e) {
        console.error('[disposable] 释放失败', e);
      }
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.clear();
  }
}

/**
 * 把 DOM 事件监听包成 disposable。
 *
 * 参数顺序刻意与 addEventListener 一致，只多返回一个可释放句柄：
 *   on(el, 'click', fn) → Disposable
 */
export function on(target, type, listener, options) {
  if (!target || typeof target.addEventListener !== 'function') {
    return Disposable.noop();
  }
  target.addEventListener(type, listener, options);
  return new Disposable(function () {
    target.removeEventListener(type, listener, options);
  });
}

/** setTimeout 的 disposable 版本；定时器触发后自动算作已释放。 */
export function timeout(fn, ms) {
  let id = setTimeout(function () {
    id = null;
    fn();
  }, ms);
  return new Disposable(function () {
    if (id !== null) {
      clearTimeout(id);
      id = null;
    }
  });
}

/** setInterval 的 disposable 版本。 */
export function interval(fn, ms) {
  const id = setInterval(fn, ms);
  return new Disposable(function () {
    clearInterval(id);
  });
}

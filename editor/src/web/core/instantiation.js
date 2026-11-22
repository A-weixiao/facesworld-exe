// 基础层：服务容器
//
// 参考 VS Code 的 src/vs/platform/instantiation/common/instantiation.ts 与
// serviceCollection.ts，按本项目的实际需要裁剪。
//
// ── 为什么需要它 ─────────────────────────────────────────────
//
// 改造前的 app.js 是一张全局状态网：
//   · 18 个模块级函数直接读写同一个 `state` 对象
//   · 函数之间互相直接调用（saveCurrent → loadDrafts → renderFileTree →
//     openAuth → afterLogin → bootstrap → renderSidebar…）
//   · 想测其中任何一个，都得先把整套 DOM 与全局态搭起来
//
// 依赖注入在这里解决的是"谁依赖谁"说不清的问题：服务只声明它需要什么，
// 由容器注入。于是
//   · 文件服务不知道界面存在
//   · 界面不直接 new 出 API 客户端
//   · 测试时可以把任一服务换成假实现（自测脚本正是这么做的）
//
// ── 保留了 VS Code 的哪些设计 ──────────────────────────────
//
//   1. createDecorator：用符号做服务标识，字符串只作为可读名字
//   2. SyncDescriptor：延迟实例化，注册时不构造
//   3. 构造参数按装饰器声明顺序解析，容器自己递归解析依赖
//
// ── 去掉了什么 ────────────────────────────────────────────
//
//   · 异步工厂与 createChild 的复杂作用域（本项目只有一个全局作用域）
//   · 循环依赖检测（一个 Worker 里的依赖图很小，出问题会立刻炸在构造里）
//   · _serviceBrand 那套 TypeScript 类型擦除技巧（无类型系统时无意义）

/** 服务标识。用 Symbol 而不是字符串，避免不同服务撞名。 */
const SERVICE_KEY = Symbol('fw.service');

/**
 * 定义一个服务标识。
 *
 *   export const IFileService = createDecorator('fileService');
 *   register(IFileService, new SyncDescriptor(FileService));
 *   const fs = accessor.get(IFileService);
 *
 * 返回的对象同时可以当装饰器用（`@IFileService`），但我们不用 TypeScript，
 * 所以只在服务构造函数上挂静态声明：
 *
 *   FileService.deps = [IApiService, INotificationService];
 */
export function createDecorator(serviceId) {
  const decorator = function (target, key, index) {
    // 允许作为参数装饰器使用：把依赖记到 target 构造函数上
    if (target && typeof target === 'function') {
      const deps = target.deps || (target.deps = []);
      deps[index] = decorator;
    }
  };
  decorator[SERVICE_KEY] = serviceId;
  decorator.toString = function () {
    return serviceId;
  };
  return decorator;
}

/** 从标识里取可读名字，用于报错。 */
function serviceName(id) {
  if (!id) return String(id);
  return id[SERVICE_KEY] || String(id);
}

/**
 * 延迟实例化描述符。
 *
 * 注册的是"怎么造"，不是"造好的东西"。单例在第一次 get 时才构造——
 * 这样启动阶段只花在真正用得到的服务上（比如未登录时永远不建文件服务
 * 之外的东西）。
 */
export class SyncDescriptor {
  constructor(ctor, staticArguments, supportsDelayedInstantiation) {
    this.ctor = ctor;
    this.staticArguments = staticArguments || [];
    // 与 VS Code 同名，但本项目没有代理层，这里仅作记录
    this.supportsDelayedInstantiation = !!supportsDelayedInstantiation;
  }
}

/** 服务集合：id → 实例或描述符。 */
export class ServiceCollection {
  constructor(entries) {
    this._entries = new Map();
    if (entries) {
      for (const [id, instance] of entries) this.set(id, instance);
    }
  }

  set(id, instanceOrDescriptor) {
    const prev = this._entries.get(id);
    this._entries.set(id, instanceOrDescriptor);
    return prev;
  }

  has(id) {
    return this._entries.has(id);
  }

  get(id) {
    return this._entries.get(id);
  }

  /** 复制一份。子容器用它避免污染父容器的注册表。 */
  clone() {
    const c = new ServiceCollection();
    for (const [id, v] of this._entries) c.set(id, v);
    return c;
  }

  entries() {
    return Array.from(this._entries.entries());
  }
}

/**
 * 服务访问器：容器对外的唯一接口。
 *
 * get() 会：实例已存在 → 直接返回；是描述符 → 先造依赖再造自己；
 * 没有注册 → 抛错（而不是返回 undefined 让调用方在下游炸得更远）。
 */
class ServiceAccessor {
  constructor(collection, onMissing) {
    this._collection = collection;
    this._instances = new Map();
    this._onMissing = onMissing || null;
    // 正在解析链上的 id，用于把循环依赖报成可读错误而不是栈溢出
    this._resolving = [];
  }

  get(id) {
    if (!id) throw new Error('accessor.get() 需要一个服务标识');

    if (this._instances.has(id)) return this._instances.get(id);

    const entry = this._collection.get(id);
    if (entry === undefined) {
      if (this._onMissing) return this._onMissing(id);
      throw new Error('服务未注册：' + serviceName(id));
    }

    // 直接注册的实例（不是描述符）
    if (!(entry instanceof SyncDescriptor)) {
      this._instances.set(id, entry);
      return entry;
    }

    if (this._resolving.indexOf(id) !== -1) {
      const chain = this._resolving
        .concat([id])
        .map(serviceName)
        .join(' → ');
      throw new Error('检测到循环依赖：' + chain);
    }

    this._resolving.push(id);
    let instance;
    try {
      instance = this._create(entry);
    } finally {
      this._resolving.pop();
    }

    this._instances.set(id, instance);
    return instance;
  }

  _create(descriptor) {
    const ctor = descriptor.ctor;
    if (typeof ctor !== 'function') {
      throw new Error('SyncDescriptor 里必须是构造函数');
    }

    const deps = ctor.deps || [];
    const args = deps.map((depId) => this.get(depId));
    const allArgs = args.concat(descriptor.staticArguments);

    try {
      return new ctor(...allArgs);
    } catch (e) {
      // 构造失败时把服务名带上：否则栈里只有一行 "Cannot read properties of undefined"
      const err = new Error('构造服务 ' + (ctor.name || '匿名') + ' 失败：' + (e && e.message));
      err.cause = e;
      throw err;
    }
  }

  /** 已实例化的服务（调试与自测用）。 */
  get instantiatedIds() {
    return Array.from(this._instances.keys()).map(serviceName);
  }

  has(id) {
    return this._collection.has(id) || this._instances.has(id);
  }
}

/**
 * 实例化服务（容器本体）。
 *
 * 用法：
 *   const services = new InstantiationService(new ServiceCollection());
 *   services.register(IThemeService, new SyncDescriptor(ThemeService));
 *   const theme = services.get(IThemeService);
 */
export class InstantiationService {
  constructor(collection) {
    this._collection = collection || new ServiceCollection();
    this._accessor = new ServiceAccessor(this._collection);
  }

  /** 登记一个服务。可以传实例，也可以传 SyncDescriptor 延迟构造。 */
  register(id, instanceOrDescriptor) {
    if (this._accessor.instantiatedIds.indexOf(serviceName(id)) !== -1) {
      // 已实例化的服务换实现会让旧的引用指向旧对象，这里直接拒绝，
      // 免得出现"一半代码用新实现一半用旧的"这种最难查的状态。
      throw new Error('服务已实例化，不能替换：' + serviceName(id));
    }
    this._collection.set(id, instanceOrDescriptor);
    return this;
  }

  /** 取服务。等价于 accessor.get。 */
  get(id) {
    return this._accessor.get(id);
  }

  has(id) {
    return this._accessor.has(id);
  }

  /** 给需要手动解析依赖的场景（例如延迟创建的子组件）。 */
  get accessor() {
    return this._accessor;
  }
}

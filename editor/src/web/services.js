// 容器装配：把服务登记进去，并暴露一个启动入口
//
// 参考 VS Code 的 src/vs/workbench/browser/workbench.ts 里 registerSingleton
// 那一段。区别是这里只有一个作用域、一次装配，不搞多窗口/多租户。
//
// 装配顺序有讲究：宿主桥必须最先装——它要挂 window 钩子，晚一步就可能
// 错过外壳推来的主题（这正是改造前"编辑器停在默认深色"那个 bug）。

import { InstantiationService, ServiceCollection, SyncDescriptor } from './core/instantiation.js';

import { ICommandService } from './platform/commands.js';
import { CommandService } from './platform/commands.js';
import { IStorageService, StorageService } from './platform/storage.js';
import { INotificationService, NotificationService } from './platform/notification.js';

import { IAuthService, AuthService } from './services/auth.js';
import { IDocumentService, DocumentService } from './services/document.js';
import { IThemeService, ThemeService } from './services/theme.js';
import { IPackService, PackService } from './services/packs.js';
import { IWorkbenchService, WorkbenchService } from './services/workbench.js';
import { IHostBridgeService, HostBridgeService } from './services/host-bridge.js';

/**
 * 建立服务容器。
 *
 * 全部用 SyncDescriptor 延迟构造：只有真正被 get 的服务才会实例化。
 * 未登录时永远用不到 DocumentService 的大部分方法，但它会被界面依赖，
 * 所以实际都会造——延迟在这里主要是让装配顺序不必等于构造顺序。
 */
export function createServices() {
  const collection = new ServiceCollection();

  // —— 平台层 ——
  // CommandService 需要 accessor，构造签名特殊，下面单独处理。
  collection.set(IStorageService, new SyncDescriptor(StorageService));
  collection.set(INotificationService, new SyncDescriptor(NotificationService));

  // —— 服务层 ——
  collection.set(IHostBridgeService, new SyncDescriptor(HostBridgeService));
  collection.set(IThemeService, new SyncDescriptor(ThemeService));
  collection.set(IAuthService, new SyncDescriptor(AuthService));
  collection.set(IDocumentService, new SyncDescriptor(DocumentService));
  collection.set(IPackService, new SyncDescriptor(PackService));
  collection.set(IWorkbenchService, new SyncDescriptor(WorkbenchService));

  const services = new InstantiationService(collection);

  // CommandService 拿的是 accessor 本身，不能走 SyncDescriptor
  // （那会把 accessor 当成一个正常的依赖去 get，找不到）。
  services.register(ICommandService, new CommandService(services.accessor));

  return services;
}

export {
  ICommandService,
  IStorageService,
  INotificationService,
  IAuthService,
  IDocumentService,
  IThemeService,
  IPackService,
  IWorkbenchService,
  IHostBridgeService,
};

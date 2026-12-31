import { BrowserWindow } from "electron";
import { IPC } from "../../shared/ipc-channels";
import { createIpcScope, type IpcScope } from "../application/ipc-scope";
import { clearUsage, getUsageReport } from "../token-usage-store";
import {
  sidebarWindow,
  tasksWindow,
  settingsWindow,
} from "./window-state";
import type { WindowManager } from "./window-manager";
import { openSettingsEntry } from "./settings-router";

export interface WindowSystemIpcDependencies {
  get windowManager(): WindowManager | null;
  /**
   * 设置入口回退路由（聊天窗设置页不可用时）：默认 WPF；
   * channels/TTS/ASR 等例外弹 Electron。
   * 缺省回退：直接创建 Electron 设置窗（兼容旧装配/测试桩）。
   */
  openSettings?(section?: string): void;
  /** 打开本地音乐窗（设置页「打开音乐窗口」）；未注入时返回 false。 */
  openMusicWindow?(): Promise<boolean> | boolean;
  /** 传入共享 scope 以便退出时统一注销；缺省时使用独立 scope。 */
  ipc?: IpcScope;
  /**
   * 退出应用。由组合根注入（`() => app.quit()`），使本模块不直接依赖 electron app，
   * 同时保留 before-quit 受控退出链路。
   */
  quit(): void;
}

/**
 * 打开 Electron 的 chrome://gpu 诊断页（旧版设置「禁用 GPU 渲染」行内链接同口径；
 * 也供 native 设置窗 general 动作复用）。
 */
export function openChromeGpuWindow(): void {
  const win = new BrowserWindow({ width: 1024, height: 768 });
  void win.loadURL("chrome://gpu");
  win.show();
}

/**
 * 注册窗口控制与系统入口相关的 IPC handler。
 *
 * 注意：TOKEN_USAGE_GET 本质属于用量统计领域，当前仅因改动最小而临时
 * 挂靠在此；后续拆分统计模块时应二次归位。
 */
export function registerWindowSystemIpc(deps: WindowSystemIpcDependencies): void {
  const ipc = deps.ipc ?? createIpcScope();
  ipc.handle(IPC.WINDOW_SET_INTERACTIVE, (_event, interactive: boolean) => {
    deps.windowManager?.setPetWindowInteractive(interactive);
  });

  ipc.on(IPC.WINDOW_MOVE, (_event, dx: number, dy: number) => {
    deps.windowManager?.movePetWindowRelative(dx, dy);
  });

  ipc.on(IPC.WINDOW_MOVE_TO, (_event, x: number, y: number) => {
    deps.windowManager?.movePetWindowTo(x, y);
  });

  ipc.on(IPC.WINDOW_SET_DRAGGING, (_event, isDragging: boolean) => {
    deps.windowManager?.setPetWindowDragging(isDragging);
  });

  // 桌宠窗口自身的最小化/隐藏入口。两者曾随 index.ts 拆分（711a40d9）被误删，
  // preload 侧 window.cyrene.minimize()/hide() 一直保留，此处按原语义补回。
  ipc.on(IPC.WINDOW_MINIMIZE, () => {
    deps.windowManager?.minimizePetWindow();
  });

  ipc.on(IPC.WINDOW_CLOSE, () => {
    deps.windowManager?.hidePetWindow();
  });

  ipc.handle(IPC.WINDOW_CAPTURE_FRAME, async () => deps.windowManager?.capturePetWindowFrame() ?? null);
  ipc.handle(IPC.WINDOW_GET_CURSOR_POSITION, () => deps.windowManager?.getCursorScreenPosition() ?? { x: 0, y: 0 });

  ipc.on(IPC.SIDEBAR_MINIMIZE, () => {
    sidebarWindow?.minimize();
  });

  ipc.on(IPC.SIDEBAR_CLOSE, () => {
    sidebarWindow?.close();
  });

  // 状态栏窗口置顶 toggle：返回切换后的新状态（true=已置顶）
  ipc.handle(IPC.SIDEBAR_TOGGLE_ALWAYS_ON_TOP, () => {
    if (!sidebarWindow) return false;
    const next = !sidebarWindow.isAlwaysOnTop();
    sidebarWindow.setAlwaysOnTop(next, next ? "screen-saver" : "normal");
    return next;
  });

  ipc.on(IPC.SIDEBAR_OPEN_TASKS, () => {
    deps.windowManager?.createTasksWindow();
  });

  // 设置入口统一路由（2026-10 上游对齐）：默认打开聊天窗内设置页；
  // 聊天窗不可用（windowManager 缺失 / 加载失败）时回退既有 WPF/Electron 路由。
  function openSettingsFromEntry(section: string | undefined): void {
    const windowManager = deps.windowManager;
    const fallback = (target?: string): void => {
      if (deps.openSettings) {
        deps.openSettings(target);
        return;
      }
      windowManager?.createSettingsWindow(target);
    };
    if (!windowManager) {
      fallback(section);
      return;
    }
    openSettingsEntry(section, {
      openInChat: (target) => windowManager.openSettings(target),
      openFallback: fallback,
    });
  }

  ipc.on(IPC.SIDEBAR_OPEN_SETTINGS, (_event, section?: string) => {
    // 聊天窗/状态栏/任务窗的「设置」按钮：默认聊天窗内设置页
    openSettingsFromEntry(typeof section === "string" ? section : undefined);
  });

  ipc.on(IPC.SIDEBAR_OPEN_CALL, () => {
    deps.windowManager?.createCallWindow();
  });

  ipc.on(IPC.CALL_OPEN, () => {
    deps.windowManager?.createCallWindow();
  });

  // 渲染端请求切到设置页指定标签（头像菜单等）：复用统一设置路由
  ipc.handle(IPC.SETTINGS_REQUEST_SWITCH_SECTION, (_event, section?: string) => {
    openSettingsFromEntry(typeof section === "string" ? section : "appearance");
    return true;
  });

  // 设置页「打开音乐窗口」：走 native music 窗；未启用时回 false 由 UI 提示
  ipc.handle(IPC.MUSIC_OPEN_WINDOW, async () => {
    if (!deps.openMusicWindow) return false;
    try {
      return Boolean(await deps.openMusicWindow());
    } catch {
      return false;
    }
  });

  ipc.on(IPC.TASKS_MINIMIZE, () => {
    tasksWindow?.minimize();
  });

  ipc.on(IPC.TASKS_CLOSE, () => {
    tasksWindow?.close();
  });
  ipc.on(IPC.SETTINGS_MINIMIZE, () => {
    settingsWindow?.minimize();
  });

  ipc.on(IPC.SETTINGS_CLOSE, () => {
    settingsWindow?.close();
  });

  ipc.on(IPC.SETTINGS_OPEN_CHROME_GPU, () => {
    openChromeGpuWindow();
  });

  // Token 用量查询 IPC（临时挂靠，后续归到统计模块）
  // 上限 366：用量统计页的 52 周热力图需要一整年的按天数据。
  ipc.handle(IPC.TOKEN_USAGE_GET, (_event, days: number) => {
    return getUsageReport(Math.max(1, Math.min(366, Number(days) || 7)));
  });
  ipc.handle(IPC.TOKEN_USAGE_CLEAR, () => {
    clearUsage();
  });

  ipc.on(IPC.LIVE2D_SPEECH_PREPARE, () => {
    deps.windowManager?.sendToPetWindow(IPC.LIVE2D_SPEECH_PREPARE);
  });
  // issue #147：点击桌宠气泡 → 聚焦聊天主窗（manager 现成通道）。
  // 审查修复（P0-1）：原实现嵌套在 SPEECH_PREPARE handler 内（首次 prepare 前不可达，
  // 且每次 prepare 重复注册），且 sender 存活判断写反（isDestroyed 时才放行）。
  ipc.on(IPC.PET_BUBBLE_FOCUS_CHAT, (event) => {
    if (event.sender.isDestroyed()) return; // 仅存活 pet 窗可发
    void deps.windowManager?.openReactChatWindow();
  });
  ipc.on(IPC.LIVE2D_MOUTH_START, (_event, payload: { durationMs?: number }) => {
    deps.windowManager?.sendToPetWindow(IPC.LIVE2D_MOUTH_START, { durationMs: Number(payload?.durationMs ?? 0) });
  });
  ipc.on(IPC.LIVE2D_MOUTH_STOP, () => {
    deps.windowManager?.sendToPetWindow(IPC.LIVE2D_MOUTH_STOP);
  });

  // 退出是应用级请求而非窗口操作：deps.quit() 最终走 app.quit()，
  // 触发 before-quit 受控退出，由 ShutdownCoordinator 完成固定阶段清理后再退出。
  ipc.on(IPC.APP_QUIT, () => {
    deps.quit();
  });
}

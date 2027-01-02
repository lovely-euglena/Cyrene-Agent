import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from "electron";
import { type WindowActivationRequest } from "./application/window-activation";
import { getCurrentAppIconPath } from "./windows/window-state";

export interface CreateTrayDependencies {
  /** 托盘窗口类菜单统一走激活请求；是否立即打开由 activation broker 决定。 */
  requestActivation(request: WindowActivationRequest): void;
  /** 桌宠开关保持立即执行：桌宠不接收通用主窗口激活请求。 */
  togglePetWindow(): void;
  /** IKM0TM：托盘「临时隐藏/显示桌宠」——同 toggle 但不回写设置。 */
  togglePetWindowTemp?(): void;
  /** IKM0TM：托盘是否显示「临时隐藏/显示桌宠」项（默认关，读 petTrayTempToggle）。 */
  getPetTrayTempToggle?(): boolean;
  /**
   * 桌宠拖动模式兜底开关（Windows 透明窗 forward 竞态的保险）：
   * 开启后桌宠窗口整体进入交互态（关穿透），鼠标任意位置可拖动。
   * 返回切换后的新状态（菜单项 label 复选框用）。
   */
  setPetDragMode?(enabled: boolean): boolean;
  /** IKJK51：隐藏全部应用窗口（托盘与调度继续常驻）。 */
  hideWindows?(): void;
  quit(): void;
}

export function buildTrayMenuTemplate(deps: CreateTrayDependencies): MenuItemConstructorOptions[] {
  return [
    {
      label: "打开聊天窗口",
      click: () => { deps.requestActivation({ kind: "chat" }); },
    },
    {
      label: "打开状态面板",
      click: () => { deps.requestActivation({ kind: "sidebar" }); },
    },
    {
      label: "设置",
      click: () => { deps.requestActivation({ kind: "settings" }); },
    },
    {
      label: "显示/隐藏桌宠",
      click: () => { deps.togglePetWindow(); },
    },
    // IKM0TM：临时开关（任何情况下不回写设置），仅 petTrayTempToggle=true 时显示
    ...(deps.getPetTrayTempToggle?.() ? [{
      label: "临时隐藏/显示桌宠",
      click: () => { deps.togglePetWindowTemp?.(); },
    } satisfies MenuItemConstructorOptions] : []),
    {
      label: "桌宠拖动模式",
      type: "checkbox",
      checked: false,
      click: (menuItem) => {
        const next = deps.setPetDragMode?.(menuItem.checked) ?? menuItem.checked;
        // 同步复选框状态（setPetDragMode 可能拒绝该状态）
        menuItem.checked = next;
      },
    },
    { type: "separator" },
    {
      // IKJK51：隐藏窗口 ≠ 退出——托盘与调度继续常驻
      label: "隐藏窗口",
      click: () => { deps.hideWindows?.(); },
    },
    {
      label: "完全退出",
      click: () => { deps.quit(); },
    },
  ];
}

export type BuiltInTray = Tray & {
  /** IKM0TM：设置变化/启动同步时重建右键菜单，让「临时开关」项即时显隐。 */
  setPetTempToggleEnabled(enabled: boolean): void;
};

export function createTray(deps: CreateTrayDependencies): BuiltInTray {
  const icon = nativeImage.createFromPath(getCurrentAppIconPath());
  const tray = new Tray(icon);
  // 内置托盘菜单由本模块持有：保存当前显隐状态，重建时无需回读设置（避免二者短暂不一致）。
  let petTempToggleEnabled = deps.getPetTrayTempToggle?.() ?? false;
  const menuDeps: CreateTrayDependencies = {
    ...deps,
    getPetTrayTempToggle: () => petTempToggleEnabled,
  };
  const refreshContextMenu = () => {
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(menuDeps)));
  };

  tray.setToolTip("Cyrene");
  refreshContextMenu();

  return Object.assign(tray, {
    setPetTempToggleEnabled: (enabled: boolean) => {
      if (petTempToggleEnabled === enabled) return;
      petTempToggleEnabled = enabled;
      refreshContextMenu();
    },
  });
}

import { describe, expect, it, vi } from "vitest";

// tray.ts 顶层 import electron（Tray/Menu/nativeImage），统一 mock 掉
vi.mock("electron", () => ({
  Menu: { buildFromTemplate: vi.fn((template: unknown) => template) },
  nativeImage: { createFromPath: vi.fn(() => ({})) },
  Tray: class {
    setContextMenu = vi.fn();
    setToolTip = vi.fn();
  },
  app: { quit: vi.fn() },
}));

import { buildTrayMenuTemplate, createTray, type CreateTrayDependencies } from "./tray";
import type { WindowActivationRequest } from "./application/window-activation";

function makeDeps(): { deps: CreateTrayDependencies; requests: WindowActivationRequest[] } {
  const requests: WindowActivationRequest[] = [];
  return {
    requests,
    deps: {
      requestActivation: (request) => { requests.push(request); },
      togglePetWindow: vi.fn(),
      quit: vi.fn(),
    },
  };
}

function clickByLabel(template: ReturnType<typeof buildTrayMenuTemplate>): Map<string, () => void> {
  return new Map(template.map((item) => [item.label, item.click as () => void]));
}

describe("buildTrayMenuTemplate", () => {
  it("drag-mode toggle routes through setPetDragMode with checkbox sync", () => {
    const { deps } = makeDeps();
    const setPetDragMode = vi.fn((enabled: boolean) => enabled);
    deps.setPetDragMode = setPetDragMode;
    const template = buildTrayMenuTemplate(deps);
    const dragItem = template.find((item) => item.label === "桌宠拖动模式");
    expect(dragItem).toBeDefined();
    expect(dragItem?.type).toBe("checkbox");

    // menuItem.checked 读写由 electron 维护——用桩模拟
    const state = { checked: true };
    dragItem?.click?.({ checked: state.checked, ...state } as Electron.MenuItem, null as never, null as never);
    expect(setPetDragMode).toHaveBeenCalledWith(true);
  });

  it("maps window menu items to activation requests", () => {
    const { deps, requests } = makeDeps();
    const clicks = clickByLabel(buildTrayMenuTemplate(deps));

    clicks.get("打开聊天窗口")!();
    clicks.get("打开状态面板")!();
    clicks.get("设置")!();

    expect(requests).toEqual([
      { kind: "chat" },
      { kind: "sidebar" },
      { kind: "settings" },
    ]);
  });

  it("keeps pet toggle and quit immediate instead of activation requests", () => {
    const { deps, requests } = makeDeps();
    const clicks = clickByLabel(buildTrayMenuTemplate(deps));

    clicks.get("显示/隐藏桌宠")!();
    clicks.get("完全退出")!();

    expect(deps.togglePetWindow).toHaveBeenCalledOnce();
    expect(deps.quit).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });

  it("IKJK51：隐藏窗口走 hideWindows（不等于退出，调度继续常驻）", () => {
    const { deps, requests } = makeDeps();
    deps.hideWindows = vi.fn();
    const clicks = clickByLabel(buildTrayMenuTemplate(deps));

    clicks.get("隐藏窗口")!();

    expect(deps.hideWindows).toHaveBeenCalledOnce();
    expect(deps.quit).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("IKM0TM：临时开关项默认不显示；开启后显示并路由到 togglePetWindowTemp", () => {
    const { deps } = makeDeps();
    deps.togglePetWindowTemp = vi.fn();
    expect(buildTrayMenuTemplate(deps).some((item) => item.label === "临时隐藏/显示桌宠")).toBe(false);

    deps.getPetTrayTempToggle = () => true;
    const clicks = clickByLabel(buildTrayMenuTemplate(deps));
    clicks.get("临时隐藏/显示桌宠")!();

    expect(deps.togglePetWindowTemp).toHaveBeenCalledOnce();
    expect(deps.togglePetWindow).not.toHaveBeenCalled();
  });
});

describe("createTray", () => {
  it("builds the tray with the request-driven menu", async () => {
    const { deps } = makeDeps();
    const electron = await import("electron");
    const tray = createTray(deps);

    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
    expect(tray.setContextMenu).toHaveBeenCalledOnce();
    expect(tray.setToolTip).toHaveBeenCalledWith("Cyrene");
  });

  it("IKM0TM：setPetTempToggleEnabled 重建内置托盘菜单，即时增删临时开关项", async () => {
    const { deps } = makeDeps();
    const electron = await import("electron");
    vi.mocked(electron.Menu.buildFromTemplate).mockClear();
    const tray = createTray(deps);

    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
    tray.setPetTempToggleEnabled(true);
    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledTimes(2);
    const withTemp = vi.mocked(electron.Menu.buildFromTemplate).mock.calls[1][0] as Array<{ label?: string }>;
    expect(withTemp.some((item) => item.label === "临时隐藏/显示桌宠")).toBe(true);

    tray.setPetTempToggleEnabled(false);
    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledTimes(3);
    const withoutTemp = vi.mocked(electron.Menu.buildFromTemplate).mock.calls[2][0] as Array<{ label?: string }>;
    expect(withoutTemp.some((item) => item.label === "临时隐藏/显示桌宠")).toBe(false);
    expect(tray.setContextMenu).toHaveBeenCalledTimes(3);
  });
});

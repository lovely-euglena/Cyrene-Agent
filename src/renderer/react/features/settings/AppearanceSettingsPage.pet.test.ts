// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceSettingsPage } from "./AppearanceSettingsPage";

vi.mock("./ModelSettingsPanel", () => ({ ModelSettingsPanel: () => null }));
vi.mock("./McpSettingsPanel", () => ({ McpSettingsPanel: () => null }));
vi.mock("@lobehub/icons", () => ({ MCP: () => null }));
vi.mock("@lobehub/ui/icons", () => ({
  Lark: { Color: (props: { "aria-label"?: string }) => createElement("span", { role: "img", "aria-label": props["aria-label"] }) },
}));

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});

const roots: Root[] = [];

async function renderSettings() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(createElement(AppearanceSettingsPage, {
      section: "appearance",
      onSelectSection: () => {},
      onBackToWorkspace: () => {},
    }));
  });
  return host;
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.length = 0;
  document.body.innerHTML = "";
  delete (window as Window & { settings?: unknown }).settings;
  delete (window as Window & { cyreneTheme?: unknown }).cyreneTheme;
  vi.restoreAllMocks();
});

describe("AppearanceSettingsPage pet visibility settings (IKM0TM)", () => {
  it("renders pet switches, sends setters, and refreshes from general change broadcasts", async () => {
    let generalListener: ((patch: Record<string, unknown>) => void) | undefined;
    const settings = {
      getGeneral: vi.fn(async () => ({
        petVisible: true,
        petVisibilityPersist: true,
        petTrayTempToggle: false,
        petAlwaysOnTop: true,
        petZoom: 1,
      })),
      setPetVisible: vi.fn(),
      setPetVisibilityPersist: vi.fn(),
      setPetTrayTempToggle: vi.fn(),
      setPetAlwaysOnTop: vi.fn(),
      setPetZoom: vi.fn(),
      onGeneralChanged: vi.fn((callback: (patch: Record<string, unknown>) => void) => {
        generalListener = callback;
        return () => { generalListener = undefined; };
      }),
    };
    Object.assign(window, { settings });

    const host = await renderSettings();
    await act(async () => { await flush(); });

    const persistSwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="记住桌宠显隐状态"]');
    const traySwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="托盘显示「临时隐藏桌宠」"]');
    const visibleSwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="显示桌面伙伴"]');
    expect(persistSwitch).not.toBeNull();
    expect(traySwitch).not.toBeNull();
    expect(persistSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(traySwitch?.getAttribute("aria-checked")).toBe("false");

    await act(async () => { persistSwitch!.click(); });
    expect(settings.setPetVisibilityPersist).toHaveBeenCalledWith(false);
    await act(async () => { traySwitch!.click(); });
    expect(settings.setPetTrayTempToggle).toHaveBeenCalledWith(true);

    expect(settings.onGeneralChanged).toHaveBeenCalled();
    await act(async () => {
      generalListener?.({
        petVisible: false,
        petVisibilityPersist: false,
        petTrayTempToggle: true,
        petAlwaysOnTop: false,
        petZoom: 1.5,
      });
    });
    expect(visibleSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(persistSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(traySwitch?.getAttribute("aria-checked")).toBe("true");
  });
});

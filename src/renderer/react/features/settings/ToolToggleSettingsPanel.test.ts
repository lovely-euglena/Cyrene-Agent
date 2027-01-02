// @vitest-environment jsdom

// 工具开关设置面板测试：IKJUG8 排序快照——切换开关不立即重排，重新进入页面才按状态排序。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolToggleSettingsPanel } from "./ToolToggleSettingsPanel";

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});

interface MockTool {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  modes: Array<"chat" | "work" | "code" | "learn"> | null;
  deprecated: string | null;
}

const CATALOG: MockTool[] = [
  { id: "zeta", name: "Zeta", description: "z", enabled: true, modes: null, deprecated: null },
  { id: "alpha", name: "Alpha", description: "a", enabled: true, modes: null, deprecated: null },
  { id: "beta", name: "Beta", description: "b", enabled: true, modes: null, deprecated: null },
];

type Overrides = Record<string, Partial<Record<"chat" | "work" | "code" | "learn", boolean>>>;

const roots: Root[] = [];

function installSettings(initialOverrides: Overrides) {
  let overrides: Overrides = structuredClone(initialOverrides);
  const setToolModeOverride = vi.fn(async (toolId: string, mode: string, next: boolean) => {
    overrides = { ...overrides, [toolId]: { ...overrides[toolId], [mode]: next } };
  });
  const settings = {
    getToolCatalog: vi.fn(async () => CATALOG),
    getToolModeOverrides: vi.fn(async () => overrides),
    getGeneral: vi.fn(async () => ({ chatToolsEnabled: false })),
    setToolModeOverride,
    saveGeneral: vi.fn(async () => ({})),
  };
  Object.assign(window, { settings });
  return { settings, setToolModeOverride };
}

async function renderPanel(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => { root.render(createElement(ToolToggleSettingsPanel)); });
  return host;
}

function rowNames(host: ParentNode): string[] {
  return Array.from(host.querySelectorAll<HTMLElement>(".tool-card__name")).map((el) => el.textContent?.trim() ?? "");
}

function switchFor(host: ParentNode, name: string): HTMLButtonElement {
  const card = Array.from(host.querySelectorAll<HTMLElement>(".tool-card"))
    .find((item) => item.querySelector(".tool-card__name")?.textContent?.trim() === name);
  const button = card?.querySelector<HTMLButtonElement>("button[role='switch']");
  if (!button) throw new Error(`switch not found for ${name}`);
  return button;
}

function masterPill(host: ParentNode): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(".tool-panel__master-pill");
  if (!button) throw new Error("master pill not found");
  return button;
}

function activeTabLabel(host: ParentNode): string {
  return host.querySelector<HTMLButtonElement>(".tool-panel__tab.is-active")?.textContent?.trim() ?? "";
}

afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.length = 0;
  document.body.innerHTML = "";
  delete (window as Window & { settings?: unknown }).settings;
  vi.restoreAllMocks();
});

describe("ToolToggleSettingsPanel 排序快照", () => {
  it("切换开关后列表顺序不变，重新进入后才按开启优先重新排序", async () => {
    // code 模式：beta/zeta 开启、alpha 关闭 → 初始快照 beta, zeta, alpha
    const { setToolModeOverride } = installSettings({
      alpha: { code: false },
      beta: { code: true },
      zeta: { code: true },
    });

    const host = await renderPanel();
    expect(rowNames(host)).toEqual(["Beta", "Zeta", "Alpha"]);

    // 打开 alpha：状态变化但列表位置保持，不立即重排成 alpha, beta, zeta
    await act(async () => { switchFor(host, "Alpha").click(); });
    expect(setToolModeOverride).toHaveBeenCalledWith("alpha", "code", true);
    expect(rowNames(host)).toEqual(["Beta", "Zeta", "Alpha"]);

    // 再次进入设置页（重新挂载）：读取到持久化后的 overrides，按开启优先 + id 排序
    await act(async () => { roots[0].unmount(); });
    roots.length = 0;
    document.body.innerHTML = "";
    const remounted = await renderPanel();
    expect(rowNames(remounted)).toEqual(["Alpha", "Beta", "Zeta"]);
  });

  it("聊天总开关开启时进入 Chat 按 chat 规则排序，关闭时回退 Code 按 code 规则重排", async () => {
    // Code：alpha/beta 开启（Alpha, Beta, Zeta）；Chat：仅 zeta 开启（Zeta, Alpha, Beta）
    const { settings } = installSettings({
      alpha: { code: true, chat: false },
      beta: { code: true, chat: false },
      zeta: { code: false, chat: true },
    });
    const host = await renderPanel();
    expect(activeTabLabel(host)).toBe("Code");
    expect(rowNames(host)).toEqual(["Alpha", "Beta", "Zeta"]);

    // 开启总开关：切到 Chat 并按 chat 开关规则生成新快照
    await act(async () => { masterPill(host).click(); });
    expect(activeTabLabel(host)).toBe("Chat");
    expect(masterPill(host).getAttribute("aria-checked")).toBe("true");
    expect(rowNames(host)).toEqual(["Zeta", "Alpha", "Beta"]);
    expect(settings.saveGeneral).toHaveBeenLastCalledWith({ chatToolsEnabled: true });

    // 关闭总开关：停在 Chat 时回退 Code，并按 code 开关规则重算快照
    await act(async () => { masterPill(host).click(); });
    expect(activeTabLabel(host)).toBe("Code");
    expect(masterPill(host).getAttribute("aria-checked")).toBe("false");
    expect(rowNames(host)).toEqual(["Alpha", "Beta", "Zeta"]);
    expect(settings.saveGeneral).toHaveBeenLastCalledWith({ chatToolsEnabled: false });
  });

  it("加载完成前切换模式时，加载完成后按当前模式排序", async () => {
    let resolveCatalog!: (value: MockTool[]) => void;
    let resolveOverrides!: (value: Overrides) => void;
    let resolveGeneral!: (value: { chatToolsEnabled: boolean }) => void;
    const catalog = new Promise<MockTool[]>((resolve) => { resolveCatalog = resolve; });
    const overrides = new Promise<Overrides>((resolve) => { resolveOverrides = resolve; });
    const general = new Promise<{ chatToolsEnabled: boolean }>((resolve) => { resolveGeneral = resolve; });
    Object.assign(window, {
      settings: {
        getToolCatalog: vi.fn(() => catalog),
        getToolModeOverrides: vi.fn(() => overrides),
        getGeneral: vi.fn(() => general),
        setToolModeOverride: vi.fn(async () => {}),
        saveGeneral: vi.fn(async () => ({})),
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => { root.render(createElement(ToolToggleSettingsPanel)); });

    // 目录尚未加载完成时先切到 Work
    const workTab = Array.from(host.querySelectorAll<HTMLButtonElement>(".tool-panel__tab"))
      .find((button) => button.textContent?.trim() === "Work");
    if (!workTab) throw new Error("Work tab not found");
    await act(async () => { workTab.click(); });

    await act(async () => {
      resolveCatalog(CATALOG);
      // Code 与 Work 的开启集合不同：Code 开 alpha/zeta，Work 开 beta/zeta
      resolveOverrides({
        alpha: { code: true, work: false },
        beta: { code: false, work: true },
        zeta: { code: true, work: true },
      });
      resolveGeneral({ chatToolsEnabled: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 应按当前 Work 模式排序（Beta, Zeta, Alpha），而不是写死的初始 Code（Alpha, Zeta, Beta）
    expect(rowNames(host)).toEqual(["Beta", "Zeta", "Alpha"]);
  });

  it("切换模式时按当前模式开关状态重算快照", async () => {
    installSettings({
      alpha: { code: false, work: true },
      beta: { code: true, work: true },
      zeta: { code: true, work: false },
    });
    const host = await renderPanel();
    expect(rowNames(host)).toEqual(["Beta", "Zeta", "Alpha"]);

    const workTab = Array.from(host.querySelectorAll<HTMLButtonElement>(".tool-panel__tab"))
      .find((button) => button.textContent?.trim() === "Work");
    if (!workTab) throw new Error("Work tab not found");
    await act(async () => { workTab.click(); });
    expect(rowNames(host)).toEqual(["Alpha", "Beta", "Zeta"]);
  });
});

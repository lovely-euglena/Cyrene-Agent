// @vitest-environment jsdom

// 工具开关设置面板测试：
// - IKJUG8 排序快照——切换开关不立即重排，重新进入页面才按状态排序；
// - #187 / !188 P2-2：设置页工具分组渲染、组头折叠 + localStorage 记忆、搜索强制展开、
//   开关变化不重排（#98）的最小交互回归测试。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setUiLocale, t } from "../../i18n";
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

const GROUPED_CATALOG: MockTool[] = [
  { id: "write_file", name: "write_file", description: "写文件", enabled: true, modes: null, deprecated: null },
  { id: "music_play", name: "music_play", description: "放歌", enabled: true, modes: null, deprecated: null },
  { id: "ssh_exec", name: "ssh_exec", description: "远程执行", enabled: true, modes: null, deprecated: null },
  { id: "send_email", name: "send_email", description: "发邮件", enabled: true, modes: null, deprecated: null },
  { id: "web_search", name: "web_search", description: "搜索", enabled: true, modes: null, deprecated: null },
  { id: "read_file", name: "read_file", description: "读文件", enabled: true, modes: null, deprecated: null },
  { id: "mystery_tool", name: "mystery_tool", description: "未知工具", enabled: true, modes: null, deprecated: null },
];

type Overrides = Record<string, Partial<Record<"chat" | "work" | "code" | "learn", boolean>>>;

const roots: Root[] = [];

function installSettings(initialOverrides: Overrides = {}, catalog: MockTool[] = CATALOG) {
  let overrides: Overrides = structuredClone(initialOverrides);
  const setToolModeOverride = vi.fn(async (toolId: string, mode: string, next: boolean) => {
    overrides = { ...overrides, [toolId]: { ...overrides[toolId], [mode]: next } };
  });
  const settings = {
    getToolCatalog: vi.fn(async () => catalog),
    getToolModeOverrides: vi.fn(async () => overrides),
    getGeneral: vi.fn(async () => ({ chatToolsEnabled: false })),
    setToolModeOverride,
    saveGeneral: vi.fn(async () => ({})),
  };
  Object.assign(window, { settings });
  return { settings, setToolModeOverride };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function renderPanel(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(createElement(ToolToggleSettingsPanel));
    await flush();
  });
  return host;
}

async function unmountAll() {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.length = 0;
  document.body.innerHTML = "";
}

function rowNames(host: ParentNode): string[] {
  return Array.from(host.querySelectorAll<HTMLElement>(".tool-card__name")).map((el) => el.textContent?.trim() ?? "");
}

function cardNames(host: ParentNode): string[] {
  return Array.from(host.querySelectorAll(".tool-card__name")).map((node) => node.textContent?.trim() ?? "");
}

function groupHeads(host: ParentNode): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>(".tool-panel__group-head"));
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

beforeEach(async () => {
  window.localStorage.clear();
  await act(async () => {
    setUiLocale("zh-CN");
    await flush();
  });
});

afterEach(async () => {
  await unmountAll();
  window.localStorage.clear();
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

describe("ToolToggleSettingsPanel 分组（#187）", () => {
  it("按 shared 规则分组渲染：译文组名、固定组序、组内 id 字母序", async () => {
    installSettings({}, GROUPED_CATALOG);
    const host = await renderPanel();

    expect(groupHeads(host).map((head) => head.querySelector("strong")?.textContent)).toEqual([
      t("toolPanel.group.music"),
      t("toolPanel.group.ssh"),
      t("toolPanel.group.email"),
      t("toolPanel.group.network"),
      t("toolPanel.group.system"),
      t("toolPanel.group.other"),
    ]);
    expect(groupHeads(host).map((head) => head.querySelector(".tool-panel__group-count")?.textContent))
      .toEqual(["1", "1", "1", "1", "2", "1"]);
    expect(host.textContent).not.toContain("toolPanel.group.");

    const systemGroup = groupHeads(host)[4].closest(".tool-panel__group")!;
    expect(cardNames(systemGroup)).toEqual(["read_file", "write_file"]);
  });

  it("组头折叠隐藏组内工具并持久化到 localStorage，重新挂载后保持折叠", async () => {
    installSettings({}, GROUPED_CATALOG);
    const host = await renderPanel();

    const firstHead = groupHeads(host)[0];
    expect(firstHead.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { firstHead.click(); });
    expect(firstHead.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".tool-panel__group")?.textContent).not.toContain("music_play");
    expect(JSON.parse(window.localStorage.getItem("toolPanel.collapsedGroups") ?? "[]")).toEqual(["music"]);

    await unmountAll();
    const remounted = await renderPanel();
    const remountedHead = groupHeads(remounted)[0];
    expect(remountedHead.getAttribute("aria-expanded")).toBe("false");
    expect(remounted.querySelector(".tool-panel__group")?.textContent).not.toContain("music_play");
  });

  it("搜索词非空时强制展开命中组（即使该组此前已折叠）", async () => {
    window.localStorage.setItem("toolPanel.collapsedGroups", JSON.stringify(["music"]));
    installSettings({}, GROUPED_CATALOG);
    const host = await renderPanel();

    expect(host.querySelector(".tool-panel__group")?.textContent).not.toContain("music_play");
    expect(cardNames(host)).not.toContain("music_play");

    const input = host.querySelector<HTMLInputElement>(".tool-panel__search")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "music_play");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(groupHeads(host)).toHaveLength(1);
    expect(groupHeads(host)[0].getAttribute("aria-expanded")).toBe("true");
    expect(groupHeads(host)[0].querySelector("strong")?.textContent).toBe(t("toolPanel.group.music"));
    expect(cardNames(host)).toEqual(["music_play"]);
  });

  it("切换开关只更新状态，不改变分组/组内顺序（#98）", async () => {
    const settings = installSettings({}, GROUPED_CATALOG);
    const host = await renderPanel();
    const orderBefore = cardNames(host);

    const firstSwitch = host.querySelector<HTMLButtonElement>(".tool-panel__group .tool-card__pill")!;
    expect(firstSwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => { firstSwitch.click(); });

    expect(firstSwitch.getAttribute("aria-checked")).toBe("false");
    expect(cardNames(host)).toEqual(orderBefore);
    expect(settings.setToolModeOverride).toHaveBeenCalledTimes(1);
  });
});

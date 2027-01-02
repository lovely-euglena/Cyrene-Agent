// @vitest-environment jsdom
// !186 复审回归：React 工具设置页的搜索 key 行必须渲染（此前清理智谱 shared 时误删整行），
// 且 DeepSeek/智谱引擎的标签与保存字段映射正确。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolSettingsPanel } from "./ToolSettingsPanel";

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});

vi.mock("../../../settings/plugin-panels", () => ({
  mountPluginPanels: vi.fn(async () => () => {}),
}));

const roots: Root[] = [];

function installSettings(general: Record<string, unknown>) {
  const saveGeneral = vi.fn(async (patch: Record<string, unknown>) => ({ ...general, ...patch }));
  const settings = {
    getGeneral: vi.fn(async () => general),
    getPermissionLevel: vi.fn(async () => ({ level: "read-only" })),
    saveGeneral,
    setPermissionLevel: vi.fn(async () => ({ ok: true, level: "read-only" })),
  };
  Object.assign(window, { settings });
  return { settings, saveGeneral };
}

async function renderPanel() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => { root.render(createElement(ToolSettingsPanel)); });
  return host;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount(); });
  }
  document.body.innerHTML = "";
});

describe("ToolSettingsPanel 搜索 key 行（!186 复审回归）", () => {
  it("DeepSeek 引擎显示 key 输入并保存到 searchDeepseekKey，标签不走原始 i18n key", async () => {
    const { saveGeneral } = installSettings({
      searchEngine: "deepseek",
      searchDeepseekKey: "sk-existing",
      searchZhipuKey: "zp-existing",
    });
    const host = await renderPanel();
    expect(host.textContent).not.toContain("settingsPage.tools.searchdeepseek");
    expect(host.textContent).toContain("DeepSeek");
    const input = host.querySelector<HTMLInputElement>('input[type="password"]');
    expect(input?.value).toBe("sk-existing");
    const row = input?.closest(".cy-settings-row");
    const button = row?.querySelector<HTMLButtonElement>("button:not(.cy-control-password__toggle)");
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });
    expect(saveGeneral).toHaveBeenCalledWith({ searchDeepseekKey: "sk-existing" });
  });

  it("智谱引擎显示 key 输入并保存到 searchZhipuKey", async () => {
    const { saveGeneral } = installSettings({
      searchEngine: "zhipu",
      searchDeepseekKey: "",
      searchZhipuKey: "zp-existing",
    });
    const host = await renderPanel();
    const input = host.querySelector<HTMLInputElement>('input[type="password"]');
    expect(input?.value).toBe("zp-existing");
    const row = input?.closest(".cy-settings-row");
    const button = row?.querySelector<HTMLButtonElement>("button:not(.cy-control-password__toggle)");
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });
    expect(saveGeneral).toHaveBeenCalledWith({ searchZhipuKey: "zp-existing" });
  });
});

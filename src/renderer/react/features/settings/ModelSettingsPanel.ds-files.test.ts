// @vitest-environment jsdom

// DeepSeek Files 管理卡片（#207）UI 测试：
// 官方 host 判定（Anthropic 路径归一）/ 水位刷新带 profileId / 手动清理确认与成功文案不被 refresh 清空 /
// 切换档案重置状态 / 档案级总开关与阈值随保存载荷提交。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Modal } from "antd";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelSettingsPanel } from "./ModelSettingsPanel";

vi.mock("@lobehub/icons", () => {
  const make = () => () => null;
  const colored = () => Object.assign(make(), { Color: make() });
  return {
    Anthropic: colored(),
    DeepSeek: colored(),
    Doubao: colored(),
    Gemini: colored(),
    Grok: colored(),
    Minimax: colored(),
    Kimi: colored(),
    OpenAI: colored(),
    Qwen: colored(),
    XiaomiMiMo: colored(),
    Zhipu: colored(),
  };
});

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});

const DS_PROFILE = {
  id: "pf-ds",
  provider: "DeepSeek（深度求索）",
  displayName: "DS 档案",
  baseUrl: "https://api.deepseek.com/anthropic",
  model: "deepseek-v4-pro",
  apiKey: "",
  dsFilesAutoCleanup: false,
  dsFilesWarnThreshold: 75,
  dsFilesCleanupThreshold: 92,
};

const EVIL_PROFILE = {
  id: "pf-evil",
  provider: "DeepSeek（深度求索）",
  displayName: "伪装域名",
  baseUrl: "https://api.deepseek.com.evil.io/v1",
  model: "deepseek-v4-pro",
  apiKey: "sk-evil",
};

const QUOTA = {
  count: 10,
  totalBytes: 22 * 1024 * 1024 * 1024,
  quotaBytes: 25 * 1024 * 1024 * 1024,
  quotaCount: 10000,
  byteUsage: 0.88,
  countUsage: 0.001,
};

const roots: Root[] = [];

function installSettings(profiles: unknown[], defaultId: string) {
  const dsFilesQuota = vi.fn(async () => ({ ok: true, quota: QUOTA }));
  const dsFilesCleanup = vi.fn(async () => ({
    ok: true,
    result: { deleted: 2, failed: 0, freedBytes: 2 * 1024 * 1024, byteUsage: 0.5, countUsage: 0.0008, reachedTarget: true },
  }));
  const saveModelProfile = vi.fn(async () => ({ added: true, profiles, defaultModelProfileId: defaultId }));
  const settings = {
    listModelProfiles: vi.fn(async () => ({ profiles, defaultModelProfileId: defaultId })),
    getConfig: vi.fn(async () => ({})),
    getTimeoutSettings: vi.fn(async () => ({ userChoiceTimeout: 45000, testTimeout: 15000 })),
    getGeneral: vi.fn(async () => ({})),
    saveTimeoutSettings: vi.fn(async () => ({})),
    saveGeneral: vi.fn(async () => ({})),
    saveModelProfile,
    saveConfig: vi.fn(async () => ({})),
    deleteModelProfile: vi.fn(async () => ({})),
    setDefaultModelProfile: vi.fn(async () => ({})),
    testConnection: vi.fn(async () => ({ ok: true })),
    testVision: vi.fn(async () => ({ ok: true })),
    dsFilesQuota,
    dsFilesCleanup,
  };
  Object.assign(window, { settings });
  return { settings, dsFilesQuota, dsFilesCleanup, saveModelProfile };
}

async function renderPanel(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => { root.render(createElement(ModelSettingsPanel)); });
  return host;
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button"))
    .find((button) => button.textContent?.replace(/\s/g, "").includes(text));
}

afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.length = 0;
  document.body.innerHTML = "";
  delete (window as Window & { settings?: unknown }).settings;
  vi.restoreAllMocks();
});

describe("ModelSettingsPanel DeepSeek Files 管理", () => {
  it("官方域名（含 /anthropic）显示水位卡片；刷新带 profileId；清理确认后保留成功文案；切档案重置", async () => {
    const { dsFilesQuota, dsFilesCleanup } = installSettings([DS_PROFILE], "pf-ds");
    const host = await renderPanel();

    expect(host.textContent).toContain("DeepSeek Files 管理");
    expect(buttonByText(host, "自动清理")).toBeUndefined(); // 开关不是按钮文案

    const refresh = buttonByText(host, "刷新");
    expect(refresh).toBeTruthy();
    await act(async () => { refresh?.click(); });
    expect(dsFilesQuota).toHaveBeenCalledWith({
      profileId: "pf-ds",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "",
    });
    expect(host.textContent).toContain("10/10000");
    // 动态阈值预警（档案级 75%）与阈值输入框回填（75 / 92）
    expect(host.textContent).toContain("75%");
    expect(host.textContent).toContain("自动清理已关闭");
    const thresholdValues = Array.from(host.querySelectorAll<HTMLInputElement>("input")).map((input) => input.value);
    expect(thresholdValues).toEqual(expect.arrayContaining(["75", "92"]));

    let confirmConfig: { title?: unknown; onOk?: () => unknown | Promise<unknown> } | undefined;
    vi.spyOn(Modal, "confirm").mockImplementation(((config: typeof confirmConfig) => {
      confirmConfig = config;
      return {} as never;
    }) as never);
    const cleanup = buttonByText(host, "清理最旧文件");
    expect(cleanup?.disabled).toBe(false);
    await act(async () => { cleanup?.click(); });
    expect(confirmConfig?.title).toBeTruthy();
    await act(async () => { await confirmConfig?.onOk?.(); });

    expect(dsFilesCleanup).toHaveBeenCalledWith({
      profileId: "pf-ds",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "",
    });
    // 清理成功后先刷新水位再写成功文案：refresh 不覆盖成功提示
    expect(dsFilesQuota.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(host.textContent).toContain("已删除 2 个文件");
  });

  it("非官方伪装域名不显示 DS 管理卡片", async () => {
    installSettings([EVIL_PROFILE], "pf-evil");
    const host = await renderPanel();
    expect(host.textContent).not.toContain("DeepSeek Files 管理");
  });

  it("切换档案重置水位与状态；保存档案载荷携带总开关与阈值", async () => {
    const other = {
      id: "pf-other",
      provider: "MiniMax（稀宇科技）",
      displayName: "其它档案",
      baseUrl: "https://api.minimaxi.com/anthropic",
      model: "MiniMax-M3",
      apiKey: "sk-other",
    };
    const { saveModelProfile } = installSettings([DS_PROFILE, other], "pf-ds");
    const host = await renderPanel();
    const refresh = buttonByText(host, "刷新");
    await act(async () => { refresh?.click(); });
    expect(host.textContent).toContain("10/10000");

    const otherCard = Array.from(host.querySelectorAll<HTMLButtonElement>(".cy-model-profile"))
      .find((card) => card.textContent?.includes("其它档案"));
    await act(async () => { otherCard?.click(); });
    expect(host.textContent).not.toContain("10/10000");
    const dsCard = Array.from(host.querySelectorAll<HTMLButtonElement>(".cy-model-profile"))
      .find((card) => card.textContent?.includes("DS 档案"));
    await act(async () => { dsCard?.click(); });
    // 重新进入 DS 档案：旧水位状态已重置
    expect(host.textContent).toContain("点击刷新查看当前用量");
    expect(host.textContent).not.toContain("10/10000");

    const save = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.replace(/\s/g, "") === "保存档案");
    await act(async () => { save?.click(); });
    const payload = saveModelProfile.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload).toEqual(expect.objectContaining({
      dsFilesAutoCleanup: false,
      dsFilesWarnThreshold: 75,
      dsFilesCleanupThreshold: 92,
    }));
  });
});

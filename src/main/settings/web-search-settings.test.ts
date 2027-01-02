import { describe, expect, it, vi, beforeEach } from "vitest";

// !186 P2-4：设置归一化/解析的可达性测试——原 deepseek 用例直接 setSearchConfig 注入，
// 绕过了设置层，无法证明「UI 可达」（bot 审查点名）。本文件钉住设置层行为。
describe("web-search 设置归一化（!186 P2-4）", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("normalize 保留 deepseek/zhipu 引擎与 key，非法引擎回落 off", async () => {
    const { normalizeGeneralSettings } = await import("./settings-facade");
    const ok = normalizeGeneralSettings({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      searchEngine: "deepseek", searchDeepseekKey: "sk-xxx", searchZhipuKey: "zp-yyy",
    } as any);
    expect(ok.searchEngine).toBe("deepseek");
    expect(ok.searchDeepseekKey).toBe("sk-xxx");
    expect(ok.searchZhipuKey).toBe("zp-yyy");

    const bad = normalizeGeneralSettings({ searchEngine: "google" } as any);
    expect(bad.searchEngine).toBe("off");
    expect(bad.searchDeepseekKey).toBe("");
  });

  it("zhipu 引擎合法且 key 归一化保留", async () => {
    const { normalizeGeneralSettings } = await import("./settings-facade");
    const ok = normalizeGeneralSettings({ searchEngine: "zhipu", searchZhipuKey: "zp-k" } as any);
    expect(ok.searchEngine).toBe("zhipu");
    expect(ok.searchZhipuKey).toBe("zp-k");
  });

  it("DeepSeek 搜索 key 缺省复用对话渠道 DeepSeek key，显式填写可覆盖（!186 复审 P2-3）", async () => {
    const { resolveSearchDeepseekKeyFrom } = await import("./settings-facade");
    const deepseekProvider = "DeepSeek（深度求索）";
    const chatOnly = {
      provider: "ChatGPT（OpenAI）",
      apiKey: "sk-gpt",
      perProvider: {
        "ChatGPT（OpenAI）": { baseUrl: "https://api.openai.com/v1", model: "gpt", apiKey: "sk-gpt" },
      },
      modelProfiles: [],
      defaultModelProfileId: undefined,
    } as never;
    expect(resolveSearchDeepseekKeyFrom("", chatOnly)).toBe("");

    const withProfile = {
      ...chatOnly,
      modelProfiles: [
        { id: "p-gpt", provider: "ChatGPT（OpenAI）", baseUrl: "", model: "gpt", apiKey: "sk-gpt" },
        { id: "p-ds", provider: deepseekProvider, baseUrl: "https://api.deepseek.com", model: "deepseek-flash", apiKey: "sk-chat-ds" },
      ],
      defaultModelProfileId: "p-gpt",
    } as never;
    expect(resolveSearchDeepseekKeyFrom("  ", withProfile)).toBe("sk-chat-ds");
    expect(resolveSearchDeepseekKeyFrom("sk-custom", withProfile)).toBe("sk-custom");

    const defaultDeepseek = {
      ...withProfile,
      perProvider: {
        ...(withProfile as { perProvider: Record<string, unknown> }).perProvider,
        [deepseekProvider]: { baseUrl: "https://api.deepseek.com", model: "deepseek-flash", apiKey: "sk-default-ds" },
      },
      modelProfiles: [
        { id: "p-ds", provider: deepseekProvider, baseUrl: "https://api.deepseek.com", model: "deepseek-flash", apiKey: "sk-default-ds" },
      ],
      defaultModelProfileId: "p-ds",
    } as never;
    expect(resolveSearchDeepseekKeyFrom("", defaultDeepseek)).toBe("sk-default-ds");
  });

});

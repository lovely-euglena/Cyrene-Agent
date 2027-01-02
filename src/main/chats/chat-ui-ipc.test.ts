import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../shared/ipc-channels";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => unknown>(),
  sessions: new Map<string, { id: string; modelProfileId?: string; model?: string }>(),
  settings: {
    provider: "MiniMax（稀宇科技）",
    model: "MiniMax-M3",
    baseUrl: "https://api.minimaxi.com/anthropic",
    apiKey: "global-key",
    perProvider: {},
    modelProfiles: [{
      id: "openai-profile",
      provider: "ChatGPT（OpenAI）",
      model: "gpt-5.6",
      models: ["gpt-5.6", "gpt-5.6-mini"],
      baseUrl: "https://api.openai.com/v1",
      apiKey: "profile-key",
      explicitTransport: "openai" as const,
      reasoning: { mode: "on" as const, effort: "high" as const },
    }],
    thinkingOverride: -1 as const,
    defaultModelProfileId: undefined as string | undefined,
  },
  saveModelSettings: vi.fn(),
  saveModelProfile: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
    on: vi.fn(),
  },
}));

vi.mock("../settings/model-settings", async () => {
  // 复用 shared 四件套的真实语义拼出④：mock 只替换磁盘读写，不手写解析规则
  const sessionModel = await import("../../shared/session-model");
  return {
    loadModelSettings: () => mocks.settings,
    loadVisionConfig: () => null,
    resolveModelSettingsProfile: (settings: typeof mocks.settings, id?: string) => {
      const profile = settings.modelProfiles.find((candidate) => candidate.id === id);
      return profile ? { ...settings, ...profile } : settings;
    },
    resolveSessionModelSettings: (
      settings: typeof mocks.settings,
      session: { modelProfileId?: string; model?: string },
    ) => {
      const binding = sessionModel.resolveSessionProfileBinding(settings, session);
      if (!binding.profile) return settings;
      const profile = settings.modelProfiles.find((candidate) => candidate.id === binding.resolvedProfileId);
      const expanded = profile ? { ...settings, ...profile } : settings;
      const model = sessionModel.resolveEffectiveSessionModel(session, binding);
      return model && model !== expanded.model ? { ...expanded, model } : expanded;
    },
    saveModelSettings: mocks.saveModelSettings,
    listSavedModelProfiles: (settings: typeof mocks.settings) => settings.modelProfiles,
    getDefaultModelProfile: (settings: typeof mocks.settings) =>
      settings.modelProfiles.find((candidate: { id: string }) => candidate.id === settings.defaultModelProfileId)
      ?? settings.modelProfiles[0],
    saveModelProfile: mocks.saveModelProfile,
  };
});

vi.mock("./chats-store", () => ({
  getSession: (id: string) => mocks.sessions.get(id),
  getSessionRecord: (id: string) => mocks.sessions.get(id) ?? null,
}));

describe("chat reasoning IPC", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.handlers.clear();
    mocks.sessions.clear();
    mocks.saveModelSettings.mockReset();
    mocks.saveModelProfile.mockReset();
  });

  async function register() {
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({
      live2dWindowLifecycle: { getDiagnostics: () => ({}) },
      windowManager: null,
    });
  }

  it("reads reasoning capability from the model profile bound to the current session", async () => {
    mocks.sessions.set("session-openai", { id: "session-openai", modelProfileId: "openai-profile" });
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    expect(handler({}, { sessionId: "session-openai" })).toMatchObject({
      providerKey: "ChatGPT（OpenAI）",
      providerId: "chatgpt",
      model: "gpt-5.6",
      preference: { mode: "on", effort: "high" },
      thinkingOverride: 0,
      transport: "openai",
      modelProfileId: "openai-profile",
    });
  });

  it("writes reasoning only to the model profile bound to the current session", async () => {
    mocks.sessions.set("session-openai", { id: "session-openai", modelProfileId: "openai-profile" });
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_SET_REASONING);
    if (!handler) throw new Error("reasoning update handler was not registered");

    await handler({}, {
      sessionId: "session-openai",
      providerKey: "ChatGPT（OpenAI）",
      preference: { mode: "on", effort: "max" },
    });

    expect(mocks.saveModelProfile).toHaveBeenCalledWith(expect.objectContaining({
      id: "openai-profile",
      provider: "ChatGPT（OpenAI）",
      reasoning: { mode: "on", effort: "max" },
    }));
    expect(mocks.saveModelSettings).not.toHaveBeenCalled();
  });

  it("resolves the default model profile on the welcome screen instead of the empty top-level mirror", async () => {
    // 用户实际场景：顶层 provider 指向 MiniMax 但配置在档案里（顶层 model 为空壳）
    mocks.settings.model = "";
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    expect(handler({}, {})).toMatchObject({
      providerKey: "ChatGPT（OpenAI）",
      model: "gpt-5.6",
      modelProfileId: "openai-profile",
    });
    mocks.settings.model = "MiniMax-M3";
  });

  it("prefers the renderer pending modelProfileId on the welcome screen", async () => {
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    expect(handler({}, { modelProfileId: "openai-profile" })).toMatchObject({
      modelProfileId: "openai-profile",
      preference: { mode: "on", effort: "high" },
    });
  });

  it("欢迎页按暂存 model 解析档位（默认档案无 modelProfileId 时可用；清单外/失效档案回退默认）", async () => {
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    // 档案内非默认模型：按所选模型解析，而不是档案默认模型
    expect(handler({}, { modelProfileId: "openai-profile", model: "gpt-5.6-mini" })).toMatchObject({
      model: "gpt-5.6-mini",
      modelProfileId: "openai-profile",
    });
    // 欢迎页停留在默认档案时 ChatPage 不传 modelProfileId：仍接受默认档案清单内的暂存模型
    expect(handler({}, { model: "gpt-5.6-mini" })).toMatchObject({
      model: "gpt-5.6-mini",
      modelProfileId: "openai-profile",
    });
    // 清单外模型回退档案默认
    expect(handler({}, { modelProfileId: "openai-profile", model: "not-in-list" })).toMatchObject({
      model: "gpt-5.6",
      modelProfileId: "openai-profile",
    });
    // 显式档案 id 已失效：不接受其 model，回退默认档案默认模型
    expect(handler({}, { modelProfileId: "deleted-profile", model: "gpt-5.6-mini" })).toMatchObject({
      model: "gpt-5.6",
      modelProfileId: "openai-profile",
    });
  });

  it("writes reasoning to the default profile when no session exists (GET/SET 对称)", async () => {
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_SET_REASONING);
    if (!handler) throw new Error("reasoning update handler was not registered");

    await handler({}, {
      providerKey: "ChatGPT（OpenAI）",
      modelProfileId: "openai-profile",
      preference: { mode: "on", effort: "max" },
    });

    expect(mocks.saveModelProfile).toHaveBeenCalledWith(expect.objectContaining({
      id: "openai-profile",
      reasoning: { mode: "on", effort: "max" },
    }));
    expect(mocks.saveModelSettings).not.toHaveBeenCalled();
  });

  it("rejects a reasoning write whose provider does not match the target profile", async () => {
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_SET_REASONING);
    if (!handler) throw new Error("reasoning update handler was not registered");

    await handler({}, {
      providerKey: "MiniMax（稀宇科技）",
      modelProfileId: "openai-profile",
      preference: { mode: "on", effort: "max" },
    });

    expect(mocks.saveModelProfile).not.toHaveBeenCalled();
    expect(mocks.saveModelSettings).not.toHaveBeenCalled();
  });

  it("会话带清单内模型 → GET reasoning 按会话模型返回（UI 只认 effective）", async () => {
    mocks.sessions.set("session-openai", {
      id: "session-openai",
      modelProfileId: "openai-profile",
      model: "gpt-5.6-mini",
    });
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    expect(handler({}, { sessionId: "session-openai" })).toMatchObject({
      model: "gpt-5.6-mini",
      modelProfileId: "openai-profile",
    });
  });

  it("#10 同档案内切模型：GET 按会话模型返回，档案 saved 偏好原样（effective 不回写 saved）", async () => {
    // 档案 saved reasoning = { on, high }；会话切到清单内小模型后：
    // 模型按会话取，推理偏好仍继承档案 saved，且 GET 不得触发任何写盘
    mocks.sessions.set("session-mini", {
      id: "session-mini",
      modelProfileId: "openai-profile",
      model: "gpt-5.6-mini",
    });
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    expect(handler({}, { sessionId: "session-mini" })).toMatchObject({
      model: "gpt-5.6-mini",
      preference: { mode: "on", effort: "high" },
      modelProfileId: "openai-profile",
    });
    expect(mocks.saveModelProfile).not.toHaveBeenCalled();
    expect(mocks.saveModelSettings).not.toHaveBeenCalled();
  });

  it("会话绑定失效 → 回退默认档案默认模型，raw 会话模型不串档（#19）", async () => {
    // raw model = gpt-5.6-mini（恰好在回退档案清单里也不认——绑定失效时一并失效）
    mocks.sessions.set("session-stale", {
      id: "session-stale",
      modelProfileId: "deleted-profile",
      model: "gpt-5.6-mini",
    });
    await register();
    const handler = mocks.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    if (!handler) throw new Error("reasoning state handler was not registered");

    expect(handler({}, { sessionId: "session-stale" })).toMatchObject({
      model: "gpt-5.6",
      modelProfileId: "openai-profile",
    });
  });
});

describe("chat ingest IPC contract", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.handlers.clear();
  });

  async function ingestHandler() {
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({
      live2dWindowLifecycle: { getDiagnostics: () => ({}) },
      windowManager: null,
    });
    const handler = mocks.handlers.get(IPC.CHAT_INGEST_FILES);
    if (!handler) throw new Error("ingest files handler was not registered");
    return handler;
  }

  type IngestedAttachment = Record<string, unknown> & { previewUrl?: string };

  async function runIngest(payload: unknown): Promise<IngestedAttachment[]> {
    const handler = await ingestHandler();
    return await handler({}, payload) as IngestedAttachment[];
  }

  it("accepts preload {path,mime} payload and returns an image attachment for png", async () => {
    const result = await runIngest([{ path: "C:/tmp/photo.png", mime: "image/png" }]);

    expect(result).toEqual([
      expect.objectContaining({
        name: "photo.png",
        kind: "image",
        filePath: "C:/tmp/photo.png",
        mime: "image/png",
        status: "pending",
      }),
    ]);
    expect(result[0].previewUrl).toContain("photo.png");
  });

  it("forwards the preload MIME as a fallback for extensionless image paths", async () => {
    const result = await runIngest([{ path: "C:/tmp/clipboard-image", mime: "image/png" }]);

    expect(result).toEqual([
      expect.objectContaining({
        name: "clipboard-image",
        kind: "image",
        mime: "image/png",
        status: "pending",
      }),
    ]);
  });

  it("returns status error for unsupported archives from preload payload", async () => {
    const result = await runIngest([{ path: "C:/tmp/archive.zip", mime: "application/zip" }]);

    expect(result).toEqual([
      expect.objectContaining({
        name: "archive.zip",
        kind: "unsupported",
        filePath: "C:/tmp/archive.zip",
        status: "error",
        reason: expect.stringContaining(".zip"),
      }),
    ]);
  });

  it("keeps known non-image extensions authoritative even when renderer reports image MIME", async () => {
    const svg = await runIngest([{ path: "C:/tmp/icon.svg", mime: "image/svg+xml" }]);
    expect(svg).toEqual([
      expect.objectContaining({
        name: "icon.svg",
        kind: "document",
        status: "pending",
      }),
    ]);

    const ico = await runIngest([{ path: "C:/tmp/favicon.ico", mime: "image/x-icon" }]);
    expect(ico).toEqual([
      expect.objectContaining({
        name: "favicon.ico",
        kind: "unsupported",
        status: "error",
        reason: expect.stringContaining(".ico"),
      }),
    ]);
  });

  it("keeps legacy string[] input and drops malformed or empty/whitespace entries", async () => {
    const result = await runIngest([
      "C:/tmp/notes.md",
      "",
      "   ",
      null,
      { path: "" },
      { path: "   " },
      { mime: "image/png" },
      { path: 123 },
      { path: " C:/tmp/photo.jpg ", mime: "  image/jpeg  " },
    ]);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ name: "notes.md", kind: "document", status: "pending" });
    expect(result[1]).toMatchObject({ name: "photo.jpg", kind: "image", filePath: "C:/tmp/photo.jpg", mime: "image/jpeg" });
  });

  it("returns an empty list when no valid entries remain", async () => {
    expect(await runIngest([])).toEqual([]);
    expect(await runIngest([{ path: "" }, { path: "  " }, "  ", { mime: "image/png" }])).toEqual([]);
  });
});

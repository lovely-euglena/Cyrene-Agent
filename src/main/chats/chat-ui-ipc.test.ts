import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../shared/ipc-channels";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => unknown>(),
  sessions: new Map<string, { id: string; modelProfileId?: string; model?: string }>(),
  clipboard: {
    read: vi.fn((_format: string): string => ""),
  },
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
  clipboard: mocks.clipboard,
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


describe("CHAT_INGEST_FILES 形态兼容（!136 复审 P0）", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.handlers.clear();
  });

  it("preload 的 {path, mime} 对象数组与 string[] 都产出附件描述", async () => {
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({
      live2dWindowLifecycle: { getDiagnostics: () => ({}) },
      windowManager: null,
    });
    const handler = mocks.handlers.get(IPC.CHAT_INGEST_FILES);
    expect(handler).toBeDefined();
    // {path, mime} 对象形态（preload ingestDroppedFiles 实发）——原实现过滤为空
    const fromObjects = await handler({} as never, [{ path: "/tmp/a.pdf", mime: "application/pdf" }]);
    expect(Array.isArray(fromObjects)).toBe(true);
    expect(fromObjects).toHaveLength(1);
    // string 形态向后兼容
    const fromStrings = await handler({} as never, ["/tmp/b.txt"]);
    expect(fromStrings).toHaveLength(1);
    // 混合+垃圾条目：string 按契约原样当路径（含 "junk"）；对象必须有 path；数字/无 path 对象剔除
    const mixed = await handler({} as never, [{ path: "/tmp/c.md" }, "junk", 42, { mime: "x" }, "/tmp/d.png"]);
    expect(mixed).toHaveLength(3);
    expect((mixed[0] as { name: string }).name).toBe("c.md");
    // 空输入
    expect(await handler({} as never, [])).toEqual([]);
    expect(await handler({} as never, "not-array")).toEqual([]);
  });

  it("mime 兜底：无扩展名文件 + image/png → kind image（审查 P1-1 回归锁）", async () => {
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({
      live2dWindowLifecycle: { getDiagnostics: () => ({}) },
      windowManager: null,
    });
    const handler = mocks.handlers.get(IPC.CHAT_INGEST_FILES);
    // 文件名无扩展名——仅靠 mime 判定图片；mime 丢失时会被判 document/unsupported
    const result = await handler({} as never, [{ path: "/tmp/paste-noext", mime: "image/png" }]);
    expect(result).toHaveLength(1);
    expect((result[0] as { kind: string }).kind).toBe("image");
  });
});

describe("CHAT_PASTE_FILES（!136 审查 P1-2/P1-7）", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.resetModules();
    mocks.handlers.clear();
    mocks.clipboard.read.mockReset().mockReturnValue("");
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function registerWithChatWindow() {
    const windowState = await import("../windows/window-state");
    const webContents = { id: 7 };
    const chatWindow = { webContents, isDestroyed: () => false };
    windowState.setReactChatWindow(chatWindow as never);
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({
      live2dWindowLifecycle: { getDiagnostics: () => ({}) },
      windowManager: null,
    });
    const handler = mocks.handlers.get(IPC.CHAT_PASTE_FILES);
    if (!handler) throw new Error("CHAT_PASTE_FILES handler was not registered");
    return { handler, chatWindow };
  }

  it("仅聊天窗口 sender 可调用；其他窗口返回 forbidden 且不读取剪贴板", async () => {
    const { handler, chatWindow } = await registerWithChatWindow();
    await expect(handler({ sender: {} } as never)).resolves.toEqual({ ok: false, error: "forbidden" });
    expect(mocks.clipboard.read).not.toHaveBeenCalled();

    await expect(handler({ sender: chatWindow.webContents } as never)).resolves.toEqual({
      ok: true,
      attachments: [],
    });
    expect(mocks.clipboard.read).toHaveBeenCalledTimes(1);
    expect(mocks.clipboard.read).toHaveBeenCalledWith("text/uri-list");
  });

  it("读取 file:// URI 文件并去重，忽略非 file URI、目录与缺失文件", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-paste-files-"));
    tempDirs.push(dir);
    const textPath = path.join(dir, "a.txt");
    const imagePath = path.join(dir, "pic.png");
    const subdir = path.join(dir, "sub");
    fs.writeFileSync(textPath, "hello");
    fs.writeFileSync(imagePath, "png");
    fs.mkdirSync(subdir);
    const uriList = [
      "# comment",
      pathToFileURL(textPath).toString(),
      pathToFileURL(textPath).toString(),
      pathToFileURL(imagePath).toString(),
      pathToFileURL(subdir).toString(),
      "https://example.com/a.txt",
      pathToFileURL(path.join(dir, "missing.txt")).toString(),
    ].join("\r\n");
    mocks.clipboard.read.mockImplementation((format) => format === "text/uri-list" ? uriList : "");

    const { handler, chatWindow } = await registerWithChatWindow();
    const result = await handler({ sender: chatWindow.webContents } as never) as {
      ok: boolean;
      attachments: Array<{ name: string; kind: string }>;
    };

    expect(result.ok).toBe(true);
    expect(result.attachments.map((item) => ({ name: item.name, kind: item.kind }))).toEqual([
      { name: "a.txt", kind: "document" },
      { name: "pic.png", kind: "image" },
    ]);
    expect(mocks.clipboard.read).toHaveBeenCalledWith("text/uri-list");
  });

  it("剪贴板读取失败返回 ok=false 与错误信息，不与空结果混淆（审查 P2-1）", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { handler, chatWindow } = await registerWithChatWindow();
      mocks.clipboard.read.mockImplementationOnce(() => {
        throw new Error("read denied");
      });
      await expect(handler({ sender: chatWindow.webContents } as never)).resolves.toEqual({
        ok: false,
        error: "read denied",
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});

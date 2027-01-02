import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  general: {
    taskModelProfileId: "p1" as string | undefined,
    taskModel: "b" as string | undefined,
    taskCharacterPersonaEnabled: false,
  },
  model: {
    provider: "GlobalProvider",
    baseUrl: "https://global.example/v1",
    model: "global-default",
    apiKey: "global-key",
    multimodal: false,
    contextWindowTokens: 64_000,
    modelProfiles: [{
      id: "p1",
      provider: "ProfileProvider",
      baseUrl: "https://profile.example/v1",
      model: "a",
      apiKey: "profile-key",
      explicitTransport: "openai" as const,
      models: ["a", "b"],
      modelOptions: { a: { multimodal: true } },
    }],
  },
}));

vi.mock("../settings/settings-facade", () => ({
  loadGeneralSettings: () => settings.general,
}));

vi.mock("../settings/model-settings", () => ({
  loadModelSettings: () => settings.model,
  listSavedModelProfiles: (input: typeof settings.model) => input.modelProfiles ?? [],
  resolveModelSettingsProfile: (input: typeof settings.model, id?: string) => {
    const profile = input.modelProfiles.find((item) => item.id === id) ?? input.modelProfiles[0];
    if (!profile) return input;
    const option = profile.modelOptions?.[profile.model as keyof typeof profile.modelOptions];
    return {
      ...input,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      model: profile.model,
      apiKey: profile.apiKey,
      explicitTransport: profile.explicitTransport,
      multimodal: option?.multimodal ?? input.multimodal,
      contextWindowTokens: input.contextWindowTokens,
    };
  },
}));

import { TaskSessionStore } from "../tasks/task-session-store";
import { createTaskExecutor } from "./task-runtime";
import type { ToolDefinition } from "./tools/registry/tool-registry";

const roots: string[] = [];

function createStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-task-model-"));
  roots.push(root);
  return new TaskSessionStore(root, {
    createId: () => "task-model-1",
    createChildRunId: () => "child-run-model",
  });
}

const parent = {
  parentConversationId: "conversation-model",
  parentRunId: "parent-run-model",
  mode: "code" as const,
  systemPrompt: "parent persona",
  vendorConfig: { provider: "fake", model: "fake" } as never,
  tools: [] as ToolDefinition[],
  resolvedWorkspaceRoot: "E:\\project",
  checkPermission: vi.fn(async () => true),
};

afterEach(() => {
  settings.general.taskModelProfileId = "p1";
  settings.general.taskModel = "b";
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("TaskRuntime 任务模型覆盖（审查 !149 P2-1）", () => {
  it("未配置模型级 multimodal 时回退全局设置，而非档案默认模型 a 的 modelOption", async () => {
    const store = createStore();
    const runHarness = vi.fn(async () => ({
      finalAnswer: "完成。",
      finalState: { todoItems: [], uncertainEffects: [] },
      terminated: false,
      rounds: 1,
      terminal: { status: "success" as const, externalEffectsMayContinue: false },
    }));
    const execute = createTaskExecutor({ parent, store, runHarness });

    await execute({
      description: "覆盖模型",
      prompt: "执行。",
      subagentType: "general",
      companionId: "风堇",
    });

    const input = runHarness.mock.calls[0]![0] as {
      vendorConfig: { model: string; baseUrl: string };
      toolContext: { imageRouteSettings?: { multimodal?: boolean; model: string; provider?: string } };
      config: { contextWindowTokens?: number };
    };
    expect(input.vendorConfig).toMatchObject({ model: "b", baseUrl: "https://profile.example/v1" });
    expect(input.toolContext.imageRouteSettings).toMatchObject({
      model: "b",
      provider: "ProfileProvider",
      multimodal: false,
    });
    expect(input.config.contextWindowTokens).toBe(64_000);
  });

  it("任务模型自身 modelOption.multimodal 覆盖全局设置", async () => {
    settings.model.modelProfiles[0]!.modelOptions = { a: undefined, b: { multimodal: true } } as never;
    const store = createStore();
    const runHarness = vi.fn(async () => ({
      finalAnswer: "完成。",
      finalState: { todoItems: [], uncertainEffects: [] },
      terminated: false,
      rounds: 1,
      terminal: { status: "success" as const, externalEffectsMayContinue: false },
    }));
    const execute = createTaskExecutor({ parent, store, runHarness });

    await execute({
      description: "覆盖模型",
      prompt: "执行。",
      subagentType: "general",
      companionId: "风堇",
    });

    const input = runHarness.mock.calls[0]![0] as {
      toolContext: { imageRouteSettings?: { multimodal?: boolean } };
    };
    expect(input.toolContext.imageRouteSettings?.multimodal).toBe(true);
  });
});

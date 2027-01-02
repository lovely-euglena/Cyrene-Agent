import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runHarness, permissionCheck, getById } = vi.hoisted(() => ({
  runHarness: vi.fn(),
  permissionCheck: vi.fn(),
  getById: vi.fn(),
}));

vi.mock("./harness", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./harness")>();
  return { ...actual, runCyreneHarness: runHarness };
});

vi.mock("./tools/registry/tool-registry", () => ({
  toolRegistry: {
    getEnabledTools: vi.fn(() => []),
    getById,
  },
}));

vi.mock("../permission", () => ({
  checkPermission: permissionCheck,
}));

vi.mock("../prompts/prompt-loader", () => ({
  loadPromptFile: vi.fn(() => "runtime policy"),
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn() },
}));

import { runHarnessWithAdapter } from "./harness-adapter";
import type { HarnessInput } from "./harness";
import { app } from "electron";
import { contextRefRegistry } from "./tools/registry/tool-context";

let userDataRoot: string;

describe("runHarnessWithAdapter cancellation context", () => {
  beforeEach(() => {
    userDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-adapter-cancel-"));
    vi.mocked(app.getPath).mockReturnValue(userDataRoot);
    runHarness.mockReset();
    permissionCheck.mockReset();
    getById.mockReset();
    runHarness.mockResolvedValue({
      finalAnswer: "done",
      finalState: { todoItems: [], uncertainEffects: [] },
      terminated: true,
      rounds: 1,
    });
  });

  afterEach(() => {
    fs.rmSync(userDataRoot, { recursive: true, force: true });
  });

  it("threads the same run signal into tools, permission, and clarification", async () => {
    const signal = new AbortController().signal;
    const clarify = vi.fn(async () => ({ answers: [] }));
    getById.mockReturnValue({
      id: "read_file",
      name: "Read File",
      description: "reads a file",
      risk: "safe",
    });
    permissionCheck.mockResolvedValue({ allowed: true });

    await runHarnessWithAdapter({
      runId: "run-signal",
      settings: {
        provider: "test",
        baseUrl: "",
        model: "",
        apiKey: "",
        contextWindowTokens: 256_000,
      },
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 60_000,
      toolSystemContent: "",
      soulSystemBaseContent: "",
      executionMode: "work",
      requestUserClarification: clarify,
    } as never, signal, vi.fn());

    const input = runHarness.mock.calls[0]?.[0] as HarnessInput;
    expect(input.signal).toBe(signal);
    expect(input.toolContext?.signal).toBe(signal);

    await input.checkPermission?.("read_file", { path: "x" });
    expect(permissionCheck).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run-signal",
      signal,
    }));

    await input.requestUserClarification?.({ question: "continue?" });
    expect(clarify).toHaveBeenCalledWith({ question: "continue?" }, signal);
  });

  it("finally 只清理本 run 签发的 contextRefs：不误清同会话并发 run，异常路径也清理（审查 !149 P1-5/P2-5）", async () => {
    let issuedByRun = "";
    let issuedByOther = "";
    let conversationId = "";
    runHarness.mockImplementationOnce(async (input: HarnessInput) => {
      conversationId = input.toolContext!.conversationId!;
      issuedByOther = contextRefRegistry.issue({
        conversationId,
        runId: "concurrent-run",
        domain: "tool-image",
        kind: "image",
        expiresAt: Date.now() + 60_000,
        value: { dataUrl: "data:image/png;base64,T1RIRVI=" },
      });
      issuedByRun = contextRefRegistry.issue({
        conversationId,
        runId: input.runId!,
        domain: "tool-image",
        kind: "image",
        expiresAt: Date.now() + 60_000,
        value: { dataUrl: "data:image/png;base64,UlVO" },
      });
      return {
        finalAnswer: "done",
        finalState: { todoItems: [], uncertainEffects: [] },
        terminated: true,
        rounds: 1,
        terminal: { status: "success", externalEffectsMayContinue: false },
      };
    });

    await runHarnessWithAdapter({
      runId: "run-cleanup",
      conversationId: "conv-shared",
      settings: { provider: "test", baseUrl: "", model: "", apiKey: "", contextWindowTokens: 256_000 },
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 60_000,
      toolSystemContent: "",
      soulSystemBaseContent: "",
      executionMode: "work",
    } as never, new AbortController().signal, vi.fn());

    expect(() => contextRefRegistry.resolve(issuedByRun, conversationId)).toThrow("E_CONTEXT_REF_NOT_FOUND");
    expect(contextRefRegistry.resolve(issuedByOther, conversationId)).toEqual({ dataUrl: "data:image/png;base64,T1RIRVI=" });
    contextRefRegistry.clearRun("concurrent-run");

    // 异常穿透路径同样清理本 run 的引用
    let issuedOnThrow = "";
    runHarness.mockImplementationOnce(async (input: HarnessInput) => {
      conversationId = input.toolContext!.conversationId!;
      issuedOnThrow = contextRefRegistry.issue({
        conversationId,
        runId: input.runId!,
        domain: "tool-image",
        kind: "image",
        expiresAt: Date.now() + 60_000,
        value: { dataUrl: "data:image/png;base64,VEhST1c=" },
      });
      throw new Error("boom");
    });
    await expect(runHarnessWithAdapter({
      runId: "run-throw",
      conversationId: "conv-shared",
      settings: { provider: "test", baseUrl: "", model: "", apiKey: "", contextWindowTokens: 256_000 },
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 60_000,
      toolSystemContent: "",
      soulSystemBaseContent: "",
      executionMode: "work",
    } as never, new AbortController().signal, vi.fn())).rejects.toThrow("boom");
    expect(() => contextRefRegistry.resolve(issuedOnThrow, conversationId)).toThrow("E_CONTEXT_REF_NOT_FOUND");
  });

  it("passes the mobile non-interactive policy and allows tools without approval", async () => {
    getById.mockReturnValue({
      id: "write_file",
      name: "Write File",
      description: "writes a file",
      risk: "dangerous",
    });

    await runHarnessWithAdapter({
      runId: "run-mobile-all",
      settings: {
        provider: "test",
        baseUrl: "",
        model: "",
        apiKey: "",
        contextWindowTokens: 256_000,
      },
      messages: [{ role: "user", content: "写文件" }],
      timeoutMs: 60_000,
      toolSystemContent: "",
      soulSystemBaseContent: "",
      executionMode: "work",
      harnessInteractiveTools: false,
      permissionMode: "allow_all",
    } as never, new AbortController().signal, vi.fn());

    const input = runHarness.mock.calls[0]?.[0] as HarnessInput;
    expect(input.includeInteractiveTools).toBe(false);
    expect(input.toolContext?.permissionMode).toBe("allow_all");
    await expect(input.checkPermission?.("write_file", { path: "x" })).resolves.toBe(true);
    expect(permissionCheck).not.toHaveBeenCalled();
  });
});

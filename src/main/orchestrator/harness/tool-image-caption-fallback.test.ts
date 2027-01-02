// 工具图片直发 400 降级链（IKLRQH 后续）——纯变换 + harness 级门控/重试/取消。
import { beforeEach, describe, expect, it, vi } from "vitest";

const { callLLMMock, captionImageMock } = vi.hoisted(() => ({
  callLLMMock: vi.fn(),
  captionImageMock: vi.fn(),
}));

vi.mock("../../settings/model-settings", () => ({
  resolveModelSettingsProfile: (s: unknown) => s,
  loadModelSettings: () => ({}),
}));
vi.mock("../vision-captioner", () => ({
  captionImage: (...args: unknown[]) => captionImageMock(...args),
}));
vi.mock("./harness-llm", () => ({
  callLLM: (...args: unknown[]) => callLLMMock(...args),
  summarizeHistory: vi.fn(),
}));

import { AgentRuntimeError } from "../agent-runtime-error";
import { captionToolImagesForRetry, runCyreneHarness } from "./cyrene-harness";
import type { HarnessInput } from "./types";
import type { ChatMessage, ChatResponse } from "../vendors/types";

const PNG_DATA_URL = "data:image/png;base64,QUJD";
const VISION = { baseUrl: "https://v.test", apiKey: "k", model: "vlm" };

function toolWithImage(name: string, images: string[] = [PNG_DATA_URL]): ChatMessage {
  return {
    role: "tool",
    toolCallId: "tc1",
    name,
    content: [
      { type: "text", text: "{\"outcome\":\"success\",\"output\":\"[网页截图直发主模型；1280x720]\"}" },
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ],
  };
}

function assistantResponse(text = "done"): ChatResponse {
  return {
    assistantMessage: { role: "assistant", content: text },
    text,
    toolCalls: [],
    finishReason: "stop",
    raw: {},
  };
}

function http400(): AgentRuntimeError {
  return new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "HTTP 400", {
    modelFailure: { provider: "test", model: "m", category: "UNKNOWN", status: 400 },
  });
}

function harnessInput(overrides: Partial<HarnessInput> = {}): HarnessInput {
  return {
    systemPrompt: "system",
    messages: [
      { role: "user", content: "看看图" },
      toolWithImage("browser_screenshot"),
    ],
    tools: [],
    vendorConfig: { provider: "test", baseUrl: "https://api.test/v1", model: "m", apiKey: "k" },
    toolContext: {
      userQuery: "看看图",
      conversationId: "c1",
      runId: "run-1",
      imageRouteSettings: {
        multimodal: true,
        explicitTransport: "openai",
        baseUrl: "https://api.test/v1",
        apiKey: "k",
        model: "m",
        vision: VISION,
      },
    },
    config: { modelRequestMaxRetries: 0, modelRequestIdleTimeoutMs: 60_000 },
    ...overrides,
  } as HarnessInput;
}

beforeEach(() => {
  callLLMMock.mockReset();
  captionImageMock.mockReset();
});

describe("captionToolImagesForRetry", () => {
  it("不修改原消息，返回替换副本与 toolCallId 映射；多图全部转述", async () => {
    captionImageMock
      .mockResolvedValueOnce("第一张图描述")
      .mockResolvedValueOnce("第二张图描述");
    const original = toolWithImage("read_image", [PNG_DATA_URL, "https://example.test/b.png"]);
    const messages: ChatMessage[] = [{ role: "user", content: "q" }, original];

    const result = await captionToolImagesForRetry(messages, VISION);

    expect(result.changed).toBe(true);
    expect(Array.isArray(messages[1]!.content)).toBe(true);
    expect(Array.isArray(result.messages[1]!.content)).toBe(false);
    const text = result.messages[1]!.content as string;
    expect(text).toContain("图片直发不被当前端点支持");
    expect(text).toContain("第一张图描述");
    expect(text).toContain("第二张图描述");
    expect(result.replacements.get("tc1")).toBe(text);
    expect(captionImageMock).toHaveBeenNthCalledWith(
      1,
      { base64: "QUJD", mime: "image/png" },
      expect.stringContaining("read_image"),
      VISION,
      undefined,
    );
    expect(captionImageMock).toHaveBeenNthCalledWith(
      2,
      { url: "https://example.test/b.png" },
      expect.stringContaining("read_image"),
      VISION,
      undefined,
    );
  });

  it("转述失败字符串保留在替换文本中", async () => {
    captionImageMock.mockResolvedValue("[错误·运行时] 视觉模型请求超时");
    const result = await captionToolImagesForRetry([toolWithImage("read_image")], VISION);
    expect(result.messages[0]!.content).toContain("[错误·运行时] 视觉模型请求超时");
  });

  it("没有 tool 图片块时 changed=false", async () => {
    const messages: ChatMessage[] = [{ role: "tool", toolCallId: "tc2", name: "fs_list", content: "普通文本结果" }];
    const result = await captionToolImagesForRetry(messages, VISION);
    expect(result.changed).toBe(false);
    expect(result.messages[0]).toBe(messages[0]);
    expect(captionImageMock).not.toHaveBeenCalled();
  });

  it("取消信号在转述前/转述中生效（抛 AbortError）", async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(captionToolImagesForRetry([toolWithImage("read_image")], VISION, aborted.signal))
      .rejects.toMatchObject({ name: "AbortError" });

    const controller = new AbortController();
    captionImageMock.mockImplementation(async (...args: unknown[]) => {
      controller.abort();
      expect(args[3]).toBe(controller.signal);
      return "[错误·取消] 已取消";
    });
    await expect(captionToolImagesForRetry([toolWithImage("read_image")], VISION, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("400 降级链（harness 级）", () => {
  it("direct 400 → 剥图转独立 VLM 重试成功，原消息与 transcript 保持一致、不原地改写", async () => {
    callLLMMock.mockRejectedValueOnce(http400()).mockResolvedValueOnce(assistantResponse("recovered"));
    captionImageMock.mockResolvedValue("图里是猫");
    const input = harnessInput();
    const sharedRouteSettings = input.toolContext!.imageRouteSettings!;

    const result = await runCyreneHarness(input);

    expect(result.finalAnswer).toBe("recovered");
    expect(callLLMMock).toHaveBeenCalledTimes(2);
    const firstMessages = callLLMMock.mock.calls[0]![2] as ChatMessage[];
    expect(Array.isArray(firstMessages[1]!.content)).toBe(true);
    const retryMessages = callLLMMock.mock.calls[1]![2] as ChatMessage[];
    expect(Array.isArray(retryMessages[1]!.content)).toBe(false);
    expect(retryMessages[1]!.content).toContain("图里是猫");
    // run.messages/原输入没有被原地改写
    expect(Array.isArray(input.messages[1]!.content)).toBe(true);
    // 后续工具直接走 caption，避免再次直发撞 400；原地更新使子任务共享的旧引用也生效（审查 !149 P2-4）
    expect(input.toolContext?.imageRouteSettings?.multimodal).toBe(false);
    expect(input.toolContext?.imageRouteSettings).toBe(sharedRouteSettings);
    expect(sharedRouteSettings.multimodal).toBe(false);
  });

  it("终态结算同时清理 HarnessInput.runId 与 toolContext.runId（审查 !149 P2-3）", async () => {
    callLLMMock.mockResolvedValueOnce(assistantResponse("done"));
    const clearRun = vi.fn();
    const input = harnessInput({
      runId: "step:1",
      toolContext: {
        userQuery: "看看图",
        conversationId: "c1",
        runId: "child-run-1",
        contextRefs: { clearRun } as never,
      },
    });

    const result = await runCyreneHarness(input);

    expect(result.finalAnswer).toBe("done");
    expect(clearRun).toHaveBeenCalledWith("step:1");
    expect(clearRun).toHaveBeenCalledWith("child-run-1");
  });

  it("llm-host 形态 400（仅 status 透传、无厂商分类）同样触发剥图转述重试", async () => {
    callLLMMock.mockRejectedValueOnce(new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "[E_LLM_HTTP_400] bad request", {
      modelFailure: { provider: "llm-host", model: "m", category: "SERVER_ERROR", status: 400, retryable: false },
    })).mockResolvedValueOnce(assistantResponse("llm-host recovered"));
    captionImageMock.mockResolvedValue("图里是猫");
    const input = harnessInput();

    const result = await runCyreneHarness(input);

    expect(result.finalAnswer).toBe("llm-host recovered");
    expect(callLLMMock).toHaveBeenCalledTimes(2);
    expect(captionImageMock).toHaveBeenCalledTimes(1);
  });

  it("降级重试后的后续轮请求复用替换映射，不重复转述也不改 run.messages", async () => {
    callLLMMock
      .mockRejectedValueOnce(http400())
      .mockResolvedValueOnce({
        assistantMessage: {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc-next", name: "echo_tool", arguments: "{}" }],
        },
        text: "",
        toolCalls: [{ id: "tc-next", name: "echo_tool", arguments: "{}" }],
        finishReason: "tool_calls",
        raw: {},
      })
      .mockResolvedValueOnce(assistantResponse("third round"));
    captionImageMock.mockResolvedValue("图里是猫");
    const input = harnessInput({
      tools: [{
        id: "echo_tool",
        name: "echo",
        description: "echo",
        enabled: true,
        inputSchema: { type: "object", properties: {} },
        execute: async () => "ok",
      }],
    });

    const result = await runCyreneHarness(input);

    expect(result.finalAnswer).toBe("third round");
    expect(callLLMMock).toHaveBeenCalledTimes(3);
    expect(captionImageMock).toHaveBeenCalledTimes(1);
    // 第三轮仍把历史 tool 图片消息替换为转述文本副本，而非重新写回数组
    const thirdMessages = callLLMMock.mock.calls[2]![2] as ChatMessage[];
    const originalTool = thirdMessages.find((message) => message.role === "tool" && message.toolCallId === "tc1");
    expect(typeof originalTool?.content).toBe("string");
    expect(originalTool?.content).toContain("图里是猫");
    // run.messages 保持原始带图形态
    expect(Array.isArray(input.messages[1]!.content)).toBe(true);
  });

  it("降级重试仍 400 时不再二次降级（一次 run 只降级一次）", async () => {
    callLLMMock.mockRejectedValue(http400());
    captionImageMock.mockResolvedValue("转述");
    const input = harnessInput();

    const result = await runCyreneHarness(input);

    expect(result.terminateReason).toBe("error");
    expect(callLLMMock).toHaveBeenCalledTimes(2);
    expect(captionImageMock).toHaveBeenCalledTimes(1);
  });

  it("非 400 直接 rethrow，不触发转述", async () => {
    callLLMMock.mockRejectedValue(new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "HTTP 500", {
      modelFailure: { provider: "test", model: "m", category: "SERVER_ERROR", status: 500 },
    }));
    const input = harnessInput();

    const result = await runCyreneHarness(input);

    expect(result.terminateReason).toBe("error");
    expect(callLLMMock).toHaveBeenCalledTimes(1);
    expect(captionImageMock).not.toHaveBeenCalled();
  });

  it("没有独立 VLM 时 400 不降级，直接按原错误结算", async () => {
    callLLMMock.mockRejectedValue(http400());
    const input = harnessInput({
      toolContext: {
        userQuery: "看看图",
        conversationId: "c1",
        runId: "run-1",
        imageRouteSettings: {
          multimodal: true,
          explicitTransport: "openai",
          baseUrl: "https://api.test/v1",
          apiKey: "k",
          model: "m",
          vision: { baseUrl: "", apiKey: "", model: "" },
        },
      },
    });

    const result = await runCyreneHarness(input);

    expect(result.terminateReason).toBe("error");
    expect(callLLMMock).toHaveBeenCalledTimes(1);
    expect(captionImageMock).not.toHaveBeenCalled();
  });

  it("降级转述期间用户取消 → cancelled，而不是 error", async () => {
    const controller = new AbortController();
    callLLMMock.mockRejectedValue(http400());
    captionImageMock.mockImplementation(async () => {
      controller.abort();
      return "[错误·取消] 已取消";
    });
    const input = harnessInput({ signal: controller.signal });

    const result = await runCyreneHarness(input);

    expect(result.terminateReason).toBe("cancelled");
    expect(callLLMMock).toHaveBeenCalledTimes(1);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const { captionImageMock } = vi.hoisted(() => ({ captionImageMock: vi.fn() }));

vi.mock("../orchestrator/vision-captioner", () => ({
  captionImage: (...args: unknown[]) => captionImageMock(...args),
}));

import { registerBrowserPageTools } from "./browser-page-tools";
import { toolRegistry } from "../orchestrator/tools/registry/tool-registry";
import { ContextRefRegistry } from "../orchestrator/context-ref-registry";
import type { BrowserPanelController } from "./browser-panel-controller";

const screenshot = {
  ok: true as const,
  base64: "QUJD",
  width: 800,
  height: 600,
  url: "https://example.test/page",
  tabId: "tab-1",
};

function setupTool(overrides: Partial<{ captureControlScreenshot: ReturnType<typeof vi.fn> }> = {}) {
  const controller = {
    captureControlScreenshot: overrides.captureControlScreenshot ?? vi.fn(async () => screenshot),
  } as unknown as BrowserPanelController;
  registerBrowserPageTools(controller);
  return toolRegistry.getById("browser_screenshot")!;
}

const baseSettings = {
  baseUrl: "https://api.test/v1",
  apiKey: "k",
  model: "m",
};

beforeEach(() => {
  captionImageMock.mockReset();
});

describe("browser_screenshot 图片投递分支（审查 !149 P1-3）", () => {
  it("多模态 + OpenAI 直发：签发 contextRef 并返回图片直发标记", async () => {
    const tool = setupTool();
    const refs = new ContextRefRegistry();
    const output = await tool.execute({ question: "页面状态？" }, {
      userQuery: "看看页面",
      conversationId: "conv-shot",
      runId: "run-shot",
      contextRefs: refs,
      imageRouteSettings: {
        ...baseSettings,
        multimodal: true,
        explicitTransport: "openai",
      },
    });

    expect(output).toContain("[网页截图直发主模型；800×600；https://example.test/page；tabId=tab-1]");
    expect(output).toMatch(/\[图片直发:ctx_[^\]]+\]/);
    expect(captionImageMock).not.toHaveBeenCalled();
  });

  it("缺 contextRefs 时回退 caption：优先独立视觉模型转述", async () => {
    const tool = setupTool();
    captionImageMock.mockResolvedValue("页面显示登录表单。");
    const output = await tool.execute({ question: "重点看什么？" }, {
      userQuery: "看看页面",
      conversationId: "conv-shot",
      imageRouteSettings: {
        ...baseSettings,
        multimodal: true,
        explicitTransport: "openai",
        vision: { baseUrl: "https://v.test/v1", apiKey: "vk", model: "vlm" },
      },
    });

    expect(output).toContain("[网页截图视觉模型转述");
    expect(output).toContain("页面显示登录表单。");
    expect(captionImageMock).toHaveBeenCalledTimes(1);
  });

  it("纯文本主模型且未配置独立视觉模型时返回可操作拒绝", async () => {
    const tool = setupTool();
    const output = await tool.execute({}, {
      userQuery: "看看页面",
      conversationId: "conv-shot",
      imageRouteSettings: {
        ...baseSettings,
        multimodal: false,
        explicitTransport: "openai",
      },
    });

    expect(output).toContain("当前无法查看图片");
    expect(output).toContain("未配置独立视觉模型");
    expect(captionImageMock).not.toHaveBeenCalled();
  });
});

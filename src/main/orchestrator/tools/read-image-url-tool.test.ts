// read_image_url 测试：URL 校验 + 视觉路由门控 + URL 直传协议（不下载、不 base64）。
// captionImage 与 image-router 全部 mock，不发真实请求。

import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../settings/model-settings", () => ({
  loadModelSettings: vi.fn(),
  resolveModelSettingsProfile: vi.fn(),
}));

vi.mock("../image-router", () => ({
  resolveToolImageDelivery: vi.fn(),
  resolveIndependentVisionConfig: vi.fn(() => null),
  resolveCaptionVisionConfig: vi.fn(() => ({
    ok: true,
    config: { baseUrl: "https://api.example.com/v1", apiKey: "k", model: "gpt-4o" },
  })),
}));

vi.mock("../vision-captioner", () => ({
  captionImage: vi.fn(),
}));

import { readImageUrlTool } from "./builtin-tools/read-image-url-tool";
import { captionImage } from "../vision-captioner";
import { resolveIndependentVisionConfig, resolveToolImageDelivery } from "../image-router";
import { ContextRefRegistry } from "../context-ref-registry";
import type { ToolContext } from "./registry/tool-context";

const mockedCaption = vi.mocked(captionImage);
const mockedResolveDelivery = vi.mocked(resolveToolImageDelivery);
const mockedResolveIndependent = vi.mocked(resolveIndependentVisionConfig);

const FAKE_CONFIG = { baseUrl: "https://api.example.com/v1", apiKey: "k", model: "gpt-4o" };
const CTX: ToolContext = { userQuery: "这图里是什么" };

beforeEach(() => {
  vi.clearAllMocks();
  mockedResolveIndependent.mockReturnValue(null);
});

describe("read_image_url 拒绝路径", () => {
  it("非 http(s) 协议拒绝", async () => {
    await expect(readImageUrlTool.execute({ url: "ftp://example.com/a.png" }, CTX))
      .resolves.toBe("[错误] url 必须以 http:// 或 https:// 开头");
    expect(mockedCaption).not.toHaveBeenCalled();
  });

  it("路由拒绝时返回配置错误（纯文本主模型 + 未配视觉模型）", async () => {
    mockedResolveDelivery.mockReturnValue({
      mode: "reject",
      reason: "当前主模型不是多模态，且未配置独立视觉模型。请在「设置 → API 设置 → 视觉模型」中配置，或切换到多模态主模型。",
    });
    const result = await readImageUrlTool.execute({ url: "https://example.com/a.png" }, CTX);
    expect(result).toContain("[错误·配置]");
    expect(result).toContain("视觉模型");
    expect(mockedCaption).not.toHaveBeenCalled();
  });

  it("路由 reject 原样带人话原因返回", async () => {
    mockedResolveDelivery.mockReturnValue({
      mode: "reject",
      reason: "当前 transport（responses）的工具结果不支持携带图片，且未配置独立视觉模型。",
    });
    const result = await readImageUrlTool.execute({ url: "https://example.com/a.png" }, CTX);
    expect(result).toContain("responses");
    expect(mockedCaption).not.toHaveBeenCalled();
  });

  it("多模态直发：经 contextRef 侧信道投图并携带 runId", async () => {
    mockedResolveDelivery.mockReturnValue({ mode: "direct" });
    const refs = new ContextRefRegistry({ createId: () => "ctx_fixed" });
    const ctx: ToolContext = {
      userQuery: "这图里是什么",
      conversationId: "c1",
      runId: "run-1",
      contextRefs: refs,
    };
    const result = await readImageUrlTool.execute({ url: "https://example.com/cat.png" }, ctx);
    expect(result).toContain("[图片直发:ctx_fixed]");
    expect(refs.resolve("ctx_fixed", "c1", "image")).toEqual({ url: "https://example.com/cat.png" });
    expect(mockedCaption).not.toHaveBeenCalled();
  });

  it("direct 但缺 contextRefs 时若配置独立 VLM 则回退 caption", async () => {
    mockedResolveDelivery.mockReturnValue({ mode: "direct" });
    mockedResolveIndependent.mockReturnValue(FAKE_CONFIG);
    mockedCaption.mockResolvedValue("回退转述");
    const result = await readImageUrlTool.execute({ url: "https://example.com/a.png" }, CTX);
    expect(result).toBe("回退转述");
    expect(mockedCaption).toHaveBeenCalledWith({ url: "https://example.com/a.png" }, "这图里是什么", FAKE_CONFIG, undefined);
  });
});

describe("read_image_url URL 直传", () => {
  it("以 { url } 形式调 captionImage，不走 base64", async () => {
    mockedResolveDelivery.mockReturnValue({ mode: "caption", config: FAKE_CONFIG });
    mockedCaption.mockResolvedValue("一只橘猫趴在键盘上");

    const result = await readImageUrlTool.execute(
      { url: "https://example.com/cat.png" },
      CTX,
    );

    expect(result).toBe("一只橘猫趴在键盘上");
    expect(mockedCaption).toHaveBeenCalledTimes(1);
    const [image, query, config] = mockedCaption.mock.calls[0];
    expect(image).toEqual({ url: "https://example.com/cat.png" });
    expect(image).not.toHaveProperty("base64");
    expect(query).toBe("这图里是什么");
    expect(config).toEqual(FAKE_CONFIG);
  });

  it("无 ToolContext 时 userQuery 回退空串", async () => {
    mockedResolveDelivery.mockReturnValue({ mode: "caption", config: FAKE_CONFIG });
    mockedCaption.mockResolvedValue("描述");

    await readImageUrlTool.execute({ url: "https://example.com/a.jpg" });

    expect(mockedCaption.mock.calls[0][1]).toBe("");
  });
});

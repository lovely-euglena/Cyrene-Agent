// read_image_url 工具缓存行为测试：同一 URL+同一问题 30 分钟内复用视觉描述，
// 错误描述不缓存。视觉链路全部 vi.mock 打桩，不发真实请求。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../registry/tool-context";
import { clearImageCaptionCache, inferImageMimeFromUrl, readImageUrlTool } from "./read-image-url-tool";
import { captionImage } from "../../vision-captioner";
import { resolveToolImageDelivery } from "../../image-router";
import { ContextRefRegistry } from "../../context-ref-registry";
import { toolResultMessage } from "../../harness/tool-round";
import { sanitizeMessageForPersistence } from "../../harness/tool-image-content";

// 视觉配置链路打桩：设置读取 → 路由判定 → 视觉调用
vi.mock("../../../settings/model-settings", () => ({
  loadModelSettings: () => ({}),
  resolveModelSettingsProfile: () => ({}),
}));
vi.mock("../../image-router", () => ({
  // IKLRQH 后 read_image_url 默认路径（测试 settings 无 multimodal=false）走 caption，
  // 与旧 resolveCaptionVisionConfig 行为一致
  resolveToolImageDelivery: vi.fn((..._args: unknown[]) => ({ mode: "caption", config: { model: "vision-test" } })),
  resolveIndependentVisionConfig: () => null,
  resolveCaptionVisionConfig: () => ({ ok: true, config: { model: "vision-test" } }),
}));
vi.mock("../../vision-captioner", () => ({
  captionImage: vi.fn(),
}));

const captionImageMock = vi.mocked(captionImage);

function ctxWith(query: string): ToolContext {
  return { userQuery: query } as ToolContext;
}

beforeEach(() => {
  clearImageCaptionCache();
  captionImageMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("read_image_url 结果缓存", () => {
  it("同 URL 同问题两次只调一次视觉模型，第二次带 [缓存] 标注", async () => {
    captionImageMock.mockResolvedValue("图里是一只趴着的橘猫。");

    const first = await readImageUrlTool.execute(
      { url: "https://cache-test.example.com/cat.jpg" },
      ctxWith("图里有什么"),
    );
    expect(first).toContain("橘猫");
    expect(first.startsWith("[缓存]")).toBe(false);

    const second = await readImageUrlTool.execute(
      { url: "https://cache-test.example.com/cat.jpg" },
      ctxWith("图里有什么"),
    );
    expect(captionImageMock).toHaveBeenCalledTimes(1);
    expect(second.startsWith("[缓存]")).toBe(true);
    expect(second).toContain("橘猫");
  });

  it("同 URL 不同问题分开调用（key 含 userQuery）", async () => {
    captionImageMock.mockResolvedValue("描述");

    await readImageUrlTool.execute({ url: "https://cache-test.example.com/pic.png" }, ctxWith("图里有什么"));
    await readImageUrlTool.execute({ url: "https://cache-test.example.com/pic.png" }, ctxWith("图里有几个人"));
    expect(captionImageMock).toHaveBeenCalledTimes(2);
  });

  it("按 URL 扩展名推断 MIME 并传给路由（远程 SVG/BMP 触发格式门控，审查 !149 P2-3）", async () => {
    expect(inferImageMimeFromUrl("https://example.com/a.PNG?x=1")).toBe("image/png");
    expect(inferImageMimeFromUrl("https://example.com/a.svg")).toBe("image/svg+xml");
    expect(inferImageMimeFromUrl("https://example.com/a.bmp#frag")).toBe("image/bmp");
    expect(inferImageMimeFromUrl("https://example.com/image?id=1")).toBeUndefined();
    captionImageMock.mockResolvedValue("描述");
    const deliveryMock = vi.mocked(resolveToolImageDelivery);
    await readImageUrlTool.execute({ url: "https://cache-test.example.com/icon.svg" }, ctxWith("这是什么"));
    expect(deliveryMock).toHaveBeenLastCalledWith(expect.anything(), { mime: "image/svg+xml" });
    await readImageUrlTool.execute({ url: "https://cache-test.example.com/photo" }, ctxWith("这是什么"));
    expect(deliveryMock).toHaveBeenLastCalledWith(expect.anything(), {});
  });

  it("错误描述不进缓存：第一次失败，第二次成功则正常返回", async () => {
    captionImageMock
      .mockResolvedValueOnce("[错误] 厂商拉不到这张图")
      .mockResolvedValueOnce("图是一片星空。");

    const first = await readImageUrlTool.execute(
      { url: "https://cache-test.example.com/sky.jpg" },
      ctxWith("图里是什么"),
    );
    expect(first.startsWith("[错误")).toBe(true);

    const second = await readImageUrlTool.execute(
      { url: "https://cache-test.example.com/sky.jpg" },
      ctxWith("图里是什么"),
    );
    expect(second).toContain("星空");
    expect(second.startsWith("[缓存]")).toBe(false);
  });

  it("先解析路由再查缓存：direct 路径不被旧的 caption 缓存拦截（审查 !149 P2-1）", async () => {
    captionImageMock.mockResolvedValue("旧的转述文本");
    const url = "https://cache-test.example.com/route.jpg";
    const first = await readImageUrlTool.execute({ url }, ctxWith("图里是什么"));
    expect(first).toContain("旧的转述文本");

    const deliveryMock = vi.mocked(resolveToolImageDelivery);
    deliveryMock.mockReturnValueOnce({ mode: "direct" });
    const refs = new ContextRefRegistry();
    const direct = await readImageUrlTool.execute({ url }, {
      userQuery: "图里是什么",
      conversationId: "conv-route",
      runId: "run-route",
      contextRefs: refs,
    });
    expect(direct).not.toContain("[缓存]");
    expect(direct).toContain("[图片直发:");
    expect(captionImageMock).toHaveBeenCalledTimes(1);
  });

  it("read_image_url 远程 URL 图片直发后，持久化脱敏折叠为字符串且恢复不再重放图片块（审查 !149 P1-1）", async () => {
    const deliveryMock = vi.mocked(resolveToolImageDelivery);
    deliveryMock.mockReturnValueOnce({ mode: "direct" });
    const refs = new ContextRefRegistry();
    const url = "https://cache-test.example.com/direct.png";
    const output = await readImageUrlTool.execute({ url }, {
      userQuery: "看看",
      conversationId: "conv-persist",
      runId: "run-persist",
      contextRefs: refs,
    });
    expect(output).toContain("[图片直发:");

    const message = toolResultMessage(
      { id: "tc-url", name: "read_image_url", arguments: "{}" },
      { outcome: "success", output },
      "conv-persist",
      refs,
    );
    expect(Array.isArray(message.content)).toBe(true);
    expect(JSON.stringify(message.content)).toContain(url);

    const persisted = sanitizeMessageForPersistence(message);
    expect(typeof persisted.content).toBe("string");
    expect(JSON.stringify(persisted)).not.toContain('"type":"image_url"');
    expect(JSON.stringify(persisted)).not.toContain('"image_url":{');
    expect(JSON.stringify(persisted)).toContain("持久化记录不保存图片链接");
  });
});

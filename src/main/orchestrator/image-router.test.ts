// image-router 路由判定表回归测试：
// 全部 6 种组合（multimodal × 协议 × 视觉配置）都必须有确定结果，
// 任何"返回注定失败配置"的状态都是回归。

import { describe, it, expect } from "vitest";
import {
  isDirectImageMimeSupported,
  resolveCaptionVisionConfig,
  resolveImageRoute,
  resolveIndependentVisionConfig,
  resolveToolImageDelivery,
} from "./image-router";
import type { ModelSettings } from "../settings/model-settings";
import { normalizeModelSettings } from "../settings/model-settings";

/** 构造一份最小可用的模型设置。explicitTransport 同步写入顶层和 perProvider（顶层只是镜像，真值在 perProvider）。 */
function makeSettings(overrides: Partial<ModelSettings>): ModelSettings {
  const transport = overrides.explicitTransport ?? "openai";
  return normalizeModelSettings({
    provider: "测试厂商",
    baseUrl: "https://api.example.com/v1",
    model: "test-model",
    apiKey: "sk-test",
    explicitTransport: transport,
    perProvider: {
      "测试厂商": {
        baseUrl: "https://api.example.com/v1",
        model: "test-model",
        apiKey: "sk-test",
        explicitTransport: transport,
      },
    },
    runtimeSync: "off",
    stickerEnabled: true,
    stickerSize: "standard",
    stickerSimilarityThreshold: 0.55,
    chatRequestTimeoutSec: 300,
    citaRepairBudgetSec: 8,
    rerankerMode: "standard",
    embeddingModel: "bgem3",
    contextWindowTokens: 256000,
    ...overrides,
  } as Partial<ModelSettings>);
}

const VISION = {
  baseUrl: "https://api.vlm.example.com/v1",
  apiKey: "sk-vlm",
  model: "vlm-model",
};

describe("resolveImageRoute 统一路由", () => {
  it("多模态主模型 → 直发（不管协议、不管视觉配置）", () => {
    const route = resolveImageRoute("attachment", makeSettings({
      multimodal: true,
      explicitTransport: "anthropic",
      vision: VISION,
    }));
    expect(route).toEqual({ mode: "direct" });
  });

  it("纯文本主模型 + 已配视觉模型 → caption，且返回视觉配置", () => {
    const route = resolveImageRoute("tool", makeSettings({
      multimodal: false,
      vision: VISION,
    }));
    expect(route).toEqual({ mode: "caption", config: VISION });
  });

  it("纯文本主模型 + 视觉模型三字段不全 → reject", () => {
    const route = resolveImageRoute("channel", makeSettings({
      multimodal: false,
      vision: { baseUrl: "https://api.vlm.example.com/v1", apiKey: "", model: "vlm-model" },
    }));
    expect(route.mode).toBe("reject");
    if (route.mode === "reject") {
      expect(route.reason).toContain("视觉模型");
    }
  });

  it("纯文本主模型 + 无视觉模型 → reject，提示里带修复指引", () => {
    const route = resolveImageRoute("moments", makeSettings({ multimodal: false }));
    expect(route.mode).toBe("reject");
    if (route.mode === "reject") {
      expect(route.reason).toContain("设置");
    }
  });
});

describe("resolveCaptionVisionConfig 图片转述", () => {
  it("纯文本 + 视觉模型已配 → 视觉模型", () => {
    const result = resolveCaptionVisionConfig(makeSettings({
      multimodal: false,
      vision: VISION,
    }));
    expect(result).toEqual({ ok: true, config: VISION });
  });

  it("纯文本 + 无视觉模型 → 拒绝", () => {
    const result = resolveCaptionVisionConfig(makeSettings({ multimodal: false }));
    expect(result.ok).toBe(false);
  });

  it("多模态 + OpenAI 兼容 → 主模型兼职看图（沿用现状）", () => {
    const result = resolveCaptionVisionConfig(makeSettings({ multimodal: true }));
    expect(result).toEqual({
      ok: true,
      config: { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "test-model" },
    });
  });

  it("多模态 + Anthropic + 已配视觉模型 → 视觉模型（不再 404）", () => {
    const result = resolveCaptionVisionConfig(makeSettings({
      multimodal: true,
      explicitTransport: "anthropic",
      vision: VISION,
    }));
    expect(result).toEqual({ ok: true, config: VISION });
  });

  it("多模态 + Anthropic + 无视觉模型 → 显式拒绝（原为必然 404）", () => {
    const result = resolveCaptionVisionConfig(makeSettings({
      multimodal: true,
      explicitTransport: "anthropic",
    }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Anthropic");
      expect(result.error).toContain("视觉模型");
    }
  });
});

describe("resolveToolImageDelivery 工具图片投递矩阵", () => {
  it("多模态 + OpenAI 兼容（openai）无论是否配置 VLM 都直发", () => {
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true }))).toEqual({ mode: "direct" });
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true, vision: VISION }))).toEqual({ mode: "direct" });
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true, explicitTransport: "openai" }))).toEqual({ mode: "direct" });
  });

  it("auto/缺省 transport 按 provider 能力解析，不一律当作 OpenAI 兼容（审查 !149 P2-2）", () => {
    const raw = (provider: string, explicitTransport?: "auto" | "openai" | "anthropic" | "responses") => ({
      provider,
      multimodal: true,
      explicitTransport,
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      model: "test-model",
    });
    // Claude/MiniMax 走 anthropic：有 VLM 优先 caption；无 VLM 才原生直发
    expect(resolveToolImageDelivery({ ...raw("Claude（Anthropic）", "auto"), vision: VISION })).toEqual({ mode: "caption", config: VISION });
    expect(resolveToolImageDelivery(raw("Claude（Anthropic）"))).toEqual({ mode: "direct" });
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true, explicitTransport: "auto" }))).toEqual({ mode: "direct" });
    // ChatGPT 默认 responses：有 VLM → caption，无 VLM → reject
    expect(resolveToolImageDelivery({ ...raw("ChatGPT（OpenAI）", "auto"), vision: VISION })).toEqual({ mode: "caption", config: VISION });
    expect(resolveToolImageDelivery(raw("ChatGPT（OpenAI）")).mode).toBe("reject");
    // 无 provider 的兼容调用（旧测试/Lite 型）仍按 openai 直发
    expect(resolveToolImageDelivery({ baseUrl: "x", apiKey: "k", model: "m", multimodal: true })).toEqual({ mode: "direct" });
  });

  it("纯文本主模型：有独立 VLM → caption；无 VLM → 人话 reject", () => {
    const withVision = resolveToolImageDelivery(makeSettings({ multimodal: false, vision: VISION }));
    expect(withVision).toEqual({ mode: "caption", config: VISION });
    const withoutVision = resolveToolImageDelivery(makeSettings({ multimodal: false }));
    expect(withoutVision.mode).toBe("reject");
    if (withoutVision.mode === "reject") {
      expect(withoutVision.reason).toContain("视觉模型");
      expect(withoutVision.reason).not.toBe("unknown-route");
    }
  });

  it("多模态 + responses：已配 VLM → caption；未配 → 人话 reject", () => {
    const withVision = resolveToolImageDelivery(makeSettings({
      multimodal: true,
      explicitTransport: "responses",
      vision: VISION,
    }));
    expect(withVision).toEqual({ mode: "caption", config: VISION });
    const withoutVision = resolveToolImageDelivery(makeSettings({
      multimodal: true,
      explicitTransport: "responses",
      vision: { baseUrl: "", apiKey: "", model: "" },
    }));
    expect(withoutVision.mode).toBe("reject");
    if (withoutVision.mode === "reject") {
      expect(withoutVision.reason).toContain("视觉模型");
      expect(withoutVision.reason).not.toBe("unknown-route");
    }
  });

  it("多模态 + Anthropic：已配独立 VLM 优先 caption，未配时原生直发", () => {
    expect(resolveToolImageDelivery(makeSettings({
      multimodal: true,
      explicitTransport: "anthropic",
      vision: VISION,
    }))).toEqual({ mode: "caption", config: VISION });
    expect(resolveToolImageDelivery(makeSettings({
      multimodal: true,
      explicitTransport: "anthropic",
    }))).toEqual({ mode: "direct" });
  });

  it("bmp/svg 直发格式门控：无 VLM → reject，有 VLM → caption，png 仍 direct", () => {
    expect(isDirectImageMimeSupported("image/png")).toBe(true);
    expect(isDirectImageMimeSupported("IMAGE/JPEG")).toBe(true);
    expect(isDirectImageMimeSupported("image/svg+xml")).toBe(false);
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true }), { mime: "image/bmp" }).mode).toBe("reject");
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true, vision: VISION }), { mime: "image/svg+xml" }))
      .toEqual({ mode: "caption", config: VISION });
    expect(resolveToolImageDelivery(makeSettings({ multimodal: true }), { mime: "image/png" }))
      .toEqual({ mode: "direct" });
  });

  it("resolveIndependentVisionConfig 只接受完整配置", () => {
    expect(resolveIndependentVisionConfig({ baseUrl: "x", apiKey: "k", model: "m", vision: VISION })).toEqual(VISION);
    expect(resolveIndependentVisionConfig({
      baseUrl: "x", apiKey: "k", model: "m",
      vision: { baseUrl: "https://v", apiKey: "", model: "m" },
    })).toBeNull();
  });
});

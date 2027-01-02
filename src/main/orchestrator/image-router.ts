// image-router —— 全项目唯一的图片路由。
// 回到最初设计：纯文本主模型配 VLM 转文字进上下文；多模态主模型直接进图。
// 所有图片入口（附件 / 工具 / 频道 / 动态）先问这里，不允许各自判断。
//
// 三种结果，不允许模糊状态：
// - direct：直发主模型（协议差异交给 transport 适配层，路由层不关心协议）
// - caption：交给独立视觉模型转述成文字
// - reject：当前配置看不了图，reason 是面向用户的人话提示

import type { VisionConfig } from "./vision-captioner";
import { resolveTransport } from "./vendors/transport-detector";

/** 图片入口来源，用于日志和针对性提示。 */
export type ImageSource = "attachment" | "tool" | "channel" | "moments";

/** 路由所需的最小设置视图（完整 ModelSettings 与各处 Lite 型都结构兼容）。 */
export interface ImageRouteSettings {
  /** 主模型是否多模态。undefined 按 true 处理（与旧逻辑一致）。 */
  multimodal?: boolean;
  /** 厂商名（用于 auto/缺省时按 provider 能力解析真实 transport）。 */
  provider?: string;
  explicitTransport?: "openai" | "anthropic" | "responses" | "auto";
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 独立视觉模型配置（可选）。 */
  vision?: { baseUrl: string; apiKey: string; model: string };
}

/** 解析实际生效的 transport：显式值优先；auto/缺省按 provider 能力解析。 */
function resolveImageTransport(settings: ImageRouteSettings): "openai" | "anthropic" | "responses" {
  return resolveTransport({
    baseUrl: settings.baseUrl,
    explicitTransport: settings.explicitTransport,
    provider: settings.provider ?? "",
  });
}

/** 路由结果：三选一。 */
export type ImageRoute =
  | { mode: "direct" }
  | { mode: "caption"; config: VisionConfig }
  | { mode: "reject"; reason: string };

/**
 * 工具图片（browser_screenshot / read_image / read_image_url）的投递路由。
 *
 * 与 resolveCaptionVisionConfig 的差异：
 * - 旧接口在 direct（多模态主模型）时仍返回"主模型兼职看图"的调用配置——
 *   工具链用它对同一张图**再调一次模型 API** 做文字转述（成本/延迟双损，
 *   且转述本身有损），issue IKLRQH。
 * - 本接口 direct 时直接告知调用方"图片随 tool 结果直发主模型"，
 *   不产生第二次模型调用；caption/reject 语义不变。
 */
export type ToolImageDelivery =
  | { mode: "direct" }
  | { mode: "caption"; config: VisionConfig }
  | { mode: "reject"; reason: string };

/** 独立视觉模型配置（仅完整三段配置时可用）。 */
export function resolveIndependentVisionConfig(settings: ImageRouteSettings): VisionConfig | null {
  const v = settings.vision;
  if (!v?.baseUrl || !v.apiKey || !v.model) return null;
  return { baseUrl: v.baseUrl, apiKey: v.apiKey, model: v.model };
}

/** 能随 tool 结果直发的图片 MIME（Anthropic 官方白名单；OpenAI 兼容端点也普遍只接受这四类）。 */
const DIRECT_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function isDirectImageMimeSupported(mime: string): boolean {
  return DIRECT_IMAGE_MIME_TYPES.has(mime.trim().toLowerCase());
}

/**
 * 工具图片投递路由（含 transport / 格式能力门控）：
 * - 纯文本主模型：有独立 VLM → caption，否则人话 reject
 * - 多模态 + responses：tool output 只能是纯文本，有独立 VLM → caption，否则人话 reject
 * - 多模态 + anthropic：优先独立 VLM（兼容端点不一定支持 tool_result 图片块），未配置时直发原生 Claude
 * - 多模态 + openai：直发（服务端 400 时由 harness 剥图转独立 VLM 重试）
 * - 多模态 + bmp/svg：直发协议不保证支持，有独立 VLM → caption，否则人话 reject
 * transport 先按显式值解析；auto/缺省时按 provider 能力解析（与真实请求 transport 同源）。
 */
export function resolveToolImageDelivery(
  settings: ImageRouteSettings,
  options: { mime?: string } = {},
): ToolImageDelivery {
  const independent = resolveIndependentVisionConfig(settings);
  if (settings.multimodal === false) {
    if (independent) return { mode: "caption", config: independent };
    return {
      mode: "reject",
      reason:
        "当前主模型不是多模态，且未配置独立视觉模型。" +
        "请在「设置 → API 设置 → 视觉模型」中配置，或切换到多模态主模型。",
    };
  }

  const transport = resolveImageTransport(settings);
  if (transport === "responses") {
    if (independent) return { mode: "caption", config: independent };
    return {
      mode: "reject",
      reason:
        "当前 transport（responses）的工具结果不支持携带图片，且未配置独立视觉模型。" +
        "请在「设置 → API 设置 → 视觉模型」中配置，或改用支持多模态工具结果的 transport。",
    };
  }

  if (transport === "anthropic" && independent) {
    return { mode: "caption", config: independent };
  }

  if (options.mime && !isDirectImageMimeSupported(options.mime)) {
    if (independent) return { mode: "caption", config: independent };
    return {
      mode: "reject",
      reason:
        `图片格式 ${options.mime} 不支持直接随工具结果发送，且未配置独立视觉模型。` +
        "请转换为 png/jpeg/webp/gif，或在「设置 → API 设置 → 视觉模型」中配置独立视觉模型。",
    };
  }

  return { mode: "direct" };
}

/**
 * 统一路由判定。
 * @param source 图片来源
 * @param settings 已展开档案的模型设置（调用方负责 resolveModelSettingsProfile）
 */
export function resolveImageRoute(
  source: ImageSource,
  settings: ImageRouteSettings,
): ImageRoute {
  // ── 分支一：主模型多模态 → 直发 ──
  if (settings.multimodal !== false) {
    return { mode: "direct" };
  }

  // ── 分支二：纯文本主模型 + 已配独立视觉模型 → 转述 ──
  const independent = resolveIndependentVisionConfig(settings);
  if (independent) {
    return { mode: "caption", config: independent };
  }

  // ── 分支三：拒绝，说人话 ──
  return {
    mode: "reject",
    reason:
      "当前主模型不是多模态，且未配置独立视觉模型。" +
      "请在「设置 → API 设置 → 视觉模型」中配置，或切换到多模态主模型。",
  };
}

/** 图片转述的视觉端点：成功给出可调配置，失败给出人话错误。 */
export type CaptionVisionConfig =
  | { ok: true; config: VisionConfig }
  | { ok: false; error: string };

/**
 * 解析"谁来转述这张图"（read_image / read_image_url 工具、直发失败的 caption 兜底、频道收图共用）：
 * 转述产物是纯文本，主模型无法直发看图，必须解析出一个可调的 VLM 端点。
 *
 * - 纯文本主模型 → 跟随统一路由（已配 VLM 则转述，否则拒绝）
 * - 多模态 + OpenAI 兼容 → 主模型自己兼职看图（沿用现状）
 * - 多模态 + Anthropic → 视觉链路只拼 /chat/completions，复用主模型地址必然 404，
 *   已配 VLM 则用 VLM；没配则显式拒绝，不返回注定失败的配置
 */
export function resolveCaptionVisionConfig(settings: ImageRouteSettings): CaptionVisionConfig {
  const route = resolveImageRoute("tool", settings);

  if (route.mode === "caption") {
    return { ok: true, config: route.config };
  }
  if (route.mode === "reject") {
    return { ok: false, error: route.reason };
  }

  // direct：多模态主模型。OpenAI 兼容时主模型兼职看图（现状保留）
  if (resolveImageTransport(settings) !== "anthropic") {
    return { ok: true, config: { baseUrl: settings.baseUrl, apiKey: settings.apiKey, model: settings.model } };
  }

  // 多模态 + Anthropic：视觉链路只拼 OpenAI 兼容格式，优先独立 VLM，没配则显式拒绝
  const independent = resolveIndependentVisionConfig(settings);
  if (independent) {
    return { ok: true, config: independent };
  }
  return {
    ok: false,
    error:
      "主模型走 Anthropic 协议，图片转述需要 OpenAI 兼容的独立视觉模型。" +
      "请在「设置 → API 设置 → 视觉模型」中配置。",
  };
}

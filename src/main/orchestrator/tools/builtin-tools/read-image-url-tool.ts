// ── 工具：read_image_url ─────────────────────────────────────
// 公网图片 URL 按 image-router 统一投递：多模态主模型经 contextRef 侧信道
// 随 tool 结果直发图片块（IKLRQH）；纯文本主模型/不支持直发的协议与格式
// 回退视觉模型转述成文字。
//
// 与 read_image / download_file 的分工：
// - read_image：本地图片文件 → base64 → 直发或视觉模型（fs-tools.ts，落盘链路）
// - read_image_url：公网 URL 原样作为 image_url 块或直传视觉模型，厂商服务器自行拉图
//   （本机不下载、不转 base64，省流量省内存）
// - download_file：要把图片存到本地时用（要副本，不是要"看"）
//
// 协议构造全部委托 vision-captioner（唯一多模态协议层），本文件只做
// 参数校验 + 路由/配置检查 + 调用，不碰 image_url 格式细节。

import type { ToolDefinition } from "../registry/tool-registry";
import type { ToolContext } from "../registry/tool-context";
import { TtlResultCache } from "./ttl-result-cache";

const LOG_PREFIX = "[BuiltinTools]";

// ── 视觉描述缓存 ─────────────────────────────────────────
// 每次调用都是真金白银的视觉模型请求。模型对同一张图反复看（"再看下那个图…"）
// 时直接复用 30 分钟内的描述。key 必须带 userQuery：同一个图不同问题的描述不同。
const CAPTION_CACHE_TTL_MS = 30 * 60_000;
const captionCache = new TtlResultCache<string>(CAPTION_CACHE_TTL_MS);

/** 清空视觉描述缓存（测试隔离用） */
export function clearImageCaptionCache(): void {
  captionCache.clear();
}

const URL_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

/** 按 URL 路径扩展名推断图片 MIME；无法判断时返回 undefined（由 400 降级兜底）。 */
export function inferImageMimeFromUrl(url: string): string | undefined {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const dot = pathname.lastIndexOf(".");
    if (dot < 0) return undefined;
    return URL_EXT_MIME[pathname.slice(dot)];
  } catch {
    return undefined;
  }
}

async function executeReadImageUrl(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const url = String(args.url || "").trim();
  if (!/^https?:\/\//i.test(url)) {
    return "[错误] url 必须以 http:// 或 https:// 开头";
  }

  // 多模态直发（IKLRQH）：URL 直接作为 image_url 块挂 tool 结果，厂商拉图一次完成；
  // 纯文本主模型：URL 直传独立视觉模型转述（本机不下载）
  const userQuery = ctx?.userQuery ?? "";
  const router = await import("../../image-router");
  let settings: import("../../image-router").ImageRouteSettings;
  if (ctx?.imageRouteSettings) {
    settings = ctx.imageRouteSettings;
  } else {
    const settingsMod = await import("../../../settings/model-settings");
    settings = settingsMod.resolveModelSettingsProfile(settingsMod.loadModelSettings());
  }
  const mime = inferImageMimeFromUrl(url);
  const delivery = router.resolveToolImageDelivery(settings, mime ? { mime } : {});
  const independent = router.resolveIndependentVisionConfig(settings);

  if (delivery.mode === "direct" && ctx?.contextRefs) {
    const ref = ctx.contextRefs.issue({
      conversationId: ctx.conversationId ?? "unknown",
      ...(ctx.runId ? { runId: ctx.runId } : {}),
      domain: "tool-image",
      kind: "image",
      expiresAt: Date.now() + 15 * 60_000,
      value: { url },
    });
    console.log(LOG_PREFIX, "read_image_url: direct ->", ref);
    return `[网络图片已读取直发主模型；${url}]\n` +
      `[图片直发:${ref}]\n图片已随本条工具结果附带，请直接结合图片回答，不要为此再调用看图工具。` +
      (userQuery ? `\n用户问题：${userQuery}` : "");
  }
  if (delivery.mode === "reject") {
    return "[错误·配置] " + delivery.reason;
  }

  // caption 路径先解析路由再查缓存：direct 已在上面返回，不会命中旧的转述缓存。
  const cacheKey = url + "||" + userQuery;
  const hit = captionCache.get(cacheKey);
  if (hit) {
    const generatedAt = new Date(hit.at).toLocaleString("zh-CN", { hour12: false });
    return "[缓存] 此描述生成于 " + generatedAt + "，30 分钟内复用\n\n" + hit.value;
  }

  console.log(LOG_PREFIX, "read_image_url:", url);

  // URL 直传：厂商服务器自行拉图，本机不下载
  const { captionImage } = await import("../../vision-captioner");
  let captionConfig: import("../../vision-captioner").VisionConfig | null = null;
  if (delivery.mode === "caption") {
    captionConfig = delivery.config;
  } else if (independent) {
    captionConfig = independent;
  } else {
    const fallback = router.resolveCaptionVisionConfig(settings);
    if (!fallback.ok) return "[错误·配置] " + fallback.error;
    captionConfig = fallback.config;
  }
  if (!captionConfig) return "[错误·配置] 当前没有可用的视觉模型。";
  const result = await captionImage({ url }, userQuery, captionConfig, ctx?.signal);
  // 只有成功描述才写缓存；错误描述（[错误 开头）不缓存，下次重试
  if (!result.startsWith("[错误")) {
    captionCache.set(cacheKey, result);
  }
  return result;
}

export const readImageUrlTool: ToolDefinition = {
  id: "read_image_url",
  name: "读取网络图片",
  description:
    "把公网图片 URL 交给主模型或视觉模型查看：按当前模型与协议路由——多模态主模型在 OpenAI 兼容 / Anthropic 原生协议下默认随工具结果直发图片（Anthropic 已配置独立视觉模型时优先转述）；纯文本主模型、responses 协议、bmp/svg 等非直发格式在配置独立视觉模型时转述成文字，未配置则返回可操作拒绝；OpenAI 兼容端点拒绝直发（HTTP 400）时会自动剥图转述重试一次。图片由模型厂商服务器直接拉取，" +
    "本机不下载，适合快速看一眼网上的图。\n\n" +
    "何时用：\n" +
    "- 对话/网页里出现图片 URL，用户问'这图里是什么'\n" +
    "- web_search 或 fetch_url 拿到图片链接，想看内容\n\n" +
    "不要用于：\n" +
    "- 本地图片文件 → read_image\n" +
    "- 用户想把图片保存到本地 → download_file\n" +
    "- 厂商拉不到的 URL（内网/失效/防盗链会报错，此时可用 download_file 下载后再 read_image）\n\n" +
    "若当前配置无法看图会返回可操作错误，届时如实告诉用户。" +
    "参数：url (必填，完整 http(s) 图片地址)。",
  enabled: true,
  risk: "network",
  modes: ["learn", "code", "work"],
  effectKind: "read" as const,
  verificationPolicy: "none" as const,
  needsContext: true,
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "要分析的图片完整 URL（必须包含 https:// 或 http://）" },
    },
    required: ["url"],
  },
  execute: executeReadImageUrl,
};

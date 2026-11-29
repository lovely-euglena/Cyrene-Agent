// opencode（OpenCode Go / Zen）—— Anomaly 官方模型网关，OpenAI 兼容协议。
// 端点（实测/官方文档 #271）：
//   Go 套餐（月订阅）：https://opencode.ai/zen/go/v1
//   Zen 按量付费：    https://opencode.ai/zen/v1
// 认证：Bearer OPENCODE_API_KEY（Go/Zen 同一 Key 体系，opencode.ai/auth 签发）。
// 额度：Go 按模型月度美元额度计量（5h 20% / 周 50% / 月 100% 滚动窗口），
//       响应带 opencode.allowance 字段可回显余量；Zen 按量扣 Console 余额。
import { defineVendor } from "../types";
import { UNKNOWN_REASONING_CAPABILITY } from "../fallback";

export const OPENCODE_REGISTRY = defineVendor({
  capability: {
    id: "opencode",
    displayName: "OpenCode（Go / Zen 网关）",
    transport: "openai",
    baseUrl: "https://opencode.ai/zen/go/v1",
    authStyle: "bearer",
    defaultModel: "glm-5.3",
    supportsTools: true,
    supportsThinking: true,
    thinkingField: "reasoning_content",
    cacheStrategy: "auto",
    testStrategy: "text",
    supportedTransports: ["openai"],
  },
  presetDefaults: {
    baseUrl: "https://opencode.ai/zen/go/v1",
    transport: "openai",
  },
  models: [
    {
      model: "glm-5.3",
      recommendedFor: ["chat"],
      note: "Go 档月额度 $200（30 模型里最高档之一）；默认主力。",
      unknownCapabilities: [
        { feature: "sampling", transport: "openai", note: "网关侧采样白名单未覆盖，留提示词回退。" },
      ],
    },
    {
      model: "deepseek-v4.1-flash",
      recommendedFor: ["chat"],
      note: "Go 档月额度 $100；长上下文 agent 负载推荐（官方估算 5h 约 4.3 万次请求）。",
      unknownCapabilities: [
        { feature: "structuredOutput", transport: "openai", note: "网关无专用结构化输出规则，保留提示词 JSON 回退。" },
      ],
    },
    {
      model: "kimi-k3.1-pro",
      recommendedFor: ["chat"],
      note: "Go 档月额度 $15（K3.1 Pro 系最低档）。",
      unknownCapabilities: [
        { feature: "structuredOutput", transport: "openai", note: "保留提示词 JSON 回退。" },
      ],
    },
    {
      model: "claude-haiku-5-5",
      recommendedFor: ["chat"],
      note: "Go 档月额度 $15；网关里的 Claude 系唯一入口（Opus/Sonnet 不在 Go 清单）。",
      unknownCapabilities: [
        { feature: "structuredOutput", transport: "openai", note: "保留提示词 JSON 回退。" },
      ],
    },
  ],
  shortName: "OpenCode",
  reasoningRules: [
    // ── opencode（网关透传——模型 ID 与直连厂商同名，规则语义一致）──
    // 网关是 OpenAI 兼容透传：推理行为由底层模型决定，与直连厂商规则同构。
    // 这里只登记 Go 清单里有、且行为已核验的型号；未核验型号落 UNKNOWN 兜底（注册表保守原则）。
    { providerId: "opencode", modelPattern: /^glm-5\.3/i, capability: {
      control: "effort",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      requestStyle: "openai-effort",
      supportsDisable: false,
    } },
    { providerId: "opencode", modelPattern: /^deepseek-v4\.1-flash/i, capability: {
      control: "toggle",
      requestStyle: "thinking-type",
      supportsDisable: true,
    } },
    { providerId: "opencode", modelPattern: /^claude-haiku-5-5/i, capability: {
      control: "toggle-effort",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      requestStyle: "openai-effort",
      supportsDisable: true,
    } },
  ],
});

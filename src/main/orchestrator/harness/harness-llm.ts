/**
 * Harness LLM 调用层
 *
 * 职责：怎么跟模型供应商对话——流式优先、非流式兜底、用量记账、压缩摘要请求。
 * 全部为显式参数的纯函数，不依赖 HarnessRun 运行上下文。
 *
 * 调用方：
 * - cyrene-harness.ts 的 callRoundLLM（主循环每轮请求）
 * - cyrene-harness.ts 的 runCompaction（mid-loop 压缩摘要）
 */

import { getAdapterForConfig, streamChatWithSdk, resolveTransport } from "../vendors";
import { recordUsage, recordRequest } from "../../token-usage-store";
import { computeUsageCost } from "../../pricing/cost-engine";
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ToolSpec,
  VendorConfig,
} from "../vendors/types";
import type { HarnessConfig } from "./types";
import { AGENT_COMPACTION_PROMPT } from "./compaction";
import { isExplicitStreamUnsupported } from "../vendors/stream-support";
import { AgentRuntimeError } from "../agent-runtime-error";
import { classifyModelFailure } from "../vendors/model-error-classifier";
import { runModelRequestWithRetry } from "../vendors/model-retry-runner";
import { readRetryAfterMs } from "../vendors/model-retry-policy";
import { callLLMViaLlmHost, shouldRouteViaLlmHost } from "../vendors/llm-host-facade";

/** llm-host 回退告警只发一次（进程级；host 恢复后由重启自然复位）。 */
let warnedLlmHostFallback = false;
import type { ModelRetryStatus } from "../../../shared/model-retry";
import {
  composePromptLayers,
  normalizeToolSpecsForCache,
  type PromptLayers,
} from "../prompt-layers";

/**
 * 输出上限策略（docs/design/2026-08-26-maxtoken-model-switch-glm53-known-issues.md 问题 1）：
 * - OpenAI / Responses 协议：max_tokens 可选，缺省即模型自身输出上限。
 *   不传，避免固定预算把长思维链拦腰截断。
 * - Anthropic 协议：max_tokens 必填（缺字段直接 400），传模型级安全大值。
 *   32k 对 Claude Sonnet 4.6+（64k）/ MiniMax M3 / GLM-5.x / DeepSeek V4 均在限内。
 *
 * config.reservedOutputTokens 仅参与压缩预算计算（computeTokenBudget），不再限流。
 */
const ANTHROPIC_REQUIRED_MAX_TOKENS = 32_768;

function resolveRequestMaxTokens(vendorConfig: VendorConfig): number | undefined {
  return resolveTransport(vendorConfig) === "anthropic"
    ? ANTHROPIC_REQUIRED_MAX_TOKENS
    : undefined;
}

/**
 * 单次 LLM 调用（流式优先）。
 * 部分兼容模型明确拒绝 stream + tools；只在零增量、明确不支持时降级为非流式，绝不重放半截流。
 */
export async function callLLM(
  vendorConfig: VendorConfig,
  promptLayers: PromptLayers,
  messages: ChatMessage[],
  tools: ToolSpec[],
  config: HarnessConfig,
  signal?: AbortSignal,
  onReasoningDelta?: (delta: string) => void,
  onTextDelta?: (delta: string) => void,
  onRetryStatus?: (status: ModelRetryStatus) => void,
): Promise<ChatResponse> {
  const adapter = getAdapterForConfig(vendorConfig);
  const composed = composePromptLayers(promptLayers, messages);
  const requestMaxTokens = resolveRequestMaxTokens(vendorConfig);
  const baseRequest: ChatRequest = {
    model: vendorConfig.model,
    messages: composed.messages,
    tools: normalizeToolSpecsForCache(tools),
    stream: true,
    ...(requestMaxTokens !== undefined ? { maxTokens: requestMaxTokens } : {}),
    promptLayers: composed.metadata,
  };
  // 缓存路由 hints（Kimi prompt_cache_key 等）：此前只有 ChatLoop / 压缩摘要链路注入，
  // Harness 工具循环整条链漏发；在这里统一补上，下方流式与非流式兜底共用同一份 hints。
  const chatRequest = adapter.applyCacheHints?.(baseRequest, vendorConfig) ?? baseRequest;

  const requestStartedAt = new Date(); // 审查修复（P0-3）：请求发起时刻（峰谷计价口径）
  const recordResponseUsage = (response: ChatResponse): ChatResponse => {
    recordRequest(vendorConfig.model);
    if (!response.usage) return response;
    recordUsage(
      response.usage.input,
      response.usage.output,
      1,
      response.usage.cachedInput,
      vendorConfig.model,
      response.usage.cacheCreation,
      // issue #212 自查补齐：harness 路径（工具密集模式）此前漏计成本——
      // 只有 chat-loop 记账，统计页对 harness 会话全显"—"。
      computeUsageCost({
        model: vendorConfig.model,
        input: response.usage.input,
        output: response.usage.output,
        cachedInput: response.usage.cachedInput,
        cacheCreation: response.usage.cacheCreation,
        at: requestStartedAt,
      }),
    );
    return response;
  };
  const fallbackRequest: ChatRequest = { ...chatRequest, stream: false };
  const http = adapter.buildRequest(fallbackRequest, vendorConfig);
  const requestNonStreaming = async (attemptSignal: AbortSignal): Promise<ChatResponse> => {
    let response: Response;
    try {
      response = await fetch(http.url, {
        method: "POST",
        headers: http.headers,
        body: http.body,
        signal: attemptSignal,
      });
    } catch (error) {
      if (attemptSignal.aborted) throw error;
      const failure = classifyModelFailure({ provider: adapter.id, model: vendorConfig.model, error });
      throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "模型服务请求失败。", {
        cause: error,
        modelFailure: { ...failure, category: failure.category === "UNKNOWN" ? "NETWORK" : failure.category },
        retryAfterMs: readRetryAfterMs(error),
      });
    }
    if (!response.ok) {
      const rawBody = await response.text().catch(() => "");
      console.error(
        "[image-send] LLM 请求被拒:",
        `\n  model id: ${vendorConfig.model}`,
        `\n  baseUrl: ${http.url}`,
        `\n  error: HTTP ${response.status} ${rawBody.slice(0, 500) || "(无响应体)"}`,
      );
      let errorData: unknown;
      try { errorData = JSON.parse(rawBody || "{}"); } catch { errorData = undefined; }
      throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", `模型请求失败：HTTP ${response.status}`, {
        modelFailure: classifyModelFailure({ provider: adapter.id, model: vendorConfig.model, status: response.status, error: errorData }),
        retryAfterMs: readRetryAfterMs(response.headers),
      });
    }
    return adapter.parseResponse(await response.json());
  };

  let forceNonStreaming = false;
  // 双轨接入（Phase 2 / H3）：llm-host 双开 + openai 流式 → 作业式 .NET 通道。
  // host 丢失（E_LLM_HOST_LOST）且无可见增量 → 回退 TS 直连（告警一次）。
  if (shouldRouteViaLlmHost(vendorConfig, chatRequest)) {
    try {
      // 复审 P1-1：双轨成功路径与直连同口径落账（recordRequest/recordUsage）
      return recordResponseUsage(await callLLMViaLlmHost({
        adapter,
        request: chatRequest,
        config: vendorConfig,
        timeoutMs: config.totalTimeoutMs,
        // 复审 P1-5：maxRetries 与直连同源（config.modelRequestMaxRetries），不再写死
        maxRetries: config.modelRequestMaxRetries ?? 5,
        signal,
        onDelta: (delta) => {
          if (delta.type === "reasoning_delta") onReasoningDelta?.(delta.delta);
          if (delta.type === "text_delta") onTextDelta?.(delta.delta);
        },
        onRetryStatus,
      }));
    } catch (error) {
      const isHostLost = error instanceof AgentRuntimeError && error.code === "E_LLM_HOST_LOST";
      if (!isHostLost) throw error;
      if (!warnedLlmHostFallback) {
        warnedLlmHostFallback = true;
        console.warn("[llm-host] 宿主不可用，本会话回退 TS 直连（双轨回退）:", error.message);
      }
    }
  }
  const response = await runModelRequestWithRetry(async (attempt) => {
    if (forceNonStreaming) return requestNonStreaming(attempt.signal);
    let receivedStreamDelta = false;
    try {
      return await streamChatWithSdk({
        adapter,
        request: chatRequest,
        config: vendorConfig,
        timeoutMs: config.totalTimeoutMs,
        signal: attempt.signal,
        onDelta: (delta) => {
          receivedStreamDelta = true;
          attempt.onStreamActivity();
          if (delta.type === "reasoning_delta" && delta.delta) {
            attempt.onVisibleDelta();
            onReasoningDelta?.(delta.delta);
          }
          if (delta.type === "text_delta" && delta.delta) {
            attempt.onVisibleDelta();
            onTextDelta?.(delta.delta);
          }
        },
      });
    } catch (error) {
      if (receivedStreamDelta || !isExplicitStreamUnsupported(error)) throw error;
      forceNonStreaming = true;
      return requestNonStreaming(attempt.signal);
    }
  }, {
    provider: adapter.id,
    model: vendorConfig.model,
    maxRetries: config.modelRequestMaxRetries ?? 5,
    idleTimeoutMs: config.modelRequestIdleTimeoutMs ?? 60_000,
    signal,
    onStatus: onRetryStatus,
  });
  return recordResponseUsage(response);
}

/** 历史摘要（用于 mid-loop compaction）。 */
export async function summarizeHistory(
  vendorConfig: VendorConfig,
  systemPrompt: string,
  history: ChatMessage[],
  tools: ToolSpec[],
  signal?: AbortSignal,
  retryOptions: {
    maxRetries?: number;
    idleTimeoutMs?: number;
    onStatus?: (status: ModelRetryStatus) => void;
  } = {},
): Promise<string> {
  const adapter = getAdapterForConfig(vendorConfig);

  const chatRequest: ChatRequest = {
    model: vendorConfig.model,
    messages: [
      { role: "system", content: systemPrompt },
      ...history,
      { role: "user", content: AGENT_COMPACTION_PROMPT },
    ],
    tools: normalizeToolSpecsForCache(tools),
    stream: false,
    // 摘要输出同样不受固定预算限制（见 resolveRequestMaxTokens 注释）。
    ...(resolveRequestMaxTokens(vendorConfig) !== undefined
      ? { maxTokens: resolveRequestMaxTokens(vendorConfig) }
      : {}),
  };

  const http = adapter.buildRequest(chatRequest, vendorConfig);
  return runModelRequestWithRetry(async ({ signal: attemptSignal }) => {
    let response: Response;
    try {
      response = await fetch(http.url, {
        method: "POST",
        headers: http.headers,
        body: http.body,
        signal: attemptSignal,
      });
    } catch (error) {
      if (attemptSignal.aborted) throw error;
      const failure = classifyModelFailure({ provider: adapter.id, model: vendorConfig.model, error });
      throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "模型服务请求失败。", {
        cause: error,
        modelFailure: { ...failure, category: failure.category === "UNKNOWN" ? "NETWORK" : failure.category },
        retryAfterMs: readRetryAfterMs(error),
      });
    }

    if (!response.ok) {
      const rawBody = await response.text().catch(() => "");
      console.error(
        "[image-send] 摘要请求被拒:",
        `\n  model id: ${vendorConfig.model}`,
        `\n  baseUrl: ${http.url}`,
        `\n  error: HTTP ${response.status} ${rawBody.slice(0, 500) || "(无响应体)"}`,
      );
      let errorData: unknown;
      try { errorData = JSON.parse(rawBody || "{}"); } catch { errorData = undefined; }
      throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", `摘要请求失败：HTTP ${response.status}`, {
        modelFailure: classifyModelFailure({ provider: adapter.id, model: vendorConfig.model, status: response.status, error: errorData }),
        retryAfterMs: readRetryAfterMs(response.headers),
      });
    }

    const payload = (await response.json()) as { usage?: ChatResponse["usage"] };
    // !221 审查 P1：压缩/摘要请求同口径落账（含成本）——此前 usage 直接丢弃。
    // 统计旁路 try/catch：落账失败不打断压缩链路。
    try {
      recordRequest(vendorConfig.model);
      if (payload.usage) {
        recordUsage(
          payload.usage.input,
          payload.usage.output,
          1,
          payload.usage.cachedInput,
          vendorConfig.model,
          payload.usage.cacheCreation,
          computeUsageCost({
            model: vendorConfig.model,
            input: payload.usage.input,
            output: payload.usage.output,
            cachedInput: payload.usage.cachedInput,
            cacheCreation: payload.usage.cacheCreation,
          }),
        );
      }
    } catch (error) {
      console.warn("[harness-llm] summary usage 记账失败（不影响压缩）:", error instanceof Error ? error.message : String(error));
    }
    return adapter.parseResponse(payload).text;
  }, {
    provider: adapter.id,
    model: vendorConfig.model,
    maxRetries: retryOptions.maxRetries ?? 5,
    idleTimeoutMs: retryOptions.idleTimeoutMs ?? 60_000,
    signal,
    onStatus: retryOptions.onStatus,
  });
}

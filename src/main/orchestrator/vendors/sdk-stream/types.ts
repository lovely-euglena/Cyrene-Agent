export type UnifiedStreamDelta =
  | { type: "reasoning_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_call_start"; index: number; id?: string; nameDelta?: string }
  | { type: "tool_call_arguments_delta"; index: number; id?: string; delta: string }
  | { type: "tool_call_end"; index: number; id?: string }
  | { type: "usage"; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; cacheCreationTokens?: number }
  | { type: "finish"; reason: string }
  | { type: "refusal"; reason?: string };

/**
 * 内容类协议增量：文本 / 推理 / 工具调用片段 / 拒答。
 * usage / finish 属于收尾元数据（部分代理会在每个 SSE 块重复携带），只维持空闲计时，
 * 不能刷新纯保活上限起点，否则会绕过 idle×8 限制（审查 !136 P2-2）。
 */
export function isContentProgressDelta(delta: UnifiedStreamDelta): boolean {
  switch (delta.type) {
    case "text_delta":
    case "reasoning_delta":
    case "tool_call_start":
    case "tool_call_arguments_delta":
    case "tool_call_end":
    case "refusal":
      return true;
    case "usage":
    case "finish":
      return false;
    default: {
      // 新增 UnifiedStreamDelta 类型时在此处触发编译错误，避免静默返回 undefined。
      const _exhaustive: never = delta;
      return _exhaustive;
    }
  }
}

export interface StreamAccumulatorSnapshot {
  text: string;
  thinking?: string;
  toolCalls: ReadonlyArray<{
    index: number;
    id?: string;
    name: string;
    arguments: string;
    ended: boolean;
  }>;
  finishReason?: string;
  refusal?: string;
  usage?: { input: number; output: number; cachedInput?: number; cacheCreation?: number };
}

export interface StreamDiagnostic {
  code: "E_STREAM_TERMINAL_MISMATCH";
  transport: "anthropic";
  differences: string[];
  live: {
    text_length: number;
    reasoning_length: number;
    tool_call_ids: string[];
  };
  terminal: {
    text_length: number;
    reasoning_length: number;
    tool_call_ids: string[];
  };
}

export type ProviderProtocolErrorCode =
  | "E_TOOL_CALL_ID_CHANGED"
  | "E_TOOL_CALL_INCOMPLETE"
  | "E_STREAM_TERMINAL_MISMATCH"
  | "E_UNSUPPORTED_STREAM_EVENT";

export class ProviderProtocolError extends Error {
  constructor(
    readonly code: ProviderProtocolErrorCode,
    message: string,
    readonly providerDetails?: { vendorCode?: string; vendorType?: string; status?: number; requestId?: string },
  ) {
    super(message);
    this.name = "ProviderProtocolError";
  }
}

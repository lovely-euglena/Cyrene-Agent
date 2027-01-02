import { setTimeout as sleep } from "node:timers/promises";
import type { ModelRetryStatus } from "../../../shared/model-retry";
import { isModelFailureInfo, type ModelFailureInfo } from "../../../shared/model-error";
import { AgentRuntimeError } from "../agent-runtime-error";
import { nextModelRetryDelayMs, readRetryAfterMs } from "./model-retry-policy";

export interface ModelRetryAttemptInput {
  signal: AbortSignal;
  /** 收到任意非空响应字节（含保活注释/进度事件）时重置空闲超时。 */
  onStreamActivity: () => void;
  /** 收到内容类协议增量（文本/推理/工具调用片段等；不含 usage/finish 元数据）时刷新进度起点并重置空闲超时。 */
  onProtocolDelta: () => void;
  /** 用户可见文本或推理开始输出后禁止重发。 */
  onVisibleDelta: () => void;
  retryNumber: number;
}

export interface ModelRetryRunnerOptions {
  provider: string;
  model: string;
  maxRetries: number;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  getRemainingBudgetMs?: () => number;
  onStatus?: (status: ModelRetryStatus) => void;
}

function findModelFailure(error: unknown): ModelFailureInfo | undefined {
  let current = error;
  const visited = new Set<object>();
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    if (visited.has(current)) return undefined;
    visited.add(current);
    const record = current as Record<string, unknown>;
    if (isModelFailureInfo(record.modelFailure)) return record.modelFailure;
    current = record.cause;
  }
  return undefined;
}

function makeIdleTimeoutError(provider: string, model: string, cause: unknown): AgentRuntimeError {
  return new AgentRuntimeError("E_MODEL_REQUEST_TIMEOUT", "模型响应超时，请稍后重试。", {
    cause,
    modelFailure: { provider, model, category: "TIMEOUT", retryable: true },
  });
}

function makeBudgetTimeoutError(provider: string, model: string, cause: unknown): AgentRuntimeError {
  return new AgentRuntimeError("E_MODEL_REQUEST_TIMEOUT", "模型请求超过本轮剩余时间。", {
    cause,
    modelFailure: { provider, model, category: "TIMEOUT", retryable: true },
  });
}

export async function runModelRequestWithRetry<T>(
  attempt: (input: ModelRetryAttemptInput) => Promise<T>,
  options: ModelRetryRunnerOptions,
): Promise<T> {
  const maxRetries = Number.isFinite(options.maxRetries)
    ? Math.max(0, Math.min(10, Math.trunc(options.maxRetries)))
    : 5;
  let activeRetryNumber = 0;
  let statusActive = false;
  let visibleOutput = false;

  const emitStatus = (status: ModelRetryStatus): void => {
    statusActive = status.phase !== "cleared";
    options.onStatus?.(status);
  };
  const clearStatus = (): void => {
    if (!statusActive) return;
    emitStatus({ phase: "cleared", retryNumber: activeRetryNumber, maxRetries });
  };
  const throwBudgetTimeout = (cause: unknown): never => {
    throw makeBudgetTimeoutError(options.provider, options.model, cause);
  };

  try {
    for (let retryNumber = 0; retryNumber <= maxRetries; retryNumber += 1) {
      activeRetryNumber = retryNumber;
      if (options.signal?.aborted) throw new Error("E_SOUL_ONLY_CANCELLED");
      if (retryNumber > 0) {
        const remaining = options.getRemainingBudgetMs?.();
        if (remaining !== undefined && remaining <= 0) throwBudgetTimeout(undefined);
        emitStatus({ phase: "attempting", retryNumber, maxRetries });
      }

      const controller = new AbortController();
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimedOut = false;
      // 纯保活上限（审查 !136 P1-3/P1-1/P2-2）：内容类协议增量（文本/推理/工具调用
      // 片段等归一化 delta）经 onProtocolDelta 刷新进度起点；仅收到响应字节（SSE 保活
      // 注释、ping、原生进度事件）时走 onStreamActivity，usage/finish 收尾元数据则经
      // onDelta 判定为非内容类 delta，二者均不刷新起点。无内容类协议增量时保活最多续
      // idle×8——防供应商/代理只发 `: ping` 或重复 usage/finish 不出数据时空闲计时被
      // 无限重置（Harness 无整轮时钟，此前
      // 只能等用户取消）。上限触发后不再重置，让 idle 自然超时走失败重试；长思考/
      // 长工具调用流（有内容类协议增量）不受影响。
      const keepaliveCeilingMs = options.idleTimeoutMs > 0 ? options.idleTimeoutMs * 8 : 0;
      let lastProgressAt = Date.now();
      let attemptSettled = false;
      const onCallerAbort = () => controller.abort();
      const resetIdleTimer = () => {
        // attempt 结束后的迟到活动（如 fetch 包装层已缓冲的块）不得重建无人清理的计时器。
        if (attemptSettled) return;
        if (keepaliveCeilingMs > 0 && Date.now() - lastProgressAt >= keepaliveCeilingMs) return;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        if (options.idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => {
            idleTimedOut = true;
            controller.abort();
          }, options.idleTimeoutMs);
        }
      };
      const onStreamActivity = () => resetIdleTimer();
      const onProtocolDelta = () => {
        lastProgressAt = Date.now();
        resetIdleTimer();
      };
      const onVisibleDelta = () => {
        visibleOutput = true;
        onProtocolDelta();
        clearStatus();
      };
      options.signal?.addEventListener("abort", onCallerAbort, { once: true });
      if (options.signal?.aborted) onCallerAbort();
      resetIdleTimer();

      try {
        return await attempt({ signal: controller.signal, onStreamActivity, onProtocolDelta, onVisibleDelta, retryNumber });
      } catch (originalError) {
        if (options.signal?.aborted) throw originalError;
        const error = idleTimedOut
          ? makeIdleTimeoutError(options.provider, options.model, originalError)
          : originalError;
        if (visibleOutput) throw error;

        if (retryNumber >= maxRetries) throw error;

        const retryAfterMs = readRetryAfterMs(error);
        const delayMs = nextModelRetryDelayMs(retryNumber + 1, retryAfterMs);
        if (delayMs === undefined) throw error;
        const remaining = options.getRemainingBudgetMs?.();
        if (remaining !== undefined && remaining <= delayMs) throwBudgetTimeout(error);

        emitStatus({
          phase: "waiting", retryNumber: retryNumber + 1, maxRetries, delayMs,
          category: findModelFailure(error)?.category ?? "UNKNOWN",
        });
        try {
          await sleep(delayMs, undefined, { signal: options.signal });
        } catch (waitError) {
          if (options.signal?.aborted) throw new Error("E_SOUL_ONLY_CANCELLED", { cause: waitError });
          throw waitError;
        }
      } finally {
        attemptSettled = true;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        options.signal?.removeEventListener("abort", onCallerAbort);
      }
    }
    throw new Error("模型重试执行器进入了不可达状态");
  } finally {
    clearStatus();
  }
}

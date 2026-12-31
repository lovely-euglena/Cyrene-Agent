import { isAbortError } from "../../../abort-utils";
import type { ToolContext } from "./tool-context";
import type { ToolDefinition } from "./tool-registry";
import { normalizeToolExecutionOutcome } from "./tool-outcome-normalizer";
import {
  ToolExecutionError,
  type ToolEffectState,
  type ToolErrorCategory,
} from "./tool-execution-error";
import type { ToolExecutionOutcome } from "../../types";
import { formatToolErrorForModel, resolveActionHint } from "./tool-error-formatting";

function isCategory(value: unknown): value is ToolErrorCategory {
  return typeof value === "string" && [
    "transient", "timeout", "rate_limited", "not_found", "permission_denied",
    "invalid_arguments", "semantic_failure", "partial_failure", "fatal", "runtime_safety",
    "config_error", "environment_missing",
  ].includes(value);
}

function effectState(value: unknown): ToolEffectState {
  return value === "unknown" ? "unknown" : "not_applied";
}

function legacyFailure(output: string): ToolExecutionOutcome | undefined {
  const trimmed = output.trimStart();
  if (trimmed.startsWith("[错误]")) {
    return {
      status: "failed",
      output,
      errorCode: "E_LEGACY_TOOL_ERROR",
      category: "semantic_failure",
      effectState: "not_applied",
    };
  }
  if (trimmed.startsWith("[拒绝]")) {
    return {
      status: "failed",
      output,
      errorCode: "E_LEGACY_TOOL_REJECTED",
      category: "permission_denied",
      effectState: "not_applied",
    };
  }

  try {
    const parsed = JSON.parse(output) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    if (parsed.timedOut === true) {
      return {
        status: "failed",
        output,
        errorCode: "E_TOOL_TIMEOUT",
        category: "timeout",
        retryable: false,
        effectState: "unknown",
      };
    }
    if (parsed.success !== false) return undefined;
    const message = typeof parsed.error === "string"
      ? parsed.error
      : parsed.error === undefined ? "工具执行失败" : JSON.stringify(parsed.error);
    return {
      status: "failed",
      output: message,
      errorCode: typeof parsed.errorCode === "string" ? parsed.errorCode : "E_TOOL_BUSINESS_FAILED",
      category: isCategory(parsed.category) ? parsed.category : "semantic_failure",
      retryable: parsed.retryable === true,
      effectState: effectState(parsed.effectState),
    };
  } catch {
    return undefined;
  }
}

/**
 * Single execution boundary for registered tools.
 *
 * The legacy return-value compatibility is temporary. It recognizes only an
 * explicit `success:false` JSON payload or a leading `[错误]` / `[拒绝]` marker.
 */
export async function executeToolDefinition(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<ReturnType<typeof normalizeToolExecutionOutcome>> {
  try {
    const output = await tool.execute(args, context);
    const legacy = legacyFailure(output);
    return normalizeToolExecutionOutcome(legacy ?? {
      status: "succeeded",
      output,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error instanceof ToolExecutionError) {
      return normalizeToolExecutionOutcome({
        status: "failed",
        // issue #139 模型面：结构化错误文本（code+category+retryable+原因+修正建议）
        output: formatToolErrorForModel({
          code: error.code,
          category: error.category,
          message: error.message,
          retryable: error.retryable,
          effectState: error.effectState,
          remediation: error.remediation,
        }),
        errorCode: error.code,
        category: error.category,
        retryable: error.retryable,
        effectState: error.effectState,
        // 审查修复（!218 P0-2）：显式 actionHint 缺省时落 category 默认指引表——
        // resolveActionHint 此前无生产调用（12 类默认表成死代码，声明落空）。
        actionHint: resolveActionHint(error.category, error.actionHint),
      });
    }

    const message = error instanceof Error ? error.message : String(error);
    const explicitCode = typeof error === "object" && error !== null && "code" in error
      && typeof (error as { code?: unknown }).code === "string"
      ? String((error as { code: string }).code)
      : undefined;
    return normalizeToolExecutionOutcome({
      status: "failed",
      output: message,
      errorCode: explicitCode ?? "E_TOOL_EXECUTION_FAILED",
      effectState: "not_applied",
    });
  }
}

// Harness 工具规格（function calling tools 数组）唯一构造入口。
// 生产运行（cyrene-harness createRun / refreshRunTools）与 token 基线测量共用，
// 避免两套 schema 口径漂移（审查 !184 P1）。

import type { ToolDefinition } from "../tools/registry/tool-registry";
import type { ToolSpec } from "../vendors/types";
import type { PlanStateName } from "../plan-mode";
import { getHarnessBuiltinToolSpecs } from "./builtin-tools";

export interface HarnessBuiltinSpecOptions {
  includeInteractive?: boolean;
  includeTask?: boolean;
  includeCloseTask?: boolean;
  openTaskCompanions?: readonly string[];
  planState?: PlanStateName;
}

/** registry 工具 → function calling ToolSpec（name=id，parameters 由 inputSchema 组装）。 */
export function buildRegistryToolSpecs(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((t) => ({
    name: t.id,
    description: t.description,
    parameters: {
      type: "object" as const,
      properties: t.inputSchema.properties,
      required: t.inputSchema.required,
    },
  }));
}

/** 实际发给模型的完整 tools 数组：registry 工具 + harness 内置工具。 */
export function buildHarnessToolSpecs(
  tools: readonly ToolDefinition[],
  options?: HarnessBuiltinSpecOptions,
): ToolSpec[] {
  return [...buildRegistryToolSpecs(tools), ...getHarnessBuiltinToolSpecs(options)];
}

/** 从 HarnessInput 提取内置工具开关（createRun / refreshRunTools 与测量对齐用）。 */
export function harnessBuiltinOptionsFromInput(input: {
  includeInteractiveTools?: boolean;
  taskExecutor?: unknown;
  closeTaskExecutor?: unknown;
  openTaskCompanions?: readonly string[];
  planState?: PlanStateName;
}): HarnessBuiltinSpecOptions {
  return {
    includeInteractive: input.includeInteractiveTools,
    includeTask: Boolean(input.taskExecutor),
    includeCloseTask: Boolean(input.closeTaskExecutor),
    openTaskCompanions: input.openTaskCompanions,
    planState: input.planState,
  };
}

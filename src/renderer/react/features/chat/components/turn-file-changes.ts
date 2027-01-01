// issue #174（学习 OpenCode turn-diffs）：回合级文件变更聚合/吸收判定纯函数，
// 从 ChatMessageList 抽离以便直接单测覆盖文件归一、触发条件与吸收后折叠状态。
import type { ToolExecutionRecord, ToolFileChange } from "../../../../../shared/chat-types";
import { extractFileChanges } from "./FileChangeCard";

/** 读取单个工具携带的文件变更：优先事件结构化 changes，回退解析 result JSON。 */
export function resolveToolChanges(tool: ToolExecutionRecord): ToolFileChange[] | null {
  if (tool.changes?.length) return tool.changes;
  if (!tool.result) return null;
  return extractFileChanges(tool.result);
}

export interface RoundFileChanges {
  /** 带文件变更的工具 id（按出现顺序） */
  changeToolIds: string[];
  /** 按文件归一后的最终态变更（同文件后一次覆盖前一次） */
  roundChanges: ToolFileChange[];
  /** 带变更工具数 > 1 时渲染回合聚合卡；单工具保留工具卡自身完整卡 */
  shouldAggregate: boolean;
}

export function collectRoundFileChanges(tools: readonly ToolExecutionRecord[]): RoundFileChanges {
  const merged = new Map<string, ToolFileChange>();
  const changeToolIds: string[] = [];
  for (const tool of tools) {
    const parsed = resolveToolChanges(tool);
    if (!parsed || parsed.length === 0) continue;
    changeToolIds.push(tool.id);
    for (const change of parsed) merged.set(change.file, change);
  }
  return {
    changeToolIds,
    roundChanges: [...merged.values()],
    shouldAggregate: changeToolIds.length > 1,
  };
}

export interface ToolChangeDisposition {
  changes: ToolFileChange[] | null;
  absorbIntoRound: boolean;
  /** 已并入聚合卡的工具卡不再提供展开入口（content 为空） */
  collapsible: boolean;
}

export function resolveToolChangeDisposition(
  tool: ToolExecutionRecord,
  shouldAggregate: boolean,
): ToolChangeDisposition {
  const changes = resolveToolChanges(tool);
  const absorbIntoRound = shouldAggregate && changes !== null;
  const collapsible = tool.name === "run_shell"
    || (!absorbIntoRound && Boolean(tool.result || tool.changes));
  return { changes, absorbIntoRound, collapsible };
}

/**
 * 工具区 token 量化（#164 工具瘦身②）——测量核心。
 *
 * 口径（写死并文档化于 docs/tool-token-baseline.md）：
 * - tokens = ceil(chars / 4)（近似；门禁只依赖同口径下的相对变化）
 * - 工具集合 = resolveRunCapabilities 的真实运行能力装配（与 build-options 同一入口）：
 *   默认设置（chatToolsEnabled=false、toolModeOverrides={}、search 后端 off），
 *   chat 仅 chatBuiltin 工具，code/work 走模式过滤 + search backend 过滤。
 * - catalog 层 = buildToolCatalog(真实 capabilities.tools) 提示文本
 * - schema 层 = function calling tools 数组的标准结构化 JSON
 *   （与 cyrene-harness 的 ToolSpec 装配同构：name=id，parameters=inputSchema 组装）
 * - 组合：mode ∈ {chat, code, work} × 配置 ∈ {default, all-hosted}
 *   （all-hosted = SSH/云存储/音乐三组托管工具强制可见，等价实机全配置；
 *     需先 import built-in-tools 完成注册）
 */
import { buildToolCatalog } from "./tool-catalog";
import { toolRegistry, setHostedToolAvailabilityOverride, type ToolDefinition } from "./tool-registry";
import { resolveRunCapabilities } from "../../run-capabilities";

export const TOKEN_MODES = ["chat", "code", "work"] as const;
export type TokenMode = (typeof TOKEN_MODES)[number];
export type TokenCombo = "default" | "all-hosted";

/** 字符 → 近似 token 数（口径文档化：ceil(chars/4)）。 */
export function approxTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

function schemaChars(tools: readonly ToolDefinitionLike[]): number {
  // !184 P1-3 修复（!188 审查发现）：原读 t.parameters——ToolDefinition 没有该字段，
  // JSON.stringify 直接丢键，schema tokens 实际只统计了工具名/描述。按 harness 真实装配
  // 形态读（cyrene-harness.ts：name 用 id，parameters 由 inputSchema.properties/required 组装）。
  return JSON.stringify(
    tools.map((t) => ({
      name: t.id,
      description: t.description,
      parameters: {
        type: "object" as const,
        properties: t.inputSchema.properties,
        required: t.inputSchema.required,
      },
    })),
  ).length;
}

type ToolDefinitionLike = {
  id: string;
  description?: string;
  inputSchema: { properties?: unknown; required?: unknown };
};

export interface ToolTokenRow {
  mode: TokenMode;
  combo: TokenCombo;
  toolCount: number;
  toolIds: readonly string[];
  catalogTokens: number;
  schemaTokens: number;
}

/** 默认设置下的真实运行能力装配（与 build-options.ts 的权威路径一致）。 */
export function resolveMeasuredTools(mode: TokenMode): readonly ToolDefinition[] {
  return resolveRunCapabilities({
    mode,
    activeSearchBackend: "off",
    toolModeOverrides: {},
    skillModeOverrides: {},
    chatToolsEnabled: false,
    toolRegistry,
    skillRegistry: { getEnabledForMode: () => [] },
  }).tools;
}

/** 测量全部 mode × 组合；测后恢复真实可用性状态。 */
export function measureToolTokens(): ToolTokenRow[] {
  const rows: ToolTokenRow[] = [];
  try {
    for (const combo of ["default", "all-hosted"] as const) {
      setHostedToolAvailabilityOverride(combo === "all-hosted" ? { ssh: true, storage: true, music: true } : null);
      for (const mode of TOKEN_MODES) {
        const tools = resolveMeasuredTools(mode);
        const catalog = buildToolCatalog(tools);
        rows.push({
          mode,
          combo,
          toolCount: tools.length,
          toolIds: tools.map((tool) => tool.id),
          catalogTokens: approxTokens(catalog.length),
          schemaTokens: approxTokens(schemaChars(tools)),
        });
      }
    }
  } finally {
    setHostedToolAvailabilityOverride(null);
  }
  return rows;
}

/** 与脚本输出同构的 markdown 表（不含表头前缀）。 */
export function formatToolTokenTable(rows: readonly ToolTokenRow[]): string {
  const lines = [
    "| mode | 组合 | 工具数 | catalog tokens | schema tokens | 合计 |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const r of rows) {
    lines.push(`| ${r.mode} | ${r.combo} | ${r.toolCount} | ${r.catalogTokens} | ${r.schemaTokens} | ${r.catalogTokens + r.schemaTokens} |`);
  }
  return lines.join("\n");
}

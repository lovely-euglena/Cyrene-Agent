/**
 * 工具区 token 量化（#164 工具瘦身②）——测量核心。
 *
 * 口径（写死并文档化于 docs/tool-token-baseline.md）：
 * - tokens = ceil(chars / 4)（近似；门禁只依赖同口径下的相对变化）
 * - 工具集合 = resolveRunCapabilities 的真实运行能力装配（与 build-options 同一入口）：
 *   默认设置（chatToolsEnabled=false、toolModeOverrides={}、search 后端 off），
 *   chat 仅 chatBuiltin 工具，code/work 走模式过滤 + search backend 过滤。
 * - catalog 层 = buildToolCatalog(真实 capabilities.tools) 提示文本（仅 registry 工具；
 *   harness 内置工具不在工具目录提示文本里）
 * - schema 层 = 实际发给模型的完整 function calling tools 数组（registry 工具 +
 *   harness 内置工具），与 cyrene-harness 共用 buildHarnessToolSpecs 单源构造
 *   （tool-specs.ts），内置工具开关按各 mode 的生产默认假设显式给定。
 * - 组合：mode ∈ {chat, code, work} × 配置 ∈ {default, all-hosted}
 *   （all-hosted = SSH/云存储/音乐三组托管工具强制可见，等价实机全配置；
 *     需先 import built-in-tools 完成注册）
 */
import { buildToolCatalog } from "./tool-catalog";
import { toolRegistry, setHostedToolAvailabilityOverride, type ToolDefinition } from "./tool-registry";
import { resolveRunCapabilities } from "../../run-capabilities";
import { buildHarnessToolSpecs, type HarnessBuiltinSpecOptions } from "../../harness/tool-specs";
import type { ToolSpec } from "../../vendors/types";

export const TOKEN_MODES = ["chat", "code", "work"] as const;
export type TokenMode = (typeof TOKEN_MODES)[number];
export type TokenCombo = "default" | "all-hosted";

/** 字符 → 近似 token 数（口径文档化：ceil(chars/4)）。 */
export function approxTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

function schemaChars(specs: readonly ToolSpec[]): number {
  // !184 P1 复审修复：schema 层 = 实际发给模型的完整 tools 数组（含 harness 内置工具），
  // 直接序列化与 cyrene-harness 同源构造的 ToolSpec 数组，不再只测 registry 工具。
  return JSON.stringify(specs).length;
}

export interface ToolTokenRow {
  mode: TokenMode;
  combo: TokenCombo;
  /** 实际 function calling tools 总数（registry + harness 内置）。 */
  toolCount: number;
  /** 完整 tools 数组顺序的 name 列表（registry + harness 内置）。 */
  toolIds: readonly string[];
  /** 其中 registry 工具 id（与 resolveRunCapabilities().tools 一致）。 */
  registryToolIds: readonly string[];
  /** 其中 harness 内置工具 name（与 getHarnessBuiltinToolSpecs 一致）。 */
  builtinToolIds: readonly string[];
  catalogTokens: number;
  schemaTokens: number;
}

/**
 * 各 mode 的生产默认内置工具假设（与 harness-adapter 的真实装配对齐）：
 * - 桌面交互会话可展示 Ask 卡片（includeInteractive=true）；
 * - chat 不创建任务会话 → 无 task/close_task；code/work 有 taskExecutor + closeTaskExecutor；
 * - code/chat 参与计划模式，默认 NORMAL 注入 enter_plan_mode/write_plan/submit_plan；
 *   work 不参与计划模式（planState=undefined）。
 */
export function harnessBuiltinOptionsForMode(mode: TokenMode): HarnessBuiltinSpecOptions {
  return {
    includeInteractive: true,
    includeTask: mode !== "chat",
    includeCloseTask: mode !== "chat",
    planState: mode === "work" ? undefined : "NORMAL",
  };
}

/** 测量口径下的完整 tools 数组（与 harness 共用 tool-specs 单源构造）。 */
export function measuredToolSpecs(mode: TokenMode): ToolSpec[] {
  return buildHarnessToolSpecs(resolveMeasuredTools(mode), harnessBuiltinOptionsForMode(mode));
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
        const specs = buildHarnessToolSpecs(tools, harnessBuiltinOptionsForMode(mode));
        const catalog = buildToolCatalog(tools);
        const registryToolIds = tools.map((tool) => tool.id);
        rows.push({
          mode,
          combo,
          toolCount: specs.length,
          toolIds: specs.map((spec) => spec.name),
          registryToolIds,
          builtinToolIds: specs.slice(registryToolIds.length).map((spec) => spec.name),
          catalogTokens: approxTokens(catalog.length),
          schemaTokens: approxTokens(schemaChars(specs)),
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

export const TOKEN_TABLE_START_MARKER = "<!-- tool-token-baseline:start -->";
export const TOKEN_TABLE_END_MARKER = "<!-- tool-token-baseline:end -->";

/** 新增文档时的默认头模板（与 --write / 测试共享，避免脚本硬编码漂移）。 */
export const TOKEN_BASELINE_HEADER = [
  "# 工具区 token 基线（#164）",
  "",
  "> 状态：现行（门禁基线，tool-token-baseline.test.ts 依赖本表数值；工具增删后重跑 --write 并随 PR 提交）",
  "",
  "> 口径：tokens = ceil(chars/4)（近似值，门禁只依赖同口径相对变化）。",
  "> 工具集合 = 生产 `registerAllTools` 全量注册 + `resolveRunCapabilities` 真实能力装配（默认设置：`chatToolsEnabled=false`、`toolModeOverrides={}`、search 后端 `off`）；chat 仅 `chatBuiltin` 工具，code/work 带模式过滤与 search backend 过滤。",
  "> catalog 层 = `buildToolCatalog(capabilities.tools)` 提示文本（仅 registry 工具；harness 内置工具不进目录提示文本）。",
  "> schema 层 = 实际发给模型的完整 function calling tools 数组（registry 工具 + harness 内置工具），与 `cyrene-harness` 共用 `buildHarnessToolSpecs` 单源构造；内置工具按桌面默认假设计入：chat=update_todo/ask_user/confirm_uncertain_effect/read_tool_result + plan NORMAL 三件；code 另有 task/close_task + plan NORMAL 三件；work 另有 task/close_task（无 plan 工具）。",
  "> 工具数 = 完整 tools 数组长度（registry + harness 内置）。",
  "> all-hosted = SSH/云存储/音乐三组托管工具强制可见（等价实机全配置）；chat 默认只暴露 `chatBuiltin`，因此 chat 行在 all-hosted 下不变。MCP 组合待 MCP mock 基建后补。",
  "",
  "> 基线表由 `npx tsx scripts/tool-token-baseline.ts --write` 在起止标记间生成；门禁阈值见 tool-token-baseline.test.ts（catalog/schema ≤ 基线 × 1.05，toolCount 精确相等）。",
  "",
].join("\n");

function detectEol(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function convertEol(text: string, eol: "\n" | "\r\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return eol === "\n" ? lf : lf.replace(/\n/g, "\r\n");
}

/**
 * 渲染基线文档：已有文档只替换表格段（保留前后内容与原有 EOL），没有标记的旧文档
 * 回退到替换原表头起的连续表格行（不截断表格后的内容）；无文档时用默认头模板。
 * 纯函数、幂等；供 scripts/tool-token-baseline.ts 与测试共用（审查 !184 P1-3/P2-1/P2-3）。
 */
export function renderToolTokenBaselineDoc(
  rows: readonly ToolTokenRow[],
  existingDoc?: string | null,
): string {
  const tableLf = formatToolTokenTable(rows);
  if (existingDoc && existingDoc.length > 0) {
    const eol = detectEol(existingDoc);
    const normalized = existingDoc.replace(/\r\n/g, "\n");
    const startIdx = normalized.indexOf(TOKEN_TABLE_START_MARKER);
    const endIdx = startIdx >= 0 ? normalized.indexOf(TOKEN_TABLE_END_MARKER, startIdx + TOKEN_TABLE_START_MARKER.length) : -1;
    if (startIdx >= 0 && endIdx >= 0) {
      const before = normalized.slice(0, startIdx + TOKEN_TABLE_START_MARKER.length);
      const after = normalized.slice(endIdx);
      return convertEol(`${before}\n${tableLf}\n${after}`, eol);
    }
    // 旧文档（无标记）：只替换从表头行起的连续表格行，保留后续段落。
    const lines = normalized.split("\n");
    const headerIdx = lines.findIndex((line) => line.startsWith("| mode | 组合 |"));
    if (headerIdx >= 0) {
      let endIdxLine = headerIdx;
      while (endIdxLine + 1 < lines.length && lines[endIdxLine + 1].startsWith("|")) endIdxLine++;
      const nextLines = [
        ...lines.slice(0, headerIdx),
        ...tableLf.split("\n"),
        ...lines.slice(endIdxLine + 1),
      ];
      return convertEol(nextLines.join("\n"), eol);
    }
    return convertEol(`${normalized}\n${tableLf}\n`, eol);
  }
  const generated = `${TOKEN_BASELINE_HEADER}${TOKEN_TABLE_START_MARKER}\n${tableLf}\n${TOKEN_TABLE_END_MARKER}\n`;
  return generated;
}

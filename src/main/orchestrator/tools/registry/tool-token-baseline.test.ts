import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TOKEN_TABLE_END_MARKER,
  TOKEN_TABLE_START_MARKER,
  approxTokens,
  formatToolTokenTable,
  harnessBuiltinOptionsForMode,
  measureToolTokens,
  renderToolTokenBaselineDoc,
} from "./tool-token-metrics";
import { registerAllTools } from "./tool-registration";
import { setHostedToolAvailabilityOverride, toolRegistry } from "./tool-registry";
import { buildToolCatalog } from "./tool-catalog";
import { resolveRunCapabilities } from "../../run-capabilities";
import { getHarnessBuiltinToolSpecs } from "../../harness/builtin-tools";
import { buildHarnessToolSpecs } from "../../harness/tool-specs";

// 副作用：与生产装配一致注册全部工具（built-in-tools + fs/git/moments/life 等）
registerAllTools({ codeGitService: {} as never, lspManager: {} as never });

/** #164 工具瘦身②——工具区 token 回归门禁。
 *
 * 规则：当前测量值 ≤ 基线 × 1.05（5% 容差吸收文案微调）。
 * 防抖：阈值/基线调整必须改下面的 BASELINE 常量（git diff 可见，不静默）；
 * 有意增大工具区时同步 `npx tsx scripts/tool-token-baseline.ts --write` 更新 docs。
 * 门禁口径详见 docs/tool-token-baseline.md。
 */
// !184 P1-3（!188 审查发现）：schema 层原读不存在的 t.parameters，只统计到工具名/描述——
// 修正为 inputSchema 真实装配后 schemaTokens 大涨，这是测量修正不是工具区膨胀。
// !184 P0-3：测量集合改走 resolveRunCapabilities 真实能力装配（chat 仅 chatBuiltin），
// 并注册全部生产工具；原 getEnabledToolsForMode 模式过滤口径与真实 chat prompt 不符。
// !184 复审：schema 层纳入 harness 内置工具（全部 mode 增加）、SSH 配置入口工具始终可见
// （default code/work 增加 ssh_profiles / ssh_profile_save），重测后的基线。
const BASELINE: Record<string, { toolCount: number; catalogTokens: number; schemaTokens: number }> = {
  "chat|default": { toolCount: 10, catalogTokens: 39, schemaTokens: 1353 },
  "code|default": { toolCount: 47, catalogTokens: 893, schemaTokens: 7317 },
  "work|default": { toolCount: 45, catalogTokens: 891, schemaTokens: 8030 },
  "chat|all-hosted": { toolCount: 10, catalogTokens: 39, schemaTokens: 1353 },
  "code|all-hosted": { toolCount: 56, catalogTokens: 1076, schemaTokens: 9350 },
  "work|all-hosted": { toolCount: 58, catalogTokens: 1155, schemaTokens: 10758 },
};

const TOLERANCE = 1.05;

describe("tool token baseline gate（#164）", () => {
  const rows = measureToolTokens();

  afterEach(() => setHostedToolAvailabilityOverride(null));

  it("组合覆盖完整（3 mode × 2 组合）", () => {
    expect(rows).toHaveLength(6);
  });

  it("工具区 tokens 未超基线容差；超限时打印 diff 明细", () => {
    const failures: string[] = [];
    for (const row of rows) {
      const key = `${row.mode}|${row.combo}`;
      const base = BASELINE[key];
      expect(base, `基线缺 ${key}——工具集变了？先更新 BASELINE 与 docs`).toBeTruthy();
      for (const layer of ["catalogTokens", "schemaTokens"] as const) {
        const limit = Math.ceil(base![layer] * TOLERANCE);
        if (row[layer] > limit) {
          failures.push(`${key} ${layer}: ${row[layer]} > 基线 ${base![layer]} × 1.05 = ${limit}（+${row[layer] - base![layer]}）`);
        }
      }
      // !184 P2-2：工具数用精确值——5% 容差对 9 个工具算出 10，9→10 的增删
      // 不会触发告警，与「工具数量异常增长」的防抖意图不符。token 才用容差。
      if (row.toolCount !== base!.toolCount) {
        failures.push(`${key} toolCount: ${row.toolCount} ≠ 基线 ${base!.toolCount}（工具数量变化——有意增删请同步 BASELINE 与 docs）`);
      }
    }
    if (failures.length > 0) {
      console.error("[tool-token-gate] 超限明细：\n" + failures.join("\n"));
    }
    expect(failures, `工具区 token 超基线容差（×${TOLERANCE}）——瘦身改动应让数字下降；有意增大请更新 BASELINE 常量与 docs 基线表`).toEqual([]);
  });

  it("测量集合与 resolveRunCapabilities 真实能力装配一致，且 schema 含 harness 内置工具（P1 口径）", () => {
    for (const row of rows) {
      setHostedToolAvailabilityOverride(row.combo === "all-hosted" ? { ssh: true, storage: true, music: true } : null);
      const capabilities = resolveRunCapabilities({
        mode: row.mode,
        activeSearchBackend: "off",
        toolModeOverrides: {},
        skillModeOverrides: {},
        chatToolsEnabled: false,
        toolRegistry,
        skillRegistry: { getEnabledForMode: () => [] },
      });
      const builtinOptions = harnessBuiltinOptionsForMode(row.mode);
      const expectedBuiltinIds = getHarnessBuiltinToolSpecs(builtinOptions).map((spec) => spec.name);
      const expectedSpecs = buildHarnessToolSpecs(capabilities.tools, builtinOptions);
      expect(row.registryToolIds).toEqual(capabilities.tools.map((tool) => tool.id));
      expect(row.builtinToolIds).toEqual(expectedBuiltinIds);
      expect(row.toolIds).toEqual(expectedSpecs.map((spec) => spec.name));
      expect(row.toolCount).toBe(expectedSpecs.length);
      expect(row.catalogTokens).toBe(approxTokens(buildToolCatalog(capabilities.tools).length));
      expect(row.schemaTokens).toBe(approxTokens(JSON.stringify(expectedSpecs).length));
    }

    const chatDefault = rows.find((row) => row.mode === "chat" && row.combo === "default")!;
    expect(chatDefault.registryToolIds).toEqual(["moments_view", "moments_post", "moments_interact"]);
    expect(chatDefault.builtinToolIds).toEqual([
      "update_todo", "ask_user", "confirm_uncertain_effect", "read_tool_result",
      "enter_plan_mode", "write_plan", "submit_plan",
    ]);
    expect(chatDefault.toolIds).not.toContain("read_file");
    expect(chatDefault.toolIds).not.toContain("ssh_exec");
    const chatHosted = rows.find((row) => row.mode === "chat" && row.combo === "all-hosted")!;
    expect(chatHosted.toolIds).toEqual(chatDefault.toolIds);
  });

  it("docs/tool-token-baseline.md 表格与测量一致，共享渲染幂等且兼容 CRLF 检出", () => {
    const docPath = path.resolve(process.cwd(), "docs/tool-token-baseline.md");
    const rawDoc = fs.readFileSync(docPath, "utf8");
    const doc = rawDoc.replace(/\r\n/g, "\n");
    const table = formatToolTokenTable(rows);
    expect(doc).not.toContain("undefined");
    expect(doc).toContain(TOKEN_TABLE_START_MARKER);
    expect(doc).toContain(TOKEN_TABLE_END_MARKER);
    expect(doc).toContain(table);
    expect(doc.split("\n").filter((line) => line.startsWith("| ")).length).toBe(rows.length + 2);
    expect(formatToolTokenTable(measureToolTokens())).toBe(table);

    // 与脚本 --write 共用的纯函数：对真实文档渲染结果与仓库文档逐字节一致、重复渲染幂等。
    const renderedOnce = renderToolTokenBaselineDoc(rows, doc);
    expect(renderedOnce).toBe(doc);
    expect(renderToolTokenBaselineDoc(rows, renderedOnce)).toBe(renderedOnce);

    // Windows 默认 core.autocrlf=true 检出为 CRLF：比较前统一 EOL，渲染保持 CRLF 且不混行尾。
    const crlfDoc = doc.replace(/\n/g, "\r\n");
    const crlfRendered = renderToolTokenBaselineDoc(rows, crlfDoc);
    expect(crlfRendered.replace(/\r\n/g, "\n")).toBe(doc);
    expect(crlfRendered.replace(/\r\n/g, "")).not.toContain("\n");

    // 无标记旧文档：只替换连续表格行，不丢弃表格后的内容；重复渲染仍幂等。
    const legacy = `# 旧文档\n\n${table}\n\n表格后的说明保留\n`;
    const legacyRendered = renderToolTokenBaselineDoc(rows, legacy);
    expect(legacyRendered).toContain("表格后的说明保留");
    expect(legacyRendered).toContain(table);
    expect(renderToolTokenBaselineDoc(rows, legacyRendered)).toBe(legacyRendered);

    // 新文档模板可独立生成带标记的完整文档。
    const generated = renderToolTokenBaselineDoc(rows, null);
    expect(generated).toContain(TOKEN_TABLE_START_MARKER);
    expect(generated).toContain(TOKEN_TABLE_END_MARKER);
    expect(generated).toContain(table);
  });
});

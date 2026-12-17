import { describe, expect, it } from "vitest";
import { measureToolTokens } from "./tool-token-metrics";
// 副作用：注册全部内置工具
import "../built-in-tools";

/** #164 工具瘦身②——工具区 token 回归门禁。
 *
 * 规则：当前测量值 ≤ 基线 × 1.05（5% 容差吸收文案微调）。
 * 防抖：阈值/基线调整必须改下面的 BASELINE 常量（git diff 可见，不静默）；
 * 有意增大工具区时同步 `npx tsx scripts/tool-token-baseline.ts --write` 更新 docs。
 * 门禁口径详见 docs/tool-token-baseline.md。
 */
// !184 P1-3（!188 审查发现）：schema 层原读不存在的 t.parameters，只统计到工具名/描述——
// 修正为 inputSchema 真实装配后 schemaTokens 大涨（如 chat|default 734→1162），这是
// 测量修正不是工具区膨胀；catalog 层与 toolCount 不变。基线按修正口径重立。
const BASELINE: Record<string, { toolCount: number; catalogTokens: number; schemaTokens: number }> = {
  "chat|default": { toolCount: 9, catalogTokens: 284, schemaTokens: 1162 },
  "code|default": { toolCount: 15, catalogTokens: 429, schemaTokens: 2781 },
  "work|default": { toolCount: 17, catalogTokens: 467, schemaTokens: 3008 },
  "chat|all-hosted": { toolCount: 13, catalogTokens: 365, schemaTokens: 1857 },
  "code|all-hosted": { toolCount: 26, catalogTokens: 650, schemaTokens: 5198 },
  "work|all-hosted": { toolCount: 32, catalogTokens: 769, schemaTokens: 6120 },
};

const TOLERANCE = 1.05;

describe("tool token baseline gate（#164）", () => {
  const rows = measureToolTokens();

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
});

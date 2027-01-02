/**
 * 工具区 token 量化基线测量（#164 工具瘦身②）——CLI 薄壳。
 * 测量核心见 src/main/orchestrator/tools/registry/tool-token-metrics.ts。
 *
 * 用法：npx tsx scripts/tool-token-baseline.ts [--write]
 *   --write：把基线表写入 docs/tool-token-baseline.md（阈值变更同步门禁测试常量）
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { measureToolTokens, formatToolTokenTable } from "../src/main/orchestrator/tools/registry/tool-token-metrics";
import { registerAllTools } from "../src/main/orchestrator/tools/registry/tool-registration";

// 与生产装配一致：注册全部工具（built-in-tools + fs/git/moments/life 等）。
registerAllTools({ codeGitService: {} as never, lspManager: {} as never });

const table = formatToolTokenTable(measureToolTokens());
console.log(table);

if (process.argv.includes("--write")) {
  const doc = path.join(import.meta.dirname ?? ".", "..", "docs", "tool-token-baseline.md");
  const header = fs.existsSync(doc)
    ? fs.readFileSync(doc, "utf8").split("\n| mode |")[0]
    : "# 工具区 token 基线（#164）\n\n> 状态：现行（门禁基线，tool-token-baseline.test.ts 依赖本表数值；工具增删后重跑 --write 并随 PR 提交）\n\n> 口径：tokens = ceil(chars/4)（近似值，门禁只依赖同口径相对变化）。\n> 工具集合 = 生产 `registerAllTools` 全量注册 + `resolveRunCapabilities` 真实能力装配（默认设置：`chatToolsEnabled=false`、`toolModeOverrides={}`、search 后端 `off`）；chat 仅 `chatBuiltin` 工具，code/work 带模式过滤与 search backend 过滤。\n> catalog 层 = `buildToolCatalog(capabilities.tools)` 提示文本；schema 层 = function calling tools 数组结构化 JSON（与 `cyrene-harness.ts` 的 `ToolSpec` 同构：`name=id`，`parameters.inputSchema.properties/required`）。\n> all-hosted = SSH/云存储/音乐三组托管工具强制可见（等价实机全配置）；chat 默认只暴露 `chatBuiltin`，因此 chat 行在 all-hosted 下不变。MCP 组合待 MCP mock 基建后补。\n\n> 基线表由 `npx tsx scripts/tool-token-baseline.ts --write` 生成；门禁阈值见 tool-token-baseline.test.ts（超限 = 基线 × 1.05）。\n";
  // !184 P1-1 修复：formatToolTokenTable 返回值以 "| mode |" 开头（无前导换行），
  // 原 table.split("\n| mode |")[1] 恒为 undefined——写出的文档末尾是字面量 "| mode |undefined"，
  // 基线表整体丢失。直接拼完整 table。
  fs.writeFileSync(doc, header + "\n" + table + "\n");
  console.log(`\n已写入 ${doc}`);
}

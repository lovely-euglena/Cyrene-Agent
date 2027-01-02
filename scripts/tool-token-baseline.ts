/**
 * 工具区 token 量化基线测量（#164 工具瘦身②）——CLI 薄壳。
 * 测量核心见 src/main/orchestrator/tools/registry/tool-token-metrics.ts。
 *
 * 用法：npx tsx scripts/tool-token-baseline.ts [--write]
 *   --write：把基线表写入 docs/tool-token-baseline.md（阈值变更同步门禁测试常量）
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  formatToolTokenTable,
  measureToolTokens,
  renderToolTokenBaselineDoc,
} from "../src/main/orchestrator/tools/registry/tool-token-metrics";
import { registerAllTools } from "../src/main/orchestrator/tools/registry/tool-registration";

// 与生产装配一致：注册全部工具（built-in-tools + fs/git/moments/life 等）。
registerAllTools({ codeGitService: {} as never, lspManager: {} as never });

const rows = measureToolTokens();
const table = formatToolTokenTable(rows);
console.log(table);

if (process.argv.includes("--write")) {
  const docPath = path.join(import.meta.dirname ?? ".", "..", "docs", "tool-token-baseline.md");
  const existing = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : null;
  // !184 P1-3/P2-1/P2-3 修复：渲染抽到共享纯函数（统一 EOL、按显式起止标记替换表格段，
  // 保留表格前后内容；无标记旧文档回退为替换连续表格行，不再截断后续段落）。
  fs.writeFileSync(docPath, renderToolTokenBaselineDoc(rows, existing));
  console.log(`\n已写入 ${docPath}`);
}

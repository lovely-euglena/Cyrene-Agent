/**
 * 工具分组规则（#187）——**shared 单一事实源**：设置页（renderer 分组折叠）
 * 与模型侧工具目录（buildToolCatalog 按组分节）共用同一规则表，不漂移。
 *
 * 组序 = 本文件定义序（other 恒最后）；新工具自动落 "other"。
 */

export type ToolGroupKey =
  | "music"
  | "ssh"
  | "storage"
  | "memory"
  | "knowledge"
  | "email"
  | "network"
  | "system"
  | "other";

/** 组名（中文常量）：模型侧 catalog 直接使用（LLM 中文语境）；设置页另有 i18n key。 */
export const TOOL_GROUP_LABELS: Readonly<Record<ToolGroupKey, string>> = {
  music: "音乐",
  ssh: "SSH 远程",
  storage: "云存储",
  memory: "记忆",
  knowledge: "知识库",
  email: "邮件",
  network: "网络与抓取",
  system: "系统与文件",
  other: "其他",
};

const TOOL_GROUP_RULES: ReadonlyArray<{ key: ToolGroupKey; exact?: ReadonlySet<string>; prefix?: readonly string[] }> = [
  { key: "music", prefix: ["music_"] },
  { key: "ssh", prefix: ["ssh_"] },
  { key: "storage", prefix: ["cloud_"] },
  { key: "memory", exact: new Set(["user_memory", "read_memory", "write_memory", "recall_history"]) },
  // imported_docs 是「用户导入文档的语义检索」，归知识库而非系统文件
  { key: "knowledge", prefix: ["wiki_", "knowledge_"], exact: new Set(["imported_docs"]) },
  // !188 P2-1：send_email 不带 email_ 前缀，exact 补入（bot 点名漏组）
  { key: "email", prefix: ["email_"], exact: new Set(["send_email"]) },
  { key: "network", exact: new Set(["web_search", "fetch_url", "download_file", "read_image_url", "weather"]) },
  // !188 P2-1：文件/git/文档/代码工具补入——原组名「系统与文件」实际只有 shell 类，
  // 名实不符；模型侧目录大头落「其他」削弱分组拓扑。含 registry 文档工具
  // （write_excel/word/pdf/markdown）、文件与搜索工具（含 zcode 内置 Read/Write/
  // Edit/Glob/Grep、str_replace、ast_grep_*、lsp）以及 read_image。
  { key: "system", prefix: ["git_"], exact: new Set([
    "run_shell", "shell_job", "ocr_image", "clipboard", "calculator", "now",
    "install_mcp_server", "run_verification",
    "read_file", "write_file", "list_dir", "apply_patch", "search_text", "read_image", "str_replace",
    "Read", "Write", "Edit", "Glob", "Grep", "ast_grep_search", "ast_grep_replace", "lsp",
    "write_excel", "write_word", "write_pdf", "write_markdown",
  ]) },
];

// "other" 兜底边界：不与工具拓扑强相关的社交/生活/媒体/桌面动作工具，例如
// moments_*（朋友圈）、record_expense/query_expense/exchange_rate/translate/plan_trip
// （生活/旅行）、play_live2d_action（桌面宠物动作）以及未来新增且未归类的工具。

/** 工具 id → 组。规则表唯一出口，两端不各写一份。 */
export function groupOfTool(toolId: string): ToolGroupKey {
  for (const rule of TOOL_GROUP_RULES) {
    if (rule.exact?.has(toolId)) return rule.key;
    if (rule.prefix?.some((p) => toolId.startsWith(p))) return rule.key;
  }
  return "other";
}

export interface ToolGroupSection<T> {
  key: ToolGroupKey;
  tools: T[];
}

/** 泛型分组：组序=规则序（other 恒最后）；组内保持传入顺序（调用方决定排序）。 */
export function groupByToolGroup<T extends { id: string }>(tools: readonly T[]): Array<ToolGroupSection<T>> {
  const buckets = new Map<ToolGroupKey, T[]>();
  for (const tool of tools) {
    const key = groupOfTool(tool.id);
    const list = buckets.get(key) ?? [];
    list.push(tool);
    buckets.set(key, list);
  }
  const sections: Array<ToolGroupSection<T>> = [];
  for (const rule of TOOL_GROUP_RULES) {
    const list = buckets.get(rule.key);
    if (list?.length) sections.push({ key: rule.key, tools: list });
  }
  const other = buckets.get("other");
  if (other?.length) sections.push({ key: "other", tools: other });
  return sections;
}

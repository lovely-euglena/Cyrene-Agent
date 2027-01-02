// ── 工具：web_search（博查搜索）─────────────────────────
// 联网搜索：给关键词，返回搜索结果（标题/链接/摘要）。博查 API 返回 AI 友好的结构化数据。
// key 通过 setSearchConfig 注入（避免 import index.ts 造成循环依赖）。
//
// 原样迁自 built-in-tools.ts（纯搬移，逻辑未改）。注册方式调整：本模块导出
// webSearchTool 常量，由 built-in-tools.ts facade 在原注册位置统一 toolRegistry.register，
// 显式保证 registry 插入顺序（= 工具目录 prompt 生成顺序，门禁见
// built-in-tools.snapshot.test.ts）。

import type { ToolDefinition } from "../registry/tool-registry";
import type { ToolContext } from "../registry/tool-context";
import { TtlResultCache } from "./ttl-result-cache";
import { nativeFirst, nativeToolHost } from "../native-tool-host";

// ── 工具 5：web_search（博查搜索）─────────────────────────
// 联网搜索：给关键词，返回搜索结果（标题/链接/摘要）。博查 API 返回 AI 友好的结构化数据。
// key 通过 setSearchConfig 注入（避免 import index.ts 造成循环依赖）。

const SEARCH_TIMEOUT_MS = 20_000;
/** native 轨看门狗：≥ C# 单请求超时（20s），避免长请求被误杀。 */
const WEB_SEARCH_NATIVE_TIMEOUT_MS = 25_000;
/** native 轨实际支持的搜索源（与 C# WebSearchTool.cs 的 switch 对齐）；其余引擎直接走 TS。 */
const NATIVE_WEB_SEARCH_ENGINES: ReadonlySet<string> = new Set(["bocha", "tavily", "anySearch"]);

/** 注入的搜索配置获取器。 */
let searchEngineGetter: (() => string) | null = null;
let searchBochaKeyGetter: (() => string) | null = null;
let searchTavilyKeyGetter: (() => string) | null = null;
let searchAnySearchKeyGetter: (() => string) | null = null;
let searchDeepseekKeyGetter: (() => string) | null = null;
let searchZhipuKeyGetter: (() => string) | null = null;

/** DeepSeek 搜索的用户原始问题透传上限（官方规格 1-128 字符）。 */
const DEEPSEEK_ORI_QUESTION_MAX_CHARS = 128;

/**
 * index.ts 启动时调用，注入搜索引擎/各源key 的读取器。
 * engine: "off" | "bocha" | "tavily" | "minimax" | "anySearch" | "deepseek" | "zhipu"
 */
export function setSearchConfig(
  engineGetter: () => string,
  bochaKeyGetter: () => string,
  tavilyKeyGetter: () => string,
  anySearchKeyGetter: () => string,
  deepseekKeyGetter?: () => string,
  zhipuKeyGetter?: () => string,
): void {
  searchEngineGetter = engineGetter;
  searchBochaKeyGetter = bochaKeyGetter;
  searchTavilyKeyGetter = tavilyKeyGetter;
  searchAnySearchKeyGetter = anySearchKeyGetter;
  searchDeepseekKeyGetter = deepseekKeyGetter ?? null;
  searchZhipuKeyGetter = zhipuKeyGetter ?? null;
}

interface BochaResult {
  name: string;
  url: string;
  snippet: string;
  summary?: string;
  siteName?: string;
}

/** 搜索结果统一结构 */
interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source?: string;
}

/** 搜索输出统一结构（ToolCallResult.output 的 JSON） */
interface WebSearchOutput {
  success: true;
  query: string;
  resultCount: number;
  results: WebSearchResult[];
}

/** snippet 最大长度 */
const MAX_SNIPPET_LEN = 500;

// ── 搜索结果缓存 ─────────────────────────────────────────
// 模型经常在同一会话里反复搜同一关键词（每轮 17~19 个工具调用中就有重复），
// 30 分钟内同引擎同关键词直接复用上次结果。固定 TTL 不续期：新闻/股价类
// 查询的结果不会因频繁访问而保持新鲜，到期必须重搜。
const SEARCH_CACHE_TTL_MS = 30 * 60_000;
const searchCache = new TtlResultCache<WebSearchOutput>(SEARCH_CACHE_TTL_MS);

/** 清空搜索缓存（测试隔离用） */
export function clearWebSearchCache(): void {
  searchCache.clear();
}

/** 截断 snippet */
function truncateSnippet(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > MAX_SNIPPET_LEN ? clean.slice(0, MAX_SNIPPET_LEN) + "..." : clean;
}

/** 博查搜索：调 /v1/web-search，返回结构化结果。 */
async function bochaSearch(query: string, key: string, signal?: AbortSignal): Promise<WebSearchOutput> {
  const url = "https://api.bochaai.com/v1/web-search";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  // 组合父 signal 和超时 signal
  const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  try {
    const resp = await fetch(url, {
      method: "POST",
      signal: combinedSignal,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query,
        count: 8,
        summary: true,
      }),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const raw = await resp.json() as {
      webPages?: { value?: BochaResult[] };
      data?: { webPages?: { value?: BochaResult[] } };
    };
    const bochaResults = raw.data?.webPages?.value ?? raw.webPages?.value ?? [];
    const results: WebSearchResult[] = bochaResults.map((r) => ({
      title: r.name,
      url: r.url,
      snippet: truncateSnippet(r.summary || r.snippet || ""),
      ...(r.siteName ? { source: r.siteName } : {}),
    }));
    const output: WebSearchOutput = {
      success: true,
      query,
      resultCount: results.length,
      results,
    };
    return output;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`搜索失败：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** DeepSeek 搜索（#173）：POST /v1/tools/search，Bearer 与对话渠道同 key。
 * 搜索语法（site:/-/"/lang:/after:/before:）原样透传给搜索服务；
 * ori_question 透传用户原始问题（≤128 字符）帮助意图理解。 */
async function deepseekSearch(
  query: string,
  key: string,
  signal?: AbortSignal,
  oriQuestion?: string,
): Promise<WebSearchOutput> {
  const url = "https://api.deepseek.com/v1/tools/search";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  // 组合父 signal 和超时 signal（与 bocha/tavily 同款）
  const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  try {
    const resp = await fetch(url, {
      method: "POST",
      signal: combinedSignal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        query,
        count: 8,
        need_content: false,
        ...(oriQuestion?.trim()
          ? { ori_question: oriQuestion.trim().slice(0, DEEPSEEK_ORI_QUESTION_MAX_CHARS) }
          : {}),
      }),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = await resp.json() as { results?: Array<{ title: string; url: string; summary?: string; content?: string }> };
    const raw = data.results ?? [];
    const results: WebSearchResult[] = raw.map((r) => ({
      title: r.title,
      url: r.url,
      // need_content=false 时 content 恒空，summary 为摘要源
      snippet: truncateSnippet(r.summary || r.content || ""),
    }));
    const output: WebSearchOutput = {
      success: true,
      query,
      resultCount: results.length,
      results,
    };
    return output;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`搜索失败：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 智谱 Web Search（#186 扩展）：POST /api/paas/v4/web_search，Bearer 与
 * GLM 对话渠道同 key 体系（key 来源=设置选项：共用渠道/单独填写）。
 * 响应 search_result: [{title, content, link, media, publish_date...}]。 */
async function zhipuSearch(
  query: string,
  key: string,
  signal?: AbortSignal,
): Promise<WebSearchOutput> {
  const url = "https://api.z.ai/api/paas/v4/web_search";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  try {
    const resp = await fetch(url, {
      method: "POST",
      signal: combinedSignal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        search_engine: "search-prime",
        search_query: query,
        count: 8,
      }),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = await resp.json() as { search_result?: Array<{ title?: string; content?: string; link?: string; media?: string }> };
    const raw = data.search_result ?? [];
    const results: WebSearchResult[] = raw.map((r) => ({
      title: r.title || r.link || "",
      url: r.link || "",
      snippet: truncateSnippet((r.content || "").split("\n")[0]),
      ...(r.media ? { source: r.media } : {}),
    }));
    const output: WebSearchOutput = {
      success: true,
      query,
      resultCount: results.length,
      results,
    };
    return output;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`搜索失败：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Tavily 搜索：调 /search，返回结构化结果。 */
async function tavilySearch(query: string, key: string, signal?: AbortSignal): Promise<WebSearchOutput> {
  const url = "https://api.tavily.com/search";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  // 组合父 signal 和超时 signal
  const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  try {
    const resp = await fetch(url, {
      method: "POST",
      signal: combinedSignal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: key,
        query,
        max_results: 8,
        include_answer: true,
      }),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = await resp.json() as {
      answer?: string;
      results?: Array<{ title: string; url: string; content: string }>;
    };
    const tavilyResults = data.results ?? [];
    const results: WebSearchResult[] = tavilyResults.map((r) => ({
      title: r.title,
      url: r.url,
      snippet: truncateSnippet(data.answer && r.content ? `${data.answer}\n${r.content}` : r.content || ""),
    }));
    const output: WebSearchOutput = {
      success: true,
      query,
      resultCount: results.length,
      results,
    };
    return output;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`搜索失败：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** AnySearch 搜索：调 /v1/search，返回结构化结果。 */
async function anySearchSearch(query: string, key: string, signal?: AbortSignal): Promise<WebSearchOutput> {
  const url = "https://api.anysearch.com/v1/search";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  // 组合父 signal 和超时 signal
  const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    const resp = await fetch(url, {
      method: "POST",
      signal: combinedSignal,
      headers,
      body: JSON.stringify({
        query,
        max_results: 8,
      }),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = await resp.json() as {
      data: { results?: Array<{ title: string; url: string; content: string; snippet: string }> };
    };
    const rawResults = data.data.results ?? [];
    const results: WebSearchResult[] = rawResults.map((r) => ({
      title: r.title,
      url: r.url,
      snippet: truncateSnippet(r.content || r.snippet || ""),
    }));
    const output: WebSearchOutput = {
      success: true,
      query,
      resultCount: results.length,
      results,
    };
    return output;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`搜索失败：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

async function executeWebSearch(args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
  const engine = searchEngineGetter?.() ?? "off";
  if (engine === "off") {
    throw new Error("E_SEARCH_NOT_ENABLED");
  }

  const query = String(args.query ?? "").trim();
  if (!query) {
    throw new Error("E_SEARCH_QUERY_EMPTY");
  }

  // 缓存命中：标注 cached/cachedAt，让模型自知结果的新鲜度，
  // 回答时效类问题时会带"截至 xx 时间"而不是拿旧缓存当最新
  // DeepSeek 的 ori_question 参与排序，纳入 cacheKey 避免同一 query 不同用户问题复用旧结果（!186 复审 P2-3）
  const normalizedQuery = query.replace(/\s+/g, " ");
  const oriQuestion = engine === "deepseek"
    ? (ctx?.userQuery?.trim().slice(0, DEEPSEEK_ORI_QUESTION_MAX_CHARS) ?? "")
    : "";
  const cacheKey = oriQuestion
    ? `${engine}|${normalizedQuery}|ori:${oriQuestion}`
    : `${engine}|${normalizedQuery}`;
  const hit = searchCache.get(cacheKey);
  if (hit) {
    return JSON.stringify({
      ...hit.value,
      cached: true,
      cachedAt: new Date(hit.at).toISOString(),
    });
  }

  let output: WebSearchOutput;
  if (engine === "bocha") {
    const key = searchBochaKeyGetter?.() ?? "";
    if (!key) {
      throw new Error("E_SEARCH_KEY_MISSING");
    }
    output = await bochaSearch(query, key, ctx?.signal);
  } else if (engine === "tavily") {
    const key = searchTavilyKeyGetter?.() ?? "";
    if (!key) {
      throw new Error("E_SEARCH_KEY_MISSING");
    }
    output = await tavilySearch(query, key, ctx?.signal);
  } else if (engine === "anySearch") {
    const key = searchAnySearchKeyGetter?.() ?? "";
    output = await anySearchSearch(query, key, ctx?.signal);
  } else if (engine === "deepseek") {
    const key = searchDeepseekKeyGetter?.() ?? "";
    if (!key) {
      throw new Error("E_SEARCH_KEY_MISSING");
    }
    output = await deepseekSearch(query, key, ctx?.signal, ctx?.userQuery);
  } else if (engine === "zhipu") {
    const key = searchZhipuKeyGetter?.() ?? "";
    if (!key) {
      throw new Error("E_SEARCH_KEY_MISSING");
    }
    output = await zhipuSearch(query, key, ctx?.signal);
  } else {
    throw new Error(`E_SEARCH_ENGINE_NOT_SUPPORTED:${engine}`);
  }

  // 只有成功走到这里才写缓存；上面的搜索函数失败时会 throw，不会污染缓存
  searchCache.set(cacheKey, output);
  return JSON.stringify(output);
}

export const webSearchTool: ToolDefinition = {
  id: "web_search",
  name: "联网搜索",
  description:
    "搜索互联网获取实时信息。返回搜索结果的标题、链接和摘要。\n\n" +
    "何时用：\n" +
    "- 用户问'最近有什么新闻''搜一下 xxx 怎么用''xxx 是什么'\n" +
    "- 用户问的事需要联网才能知道（股价、赛事、最新技术）\n" +
    "- 用户只给关键词，没给具体网址\n\n" +
    "不要用于：\n" +
    "- 用户已经给了明确网址 -> 用 fetch_url\n" +
    "- 用户问本机文件 -> Read / Glob\n" +
    "- 能凭已有知识直接回答的简单问题\n\n" +
    "参数：query（必填，搜索关键词；支持 site:/lang:/after: 等搜索服务语法，按需透传）。",
  enabled: true,
  risk: "network",
  effectKind: "read" as const,
  verificationPolicy: "none" as const,
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词" },
    },
    required: ["query"],
  },
  execute: async (args, ctx) => {
    const engine = searchEngineGetter?.() ?? "off";
    // 审查 !186 P2-2：C# native 轨只支持 bocha/tavily/anySearch；deepseek/zhipu/off
    // 直接走 TS，避免每次先固定失败回退并刷 [ToolHost] 警告。
    if (!NATIVE_WEB_SEARCH_ENGINES.has(engine)) {
      return executeWebSearch(args, ctx);
    }
    // 实时下发搜索配置（引擎/各源 key；B1：仅宿主内存驻留，改设置后下一次调用生效）
    nativeToolHost.setRuntimeSettings({
      webSearch: {
        engine,
        bochaKey: searchBochaKeyGetter?.() ?? "",
        tavilyKey: searchTavilyKeyGetter?.() ?? "",
        anySearchKey: searchAnySearchKeyGetter?.() ?? "",
        deepseekKey: searchDeepseekKeyGetter?.() ?? "",
        zhipuKey: searchZhipuKeyGetter?.() ?? "",
      },
    });
    return nativeFirst("web_search", args, (nativeArgs) => executeWebSearch(nativeArgs, ctx), {
      timeoutMs: WEB_SEARCH_NATIVE_TIMEOUT_MS,
      signal: ctx?.signal,
      abandonOnTimeout: true,
    });
  },
};


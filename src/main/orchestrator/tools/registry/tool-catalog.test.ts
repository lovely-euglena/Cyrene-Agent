import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "./tool-registry";
import { buildToolCatalog } from "./tool-catalog";

function makeTool(overrides: Partial<ToolDefinition> & { id: string }): ToolDefinition {
  return {
    name: overrides.id,
    description: overrides.id,
    enabled: true,
    inputSchema: { type: "object", properties: {} },
    execute: async () => "",
    ...overrides,
  };
}

describe("buildToolCatalog", () => {
  it("空工具列表输出占位", () => {
    expect(buildToolCatalog([])).toBe("（当前没有可用工具）");
  });

  it("基础输出：id + 用途 + 风险", () => {
    const tools = [
      makeTool({ id: "weather", description: "查询天气", risk: "network" }),
      makeTool({ id: "fetch_url", description: "读取网页", risk: "network" }),
    ];
    const out = buildToolCatalog(tools);
    expect(out).toContain("- weather");
    expect(out).toContain("用途：查询天气");
    expect(out).toContain("风险：network");
    expect(out).toContain("- fetch_url");
    expect(out).toContain("用途：读取网页");
  });

  it("默认 risk 为 undeclared（缺省不得静默当成 safe）", () => {
    const tools = [makeTool({ id: "x", description: "X" })];
    const out = buildToolCatalog(tools);
    expect(out).toContain("风险：undeclared");
  });

  it("catalogHint 优先于 description", () => {
    const tools = [
      makeTool({
        id: "weather",
        description: "查询指定城市的实时天气，返回温度、湿度、风速等信息。",
        catalogHint: "查询天气",
      }),
    ];
    const out = buildToolCatalog(tools);
    expect(out).toContain("用途：查询天气");
    expect(out).not.toContain("温度、湿度");
  });

  it("未填 catalogHint 时回落 description 首行", () => {
    const tools = [
      makeTool({
        id: "fetch_url",
        description:
          "下载指定 URL 的网页内容并返回正文。\n何时用：\n- 用户给了明确的网址",
      }),
    ];
    const out = buildToolCatalog(tools);
    expect(out).toContain("用途：下载指定 URL 的网页内容并返回正文。");
    expect(out).not.toContain("何时用");
  });

  it("description 缺失时回落 catalogHint（兜底）", () => {
    const tools = [
      makeTool({
        id: "x",
        description: "",
        catalogHint: "兜底用途",
      }),
    ];
    const out = buildToolCatalog(tools);
    expect(out).toContain("用途：兜底用途");
  });

  it("目录不输出参数（避免与 Schema 重复）", () => {
    const tools = [
      makeTool({
        id: "weather",
        description: "查询天气",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string", description: "城市名" } },
          required: ["city"],
        },
      }),
    ];
    const out = buildToolCatalog(tools);
    expect(out).not.toContain("city");
    expect(out).not.toContain("properties");
    expect(out).not.toContain("required");
  });

  it("多工具按顺序拼接", () => {
    const tools = [
      makeTool({ id: "a", description: "A 工具" }),
      makeTool({ id: "b", description: "B 工具" }),
      makeTool({ id: "c", description: "C 工具" }),
    ];
    const out = buildToolCatalog(tools);
    const idxA = out.indexOf("- a");
    const idxB = out.indexOf("- b");
    const idxC = out.indexOf("- c");
    expect(idxA).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxC).toBeGreaterThan(idxB);
  });
});


describe("分组目录（#187 验收：分组结构可见，!188 P2-2 快照）", () => {
  it("组头/组序/组内序快照——结构与 shared 规则表一致", () => {
    const tools = [
      makeTool({ id: "web_search", description: "搜索", risk: "network" }),
      makeTool({ id: "run_shell", description: "跑命令", risk: "high" }),
      makeTool({ id: "read_file", description: "读文件", risk: "low" }),
      makeTool({ id: "music_play", description: "放歌", risk: "low" }),
      makeTool({ id: "send_email", description: "发邮件", risk: "network" }),
      makeTool({ id: "mystery_tool", description: "未知", risk: "low" }),
    ];
    const out = buildToolCatalog(tools);
    // 组头带计数
    expect(out).toContain("## 音乐（1）");
    expect(out).toContain("## 邮件（1）");
    expect(out).toContain("## 系统与文件（2）"); // run_shell + read_file（P2-1 补齐）
    expect(out).toContain("## 网络与抓取（1）");
    expect(out).toContain("## 其他（1）"); // mystery_tool 兜底
    // 组序 = 规则表定义序（music 在 email 前、network 在 system 前、other 恒最后）
    const order = ["## 音乐", "## 邮件", "## 网络与抓取", "## 系统与文件", "## 其他"].map(
      (h) => out.indexOf(h),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

interface MockThoughtChainItem {
  key: string;
  title?: React.ReactNode;
  description?: React.ReactNode;
  collapsible?: boolean;
  content?: React.ReactNode;
}

vi.mock("@ant-design/x", async () => {
  const ReactModule = await import("react");
  return {
    Bubble: { List: () => null },
    CodeHighlighter: () => null,
    Think: () => null,
    ThoughtChain: ({ items }: { items: MockThoughtChainItem[] }) =>
      ReactModule.createElement(
        "div",
        { "data-thought-chain": "true" },
        items.map((item) =>
          ReactModule.createElement(
            "section",
            { key: item.key, "data-key": item.key, "data-collapsible": String(item.collapsible) },
            ReactModule.createElement("span", { "data-role": "title" }, item.title),
            item.content,
          ),
        ),
      ),
  };
});
vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (path: string) => path }));
vi.mock("./StreamdownMessageContent.css", () => ({}));
vi.mock("./file-icon-assets", () => ({
  FILE_ICON_URLS: { default: "default-url" },
  FILE_NAME_MAP: {},
  FILE_EXT_MAP: {},
}));
vi.mock("./MermaidBlock", () => ({ MermaidBlock: () => null }));
vi.mock("./SvgCardBlock", () => ({ SvgCardBlock: () => null }));

import { ToolExecutionContent } from "./ChatMessageList";
import type { ToolExecutionRecord, ToolFileChange } from "../../../../../shared/chat-types";

function tool(id: string, name: string, patch: Partial<ToolExecutionRecord> = {}): ToolExecutionRecord {
  return { id, name, status: "success", ...patch };
}

function changeResult(changes: ToolFileChange[]): string {
  return JSON.stringify({ success: true, changes });
}

describe("ToolExecutionContent 回合文件变更聚合卡", () => {
  it("多编辑工具 + 非编辑工具：聚合卡置顶、同文件最终态、编辑工具卡并入不可折叠、非编辑工具保留自身输出", () => {
    (globalThis as typeof globalThis & { React: typeof React }).React = React;
    const tools: ToolExecutionRecord[] = [
      tool("edit-1", "write_file", {
        result: changeResult([{ file: "src/a.ts", kind: "added", insertions: 3, deletions: 0 }]),
      }),
      tool("edit-2", "str_replace", {
        changes: [{ file: "src/a.ts", kind: "modified", insertions: 2, deletions: 1 }],
      }),
      tool("read-1", "read_file", { result: "UNIQUE_READ_OUTPUT" }),
    ];

    const html = renderToStaticMarkup(React.createElement(ToolExecutionContent, { tools }));

    expect(html).toContain('data-key="__round-changes__"');
    // 聚合同文件只保留最终态：1 条 modified（+2/−1），摘要只在聚合卡标题出现一次
    expect(html.match(/1 个文件变更/g)).toHaveLength(1);
    expect(html).toContain("is-modified");
    expect(html).not.toContain("is-added");
    // 聚合内容卡隐藏重复摘要头部，且只渲染一张卡片
    expect(html).not.toContain("cy-file-change-card__summary");
    expect(html.match(/class="cy-file-change-card"/g)).toHaveLength(1);
    // 已吸收的编辑工具卡不可折叠；非编辑工具仍可折叠并展示自身 result
    expect(html).toContain('data-key="edit-1" data-collapsible="false"');
    expect(html).toContain('data-key="edit-2" data-collapsible="false"');
    expect(html).toContain('data-key="read-1" data-collapsible="true"');
    expect(html).toContain("UNIQUE_READ_OUTPUT");
  });

  it("单编辑工具 + 非编辑工具：不渲染聚合卡，非编辑工具不被替换为自己的 FileChangeCard", () => {
    (globalThis as typeof globalThis & { React: typeof React }).React = React;
    const tools: ToolExecutionRecord[] = [
      tool("edit-1", "str_replace", {
        changes: [{ file: "src/a.ts", kind: "modified", insertions: 1, deletions: 1 }],
      }),
      tool("read-1", "read_file", { result: "UNIQUE_READ_OUTPUT" }),
    ];

    const html = renderToStaticMarkup(React.createElement(ToolExecutionContent, { tools }));

    expect(html).not.toContain('data-key="__round-changes__"');
    expect(html).toContain('data-key="edit-1" data-collapsible="true"');
    expect(html).toContain('data-key="read-1" data-collapsible="true"');
    // 编辑工具自身保留一张带摘要头的 FileChangeCard
    expect(html.match(/class="cy-file-change-card"/g)).toHaveLength(1);
    expect(html.match(/cy-file-change-card__summary/g)).toHaveLength(1);
    // 非编辑工具继续走自己的结果终端，而不是被编辑 diff 吞掉
    expect(html).toContain("UNIQUE_READ_OUTPUT");
    expect(html).toContain("cy-command-terminal");
  });

  it("同文件同 kind 两次编辑：仍出聚合卡且两条工具卡都吸收", () => {
    (globalThis as typeof globalThis & { React: typeof React }).React = React;
    const tools: ToolExecutionRecord[] = [
      tool("edit-1", "str_replace", {
        changes: [{ file: "src/a.ts", kind: "modified", insertions: 1, deletions: 0 }],
      }),
      tool("edit-2", "str_replace", {
        changes: [{ file: "src/a.ts", kind: "modified", insertions: 4, deletions: 2 }],
      }),
    ];

    const html = renderToStaticMarkup(React.createElement(ToolExecutionContent, { tools }));

    expect(html).toContain('data-key="__round-changes__"');
    expect(html.match(/1 个文件变更/g)).toHaveLength(1);
    expect(html).toContain('data-key="edit-1" data-collapsible="false"');
    expect(html).toContain('data-key="edit-2" data-collapsible="false"');
    // 最终态统计 +4/−2 展示在聚合标题描述与文件行
    expect(html).toContain("+4");
    expect(html).toContain("−2");
  });
});

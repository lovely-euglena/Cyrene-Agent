import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// svg 资产 import 在 node 测试环境不可加载，mock 掉只测卡片逻辑
vi.mock("./file-icon-assets", () => ({
  FILE_ICON_URLS: { default: "default-url" },
  FILE_NAME_MAP: {},
  FILE_EXT_MAP: {},
}));

import {
  cacheHighlightKey,
  clearHighlightCache,
  extractFileChanges,
  FileChangeCard,
  getCachedHighlight,
  HIGHLIGHT_CACHE_LIMIT,
  putCachedHighlight,
} from "./FileChangeCard";

const SAMPLE_RESULT = JSON.stringify({
  tool: "str_replace",
  success: true,
  changes: [
    {
      file: "src/main/orchestrator/life-tools.ts",
      kind: "modified",
      insertions: 3,
      deletions: 1,
      diff: [
        { type: "context", text: "const a = 1;" },
        { type: "remove", text: "const b = 2;" },
        { type: "add", text: "const b = 20;" },
      ],
    },
    {
      file: "docs/new-file.md",
      kind: "added",
      insertions: 10,
      deletions: 0,
    },
  ],
});

describe("extractFileChanges", () => {
  it("parses changes from a tool result JSON", () => {
    const changes = extractFileChanges(SAMPLE_RESULT);
    expect(changes).not.toBeNull();
    expect(changes).toHaveLength(2);
    expect(changes![0].file).toBe("src/main/orchestrator/life-tools.ts");
    expect(changes![1].kind).toBe("added");
  });

  it("returns null for non-JSON results", () => {
    expect(extractFileChanges("plain text output")).toBeNull();
  });

  it("returns null when changes is missing or empty", () => {
    expect(extractFileChanges(JSON.stringify({ success: true }))).toBeNull();
    expect(extractFileChanges(JSON.stringify({ success: true, changes: [] }))).toBeNull();
  });

  it("returns null when a change entry is malformed", () => {
    expect(extractFileChanges(JSON.stringify({ changes: [{ file: "a.ts" }] }))).toBeNull();
    expect(
      extractFileChanges(JSON.stringify({ changes: [{ file: "a.ts", kind: "weird", insertions: 1, deletions: 0 }] })),
    ).toBeNull();
  });
});

describe("FileChangeCard", () => {
  it("renders summary counts and per-file rows with +x/-y stats", () => {
    (globalThis as typeof globalThis & { React: typeof React }).React = React;
    const changes = extractFileChanges(SAMPLE_RESULT)!;
    const html = renderToStaticMarkup(React.createElement(FileChangeCard, { changes }));

    expect(html).toContain("2 个文件变更");
    expect(html).toContain("+13");
    expect(html).toContain("−1");
    expect(html).toContain("cy-file-change-card__kind is-modified");
    expect(html).toContain("cy-file-change-card__kind is-added");
    expect(html).toContain("cy-file-change-card__dir");
    expect(html).toContain("life-tools.ts");
    expect(html).toContain("new-file.md");
    expect(html).toContain("+3");
  });

  it("keeps diff body collapsed until the file row is expanded", () => {
    const changes = extractFileChanges(SAMPLE_RESULT)!;
    const html = renderToStaticMarkup(React.createElement(FileChangeCard, { changes }));

    expect(html).toContain("cy-file-change-card__row is-expandable");
    expect(html).not.toContain("cy-file-change-card__diff");
    expect(html).not.toContain("const b = 20;");
    // 无 diff 的文件行不可展开
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
  });

  it("hideHeader 隐藏重复摘要头但保留文件行（回合聚合卡去重用）", () => {
    const changes = extractFileChanges(SAMPLE_RESULT)!;
    const html = renderToStaticMarkup(React.createElement(FileChangeCard, { changes, hideHeader: true }));

    expect(html).not.toContain("cy-file-change-card__summary");
    expect(html).not.toContain("2 个文件变更");
    expect(html).toContain("cy-file-change-card__kind is-modified");
    expect(html).toContain("life-tools.ts");
    expect(html).toContain("new-file.md");
  });
});

describe("高亮缓存指纹与 LRU（审查修复回归）", () => {
  it("同文件同行数、只改中间行的两份 diff 指纹不同（不再碰撞渲染旧文本）", () => {
    const mk = (mid: string) => [
      { type: "context" as const, text: "const a = 1;" },
      { type: "remove" as const, text: "const b = 2;" },
      { type: "add" as const, text: mid },
      { type: "context" as const, text: "const c = 3;" },
    ];
    const k1 = cacheHighlightKey("x.ts", "theme-a", mk("const b = 20;"));
    const k2 = cacheHighlightKey("x.ts", "theme-a", mk("const b = 99;"));
    expect(k1).not.toBe(k2);
    // 同内容稳定（LRU 命中前提）
    expect(k1).toBe(cacheHighlightKey("x.ts", "theme-a", mk("const b = 20;")));
  });

  it("命中刷新为最近使用，超 16 条淘汰最久未使用项（真 LRU 非 FIFO）", () => {
    clearHighlightCache();
    const tokensFor = (index: number) => [[{ content: `line-${index}`, offset: 0 }]] as never;
    const keys = Array.from({ length: HIGHLIGHT_CACHE_LIMIT }, (_, index) => `key-${index}`);
    keys.forEach((key, index) => putCachedHighlight(key, tokensFor(index)));

    // 命中 key-0：移到队尾成为最近使用，此时最久未用是 key-1
    const cachedKey0 = getCachedHighlight("key-0");
    expect(cachedKey0).toBeDefined();
    putCachedHighlight("key-overflow", tokensFor(99));
    expect(getCachedHighlight("key-1")).toBeUndefined();
    expect(getCachedHighlight("key-0")).toBe(cachedKey0);
    expect(getCachedHighlight("key-overflow")).toBeDefined();

    // 再命中 key-2，随后写入新键应淘汰 key-3（保留 key-2）
    expect(getCachedHighlight("key-2")).toBeDefined();
    putCachedHighlight("key-overflow-2", tokensFor(100));
    expect(getCachedHighlight("key-3")).toBeUndefined();
    expect(getCachedHighlight("key-2")).toBeDefined();
    expect(getCachedHighlight("key-overflow")).toBeDefined();
    expect(getCachedHighlight("key-overflow-2")).toBeDefined();
  });

  it("懒高亮分支已撤下：无 DIFF_HIGHLIGHT_LIMIT / 空 token 补齐 / 过期注释残留", async () => {
    const src = await import("node:fs").then((fs) => fs.promises.readFile(new URL("./FileChangeCard.tsx", import.meta.url), "utf8"));
    expect(src).not.toContain("DIFF_HIGHLIGHT_LIMIT");
    expect(src).not.toContain("HIGHLIGHT_LIMIT 行");
    expect(src).not.toContain("大 diff 懒高亮——");
    expect(src).not.toContain("Array.from({ length:");
  });
});

// KB search() 重排链最小单测（审查 P1-3）：重排顺序 / reranker 异常回退 / null 保持原序
// 通过注入 manifest + request stub 驱动真实 search() 代码路径。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

vi.mock("../rag/reranker", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../rag/reranker")>();
  return {
    ...mod,
    getReranker: vi.fn(() => rerankerState.provider),
  };
});

import { KnowledgeBaseService } from "./knowledge-base-service";
import { getReranker } from "../rag/reranker";

let root: string;
let service: KnowledgeBaseService;

const rerankerState: { provider: { rerank: (q: string, docs: string[]) => Promise<Array<{ text: string; score: number }>> } | null } = { provider: null };

function writeSource(rel: string, content: string): string {
  const full = path.join(root, "src", rel);
  fsSync.mkdirSync(path.dirname(full), { recursive: true });
  fsSync.writeFileSync(full, content, "utf8");
  return full;
}

beforeAll(() => {
  root = fsSync.mkdtempSync(path.join(os.tmpdir(), "kb-rerank-test-"));
  service = new KnowledgeBaseService(root);
  (service as unknown as { request: (op: string, payload: unknown) => Promise<unknown> }).request = async (op: string) => {
    if (op !== "search") return [];
    return [
      { id: "c1-doc-b", collectionId: "col1", path: path.join(root, "src", "b.txt"), name: "b", contentHash: createHash("sha256").update(fsSync.readFileSync(path.join(root, "src", "b.txt"))).digest("hex") },
      { id: "c1-doc-a", collectionId: "col1", path: path.join(root, "src", "a.txt"), name: "a", contentHash: createHash("sha256").update(fsSync.readFileSync(path.join(root, "src", "a.txt"))).digest("hex") },
    ];
  };
  (service as unknown as { manifest: unknown }).manifest = {
    version: 1,
    enabled: true,
    collections: [{ id: "col1", name: "测试集", enabled: true, paths: [{ kind: "folder", path: path.join(root, "src") }] }],
  };
  writeSource("a.txt", "机器学习基础内容 alpha 检索词出现在这里\n第二行 filler\n");
  writeSource("b.txt", "与检索词无关的占位内容\n第二行 filler\n");
});

afterAll(() => {
  fsSync.rmSync(root, { recursive: true, force: true });
});

describe("knowledge-base search 重排链（审查修复回归）", () => {
  it("reranker 抛异常：回退 worker 原序且不抛错", async () => {
    rerankerState.provider = {
      rerank: async () => { throw new Error("sidecar down"); },
    };
    const hits = await service.search("检索词");
    expect(hits.length).toBe(2);
    expect(hits[0].name).toBe("b");
  });

  it("reranker 为 null（未装/非 vector 档位）：保持原序", async () => {
    rerankerState.provider = null;
    const hits = await service.search("检索词");
    expect(hits[0].name).toBe("b");
    expect(hits.length).toBe(2);
  });

  it("送 reranker 的是命中窗口（≤800 字符）而非整文件", async () => {
    const seen: string[][] = [];
    rerankerState.provider = { rerank: async (_q, docs) => { seen.push(docs); return docs.map((text, i) => ({ text, score: -i })); } };
    await service.search("检索词");
    expect(seen.length).toBe(1);
    for (const doc of seen[0]) expect(doc.length).toBeLessThanOrEqual(800);
  });
});

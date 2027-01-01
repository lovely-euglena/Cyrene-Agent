import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aggregateQuota,
  cleanupDeepSeekFiles,
  createDeepSeekFile,
  isDeepSeekApiBase,
  listDeepSeekFiles,
  parseDataUrlImage,
  prepareDeepSeekFileImages,
  runDeepSeekQuotaMaintenance,
} from "./deepseek-files";
import { configureDeepSeekFileReferenceStore } from "./deepseek-file-refs";

/** mock fetch：按 pathname/方法路由；handler 缺失 = 404。DELETE 支持失败/抛错。 */
function mockFetch(handlers: {
  upload?: (form: FormData) => Record<string, unknown>;
  list?: () => { data: Array<Record<string, unknown>>; has_more?: boolean } | Promise<{ data: Array<Record<string, unknown>>; has_more?: boolean }>;
  delete?: (id: string) => boolean | "throw";
}) {
  const calls = { list: 0, upload: 0, delete: [] as string[] };
  const fetchImpl = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const pathName = new URL(url).pathname;
    const notFound = { ok: false, status: 404, json: async () => ({}), text: async () => "not found" } as unknown as Response;
    if (pathName === "/files" && method === "POST") {
      calls.upload += 1;
      if (!handlers.upload) return notFound;
      const body = handlers.upload(init?.body as FormData);
      return { ok: true, status: 200, json: async () => body, text: async () => "" } as unknown as Response;
    }
    if (pathName === "/files" && method === "GET") {
      calls.list += 1;
      if (!handlers.list) return notFound;
      const payload = await handlers.list();
      return { ok: true, status: 200, json: async () => payload, text: async () => "" } as unknown as Response;
    }
    if (pathName.startsWith("/files/") && method === "DELETE") {
      const id = decodeURIComponent(pathName.slice("/files/".length));
      calls.delete.push(id);
      if (!handlers.delete) return notFound;
      const outcome = handlers.delete(id);
      if (outcome === "throw") throw new Error("network down");
      return {
        ok: outcome,
        status: outcome ? 200 : 500,
        json: async () => ({}),
        text: async () => (outcome ? "" : "delete failed"),
      } as unknown as Response;
    }
    return notFound;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const PNG_1MB = "data:image/png;base64," + Buffer.alloc(1024 * 1024, 7).toString("base64");
const PNG_30MB = "data:image/png;base64," + Buffer.alloc(30 * 1024 * 1024, 7).toString("base64");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isDeepSeekApiBase", () => {
  it("仅官方 HTTPS 域名命中，自建中转/代理/子串伪装不命中", () => {
    expect(isDeepSeekApiBase("https://api.deepseek.com")).toBe(true);
    expect(isDeepSeekApiBase("https://api.deepseek.com/v1")).toBe(true);
    expect(isDeepSeekApiBase("https://api.deepseek.com/anthropic")).toBe(true);
    expect(isDeepSeekApiBase("https://deepseek.com")).toBe(true);
    expect(isDeepSeekApiBase("http://api.deepseek.com")).toBe(false);
    expect(isDeepSeekApiBase("https://example.com/v1")).toBe(false);
    expect(isDeepSeekApiBase("https://api.deepseek.com.evil.io")).toBe(false);
    expect(isDeepSeekApiBase("https://evil.io/api.deepseek.com")).toBe(false);
  });
});

describe("parseDataUrlImage", () => {
  it("解析支持 mime；非图片/非法 base64 拒绝", () => {
    expect(parseDataUrlImage(PNG_1MB)?.mime).toBe("image/png");
    expect(parseDataUrlImage("data:text/plain;base64,aGk=")).toBeUndefined();
    expect(parseDataUrlImage("https://example.com/a.png")).toBeUndefined();
    expect(parseDataUrlImage("data:image/png;base64,!!!")).toBeUndefined();
  });
});

describe("createDeepSeekFile", () => {
  it("multipart 带 purpose=user_data；默认不附 expires_after（#207 决议：对话图片永久）", async () => {
    let captured: FormData | undefined;
    const { fetchImpl } = mockFetch({ upload: (form) => { captured = form; return { id: "file-api-abc" }; } });
    const id = await createDeepSeekFile("https://api.deepseek.com", "sk", Buffer.alloc(10), "a.png", undefined, fetchImpl);
    expect(id).toBe("file-api-abc");
    expect(captured?.get("purpose")).toBe("user_data");
    expect(captured?.get("expires_after[anchor]")).toBeNull();
    expect(captured?.get("expires_after[seconds]")).toBeNull();
  });

  it("显式传 expiresSeconds 时附加 expires_after（临时图场景）", async () => {
    let captured: FormData | undefined;
    const { fetchImpl } = mockFetch({ upload: (form) => { captured = form; return { id: "file-api-tmp" }; } });
    await createDeepSeekFile("https://api.deepseek.com", "sk", Buffer.alloc(10), "a.png", 3600, fetchImpl);
    expect(captured?.get("expires_after[anchor]")).toBe("created_at");
    expect(captured?.get("expires_after[seconds]")).toBe("3600");
  });

  it("Anthropic transport 的 /anthropic baseUrl 规范到站点 origin 的 /files", async () => {
    const { fetchImpl, calls } = mockFetch({ upload: () => ({ id: "file-api-anth" }) });
    const id = await createDeepSeekFile("https://api.deepseek.com/anthropic", "sk", Buffer.alloc(10), "a.png", undefined, fetchImpl);
    expect(id).toBe("file-api-anth");
    expect(calls.upload).toBe(1);
  });

  it("HTTP 失败抛错（供上层回退）", async () => {
    const { fetchImpl } = mockFetch({});
    await expect(createDeepSeekFile("https://api.deepseek.com", "sk", Buffer.alloc(10), "a.png", 3600, fetchImpl))
      .rejects.toThrow(/HTTP 404/);
  });
});

describe("listDeepSeekFiles / aggregateQuota", () => {
  it("分页聚合（has_more 推进）", async () => {
    const pages: Array<Array<Record<string, unknown>>> = [
      [{ id: "f1", filename: "a.png", bytes: 10 }],
      [{ id: "f2", filename: "b.png", bytes: 20 }],
    ];
    let page = 0;
    const fetchImpl = vi.fn(async () => {
      const current = pages[Math.min(page, pages.length - 1)];
      page += 1;
      return {
        ok: true, status: 200,
        json: async () => ({ data: current, has_more: page < pages.length }),
        text: async () => "",
      } as unknown as Response;
    });
    const files = await listDeepSeekFiles("https://api.deepseek.com", "sk", fetchImpl as unknown as typeof fetch);
    expect(files.map((f) => f.id)).toEqual(["f1", "f2"]);
    const quota = aggregateQuota(files);
    expect(quota.count).toBe(2);
    expect(quota.totalBytes).toBe(30);
    expect(quota.quotaCount).toBe(10000);
  });
});

describe("prepareDeepSeekFileImages", () => {
  const request = (urls: string[]) => ({
    messages: [{ role: "user", content: urls.map((u) => ({ type: "image_url", image_url: { url: u } })) }],
  });

  it("非 DS 通道不做任何转换", async () => {
    const { fetchImpl } = mockFetch({});
    const result = await prepareDeepSeekFileImages(request([PNG_30MB]) as never, "https://example.com", "sk", fetchImpl);
    expect(result.uploaded).toBe(0);
    expect(result.request).toBeUndefined();
  });

  it("小图不转（阈值 24 MiB）", async () => {
    const { fetchImpl } = mockFetch({ upload: () => ({ id: "file-api-x" }) });
    const result = await prepareDeepSeekFileImages(request([PNG_1MB]) as never, "https://api.deepseek.com", "sk", fetchImpl);
    expect(result.uploaded).toBe(0);
    expect(result.request).toBeUndefined();
  });

  it("大图上传 → file 块替换；同图二发去重复用；登记表记录 file 与 session 引用", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-ds-refs-"));
    configureDeepSeekFileReferenceStore(root);
    const stored = new Map<string, string>();
    const { fetchImpl } = mockFetch({
      upload: (form) => {
        const file = form.get("file") as File;
        const id = "file-api-" + (stored.size + 1);
        stored.set(file.name, id);
        return { id };
      },
      list: () => ({ data: [...stored.entries()].map(([name, id]) => ({ id, filename: name, bytes: 1, created_at: 1 })) }),
    });
    const req = request([PNG_30MB]) as never;
    const first = await prepareDeepSeekFileImages(req, "https://api.deepseek.com", "sk", fetchImpl, undefined, { sessionId: "session-1" });
    expect(first.uploaded).toBe(1);
    expect(first.reused).toBe(0);
    const firstBlock = (first.request?.messages?.[0] as { content: Array<Record<string, unknown>> }).content[0];
    expect(firstBlock).toEqual({ type: "file", file_id: "file-api-1" });

    const registry = JSON.parse(fs.readFileSync(path.join(root, "deepseek-file-references.json"), "utf8")) as {
      files: Record<string, { filename: string; hash: string }>;
      sessions: Record<string, { fileIds: string[] }>;
    };
    expect(registry.files["file-api-1"]?.hash).toMatch(/^[a-f0-9]{16}$/);
    expect(registry.sessions["session-1"]?.fileIds).toEqual(["file-api-1"]);

    const second = await prepareDeepSeekFileImages(req, "https://api.deepseek.com", "sk", fetchImpl, undefined, { sessionId: "session-1" });
    expect(second.uploaded).toBe(0);
    expect(second.reused).toBe(1);
    const secondBlock = (second.request?.messages?.[0] as { content: Array<Record<string, unknown>> }).content[0];
    expect(secondBlock.file_id).toBe("file-api-1");
  });

  it("上传失败逐块回退 base64 原样保留", async () => {
    const { fetchImpl } = mockFetch({ upload: () => { throw new Error("boom"); } });
    const result = await prepareDeepSeekFileImages(request([PNG_30MB]) as never, "https://api.deepseek.com", "sk", fetchImpl);
    expect(result.fallback).toBe(1);
    expect(result.request).toBeUndefined();
  });

  it("混合块（text + 小图 + 大图）：仅大图被替换", async () => {
    const { fetchImpl } = mockFetch({ upload: () => ({ id: "file-api-big" }) });
    const messages = [{
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: PNG_1MB } },
        { type: "image_url", image_url: { url: PNG_30MB } },
      ],
    }];
    const result = await prepareDeepSeekFileImages({ messages } as never, "https://api.deepseek.com", "sk", fetchImpl);
    const content = (result.request?.messages?.[0] as { content: Array<Record<string, unknown>> }).content;
    expect(content[0].type).toBe("text");
    expect(content[1].type).toBe("image_url");
    expect(content[2]).toEqual({ type: "file", file_id: "file-api-big" });
  });

  it("水位维护后台执行：列表查询挂起时请求预处理仍立即返回", async () => {
    let resolveMaintenanceList: ((value: { data: Array<Record<string, unknown>>; has_more?: boolean }) => void) | undefined;
    let listCalls = 0;
    const fetchImpl = vi.fn(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/files") && method === "POST") {
        return { ok: true, status: 200, json: async () => ({ id: "file-api-bg" }), text: async () => "" } as unknown as Response;
      }
      if (url.includes("/files") && method === "GET") {
        listCalls += 1;
        if (listCalls === 1) {
          return { ok: true, status: 200, json: async () => ({ data: [] }), text: async () => "" } as unknown as Response;
        }
        const data = await new Promise<{ data: Array<Record<string, unknown>> }>((resolve) => {
          resolveMaintenanceList = resolve;
        });
        return { ok: true, status: 200, json: async () => data, text: async () => "" } as unknown as Response;
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as unknown as typeof fetch;

    const result = await prepareDeepSeekFileImages(request([PNG_30MB]) as never, "https://api.deepseek.com", "sk-bg-test", fetchImpl);
    expect(result.uploaded).toBe(1);
    expect(listCalls).toBeGreaterThanOrEqual(2);
    resolveMaintenanceList?.({ data: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("cleanupDeepSeekFiles", () => {
  const file = (id: string, created_at: number | undefined, bytes = 1) => ({
    id, filename: `${id}.png`, bytes, ...(created_at !== undefined ? { created_at } : {}),
  });

  it("水位低于触发阈值直接返回，不发起 DELETE", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f1", 1), file("f2", 2)] }),
      delete: () => true,
    });
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-low", {
      triggerUsage: 0.9,
      targetUsage: 0.85,
      fetchImpl,
    });
    expect(result.deleted).toBe(0);
    expect(calls.delete).toEqual([]);
  });

  it("按 created_at 升序删除最旧文件，缺失 created_at 置后，直到达到目标", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({
        data: [file("f-oldest", 100), file("f-mid", 200), file("f-new", 300), file("f-none", undefined)],
      }),
      delete: () => true,
    });
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-order", {
      triggerUsage: 0.00035, // 4/10000 = 0.0004 > trigger
      targetUsage: 0.0001, // 停到剩余 1 个
      fetchImpl,
    });
    expect(result.deleted).toBe(3);
    expect(calls.delete).toEqual(["f-oldest", "f-mid", "f-new"]);
    expect(result.countUsage).toBeCloseTo(0.0001, 6);
  });

  it("受保护 file_id 跳过不删", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f-protected", 100), file("f-2", 200), file("f-3", 300)] }),
      delete: () => true,
    });
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-protected", {
      protectedIds: new Set(["f-protected"]),
      triggerUsage: 0.00025,
      targetUsage: 0.0001,
      fetchImpl,
    });
    expect(result.deleted).toBe(2);
    expect(calls.delete).toEqual(["f-2", "f-3"]);
    expect(result.countUsage).toBeCloseTo(0.0001, 6);
  });

  it("删除失败保留在水位基数中，不低估水位提前停删", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f1", 100, 1024), file("f2", 200, 2048), file("f3", 300, 4096)] }),
      delete: (id) => id !== "f1",
    });
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-fail", {
      triggerUsage: 0.00025,
      targetUsage: 0.00005,
      fetchImpl,
    });
    expect(calls.delete).toEqual(["f1", "f2", "f3"]);
    expect(result.deleted).toBe(2);
    expect(result.failed).toBe(1);
    // 失败文件 f1 仍在服务端占配额：最终计数水位按 1 个文件计（非 0）
    expect(result.countUsage).toBeCloseTo(0.0001, 6);
    expect(result.reachedTarget).toBe(false);
  });

  it("删除抛错按失败处理继续清理后续文件", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f1", 100), file("f2", 200), file("f3", 300)] }),
      delete: (id) => (id === "f1" ? "throw" : true),
    });
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-throw", {
      triggerUsage: 0.00025,
      targetUsage: 0.00005,
      fetchImpl,
    });
    expect(calls.delete).toEqual(["f1", "f2", "f3"]);
    expect(result.deleted).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.reachedTarget).toBe(false);
  });

  it("引用索引 fail-closed：读取抛错时中止清理，不发起任何请求", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f1", 100)] }),
      delete: () => true,
    });
    await expect(cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-index-fail", {
      triggerUsage: 0,
      targetUsage: 0,
      referenceIndex: async () => { throw new Error("index broken"); },
      fetchImpl,
    })).rejects.toThrow("index broken");
    expect(calls.list).toBe(0);
    expect(calls.delete).toEqual([]);
  });

  it("删除前二次校验引用索引：首次为空、二次命中时跳过对应文件", async () => {
    let resolveCalls = 0;
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f-oldest-now-referenced", 100), file("f-2", 200), file("f-3", 300)] }),
      delete: () => true,
    });
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-revalidate", {
      triggerUsage: 0.00025,
      targetUsage: 0.0001,
      referenceIndex: async () => {
        resolveCalls += 1;
        return resolveCalls >= 2 ? new Set(["f-oldest-now-referenced"]) : new Set<string>();
      },
      fetchImpl,
    });
    expect(resolveCalls).toBeGreaterThanOrEqual(2);
    expect(calls.delete).toEqual(["f-2", "f-3"]);
    expect(result.deleted).toBe(2);
  });

  it("force 手动清理：恰好位于目标水位时仍严格降到目标以下，且跳过触发阈值", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [file("f1", 100), file("f2", 200), file("f3", 300)] }),
      delete: () => true,
    });
    // 3 个文件 = 0.0003；force + target 0.0003 应删除 1 个直到 0.0002 < 0.0003
    const result = await cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-force", {
      force: true,
      triggerUsage: 0.9,
      targetUsage: 0.0003,
      fetchImpl,
    });
    expect(result.deleted).toBe(1);
    expect(calls.delete).toEqual(["f1"]);
    expect(result.reachedTarget).toBe(true);
  });

  it("并发清理单飞：同账号重复调用复用同一结果", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => new Promise((resolve) => setTimeout(() => resolve({ data: [file("f1", 100)] }), 10)),
      delete: () => true,
    });
    const [a, b] = await Promise.all([
      cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-singleflight", { triggerUsage: 0, targetUsage: 0, fetchImpl }),
      cleanupDeepSeekFiles("https://api.deepseek.com", "sk-cleanup-singleflight", { triggerUsage: 0, targetUsage: 0, fetchImpl }),
    ]);
    expect(a).toEqual(b);
    expect(calls.list).toBe(1);
    expect(calls.delete).toEqual(["f1"]);
  });
});

describe("runDeepSeekQuotaMaintenance", () => {
  const hugeFile = { id: "file-api-huge", filename: "huge.png", bytes: 24 * 1024 * 1024 * 1024, created_at: 1 };

  it("总开关关闭时只预警不删除（即使水位超 90%）", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [hugeFile] }),
      delete: () => true,
    });
    await runDeepSeekQuotaMaintenance("https://api.deepseek.com", "sk-maint-off", {
      fetchImpl,
      policy: { autoCleanup: false, warnThreshold: 0.8, cleanupThreshold: 0.9 },
      referenceIndex: async () => new Set(),
    });
    expect(calls.list).toBe(1);
    expect(calls.delete).toEqual([]);
  });

  it("总开关开启且水位超阈值时触发清理，按策略阈值执行", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [hugeFile] }),
      delete: () => true,
    });
    await runDeepSeekQuotaMaintenance("https://api.deepseek.com", "sk-maint-on", {
      fetchImpl,
      policy: { autoCleanup: true, warnThreshold: 0.8, cleanupThreshold: 0.9 },
      referenceIndex: async () => new Set(),
    });
    expect(calls.list).toBe(2);
    expect(calls.delete).toEqual(["file-api-huge"]);
  });

  it("总开关开启但自定义清理阈值更高（99%）时 96% 水位不触发清理", async () => {
    const { fetchImpl, calls } = mockFetch({
      list: () => ({ data: [hugeFile] }),
      delete: () => true,
    });
    await runDeepSeekQuotaMaintenance("https://api.deepseek.com", "sk-maint-threshold", {
      fetchImpl,
      policy: { autoCleanup: true, warnThreshold: 0.8, cleanupThreshold: 0.99 },
      referenceIndex: async () => new Set(),
    });
    expect(calls.delete).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { ContextRefRegistry } from "./context-ref-registry";

const payload = { provider: "netease", trackId: "255667" };

describe("ContextRefRegistry", () => {
  it("resolves a Runtime-issued opaque ref only in its conversation", () => {
    const refs = new ContextRefRegistry({ now: () => 100 });
    const ref = refs.issue({
      conversationId: "c1",
      domain: "music",
      kind: "candidate",
      expiresAt: 200,
      value: payload,
    });

    expect(ref).toMatch(/^ctx_/);
    expect(ref).not.toContain("255667");
    expect(() => refs.resolve(ref, "c2")).toThrow(/conversation/i);
    expect(refs.resolve(ref, "c1")).toEqual(payload);
  });

  it("rejects expired and invented refs", () => {
    let now = 100;
    const refs = new ContextRefRegistry({ now: () => now });
    const ref = refs.issue({
      conversationId: "c1",
      domain: "music",
      kind: "candidate",
      expiresAt: 110,
      value: payload,
    });

    now = 111;
    expect(() => refs.resolve(ref, "c1")).toThrow("E_CONTEXT_REF_EXPIRED");
    expect(() => refs.resolve("ctx_invented", "c1")).toThrow("E_CONTEXT_REF_NOT_FOUND");
  });

  it("caps references per conversation without evicting another conversation", () => {
    let sequence = 0;
    const refs = new ContextRefRegistry({
      now: () => 100,
      maxRefsPerConversation: 2,
      createId: () => `ctx_${++sequence}`,
    });
    const other = refs.issue({ conversationId: "c2", domain: "music", kind: "candidate", expiresAt: 200, value: "other" });
    const first = refs.issue({ conversationId: "c1", domain: "music", kind: "candidate", expiresAt: 200, value: "first" });
    refs.issue({ conversationId: "c1", domain: "music", kind: "candidate", expiresAt: 200, value: "second" });
    refs.issue({ conversationId: "c1", domain: "music", kind: "candidate", expiresAt: 200, value: "third" });

    expect(() => refs.resolve(first, "c1")).toThrow("E_CONTEXT_REF_NOT_FOUND");
    expect(refs.resolve(other, "c2")).toBe("other");
  });

  it("clears one conversation or the whole registry", () => {
    const refs = new ContextRefRegistry({ now: () => 100 });
    const c1 = refs.issue({ conversationId: "c1", domain: "music", kind: "candidate", expiresAt: 200, value: 1 });
    const c2 = refs.issue({ conversationId: "c2", domain: "music", kind: "candidate", expiresAt: 200, value: 2 });

    refs.clear("c1");
    expect(() => refs.resolve(c1, "c1")).toThrow("E_CONTEXT_REF_NOT_FOUND");
    expect(refs.resolve(c2, "c2")).toBe(2);
    refs.clear();
    expect(() => refs.resolve(c2, "c2")).toThrow("E_CONTEXT_REF_NOT_FOUND");
  });

  it("resolves with matching expectedKind", () => {
    const refs = new ContextRefRegistry({ now: () => 100 });
    const ref = refs.issue({ conversationId: "c1", domain: "music", kind: "candidate", expiresAt: 200, value: payload });

    expect(refs.resolve(ref, "c1", "candidate")).toEqual(payload);
  });

  it("rejects mismatched expectedKind", () => {
    const refs = new ContextRefRegistry({ now: () => 100 });
    const candidateRef = refs.issue({ conversationId: "c1", domain: "music", kind: "candidate", expiresAt: 200, value: payload });
    const setRef = refs.issue({ conversationId: "c1", domain: "music", kind: "selection_set", expiresAt: 200, value: { setId: "s1" } });

    // candidate ref 不能用 selection_set 的 kind 去 resolve
    expect(() => refs.resolve(candidateRef, "c1", "selection_set")).toThrow("E_CONTEXT_REF_KIND_MISMATCH");
    // selection_set ref 不能用 candidate 的 kind 去 resolve
    expect(() => refs.resolve(setRef, "c1", "candidate")).toThrow("E_CONTEXT_REF_KIND_MISMATCH");
    // 不传 expectedKind 时两种都能 resolve
    expect(refs.resolve(candidateRef, "c1")).toEqual(payload);
    expect(refs.resolve(setRef, "c1")).toEqual({ setId: "s1" });
  });

  it("resolve 成功即消费引用，避免大图 base64 长期驻留", () => {
    const refs = new ContextRefRegistry({ now: () => 100 });
    const ref = refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      runId: "run-1",
      value: { dataUrl: "data:image/png;base64,QUJD" },
    });
    expect(refs.resolve(ref, "c1", "image")).toEqual({ dataUrl: "data:image/png;base64,QUJD" });
    expect(() => refs.resolve(ref, "c1", "image")).toThrow("E_CONTEXT_REF_NOT_FOUND");
  });

  it("新增引用时全局清扫其他会话的过期条目", () => {
    let now = 100;
    const refs = new ContextRefRegistry({ now: () => now });
    const stale = refs.issue({
      conversationId: "c-old",
      domain: "tool-image",
      kind: "image",
      expiresAt: 110,
      value: { dataUrl: "data:image/png;base64,AAAA" },
    });
    now = 200;
    refs.issue({
      conversationId: "c-new",
      domain: "music",
      kind: "candidate",
      expiresAt: 300,
      value: payload,
    });
    expect(() => refs.resolve(stale, "c-old")).toThrow("E_CONTEXT_REF_NOT_FOUND");
  });

  it("字节上限：单会话淘汰最旧条目，不误伤其他会话；超限值拒绝", () => {
    const refs = new ContextRefRegistry({
      now: () => 100,
      maxBytesPerConversation: 30,
      maxBytesTotal: 100,
    });
    const other = refs.issue({
      conversationId: "c2",
      domain: "music",
      kind: "candidate",
      expiresAt: 200,
      value: "other",
    });
    const first = refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "aaaaaaaaaa",
    });
    refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "bbbbbbbbbb",
    });
    expect(refs.resolve(other, "c2")).toBe("other");
    // first 是旧条目：其值 JSON 为 12 字节，second 12 字节总和 24 未超 30，但再加一条会淘汰最旧
    refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "cccccccccc",
    });
    expect(() => refs.resolve(first, "c1")).toThrow("E_CONTEXT_REF_NOT_FOUND");
    expect(() => refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "x".repeat(100),
    })).toThrow("E_CONTEXT_REF_TOO_LARGE");
  });

  it("全进程字节上限触发跨会话淘汰，且超限值给出人话错误", () => {
    const refs = new ContextRefRegistry({
      now: () => 100,
      maxBytesPerConversation: 1000,
      maxBytesTotal: 20,
    });
    const first = refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "aaaaaaaaaa", // JSON 12 字节
    });
    const second = refs.issue({
      conversationId: "c2",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "bbbbbbbbbb", // JSON 12 字节：总 24 > 20，应淘汰最旧的 c1
    });
    expect(() => refs.resolve(first, "c1")).toThrow("E_CONTEXT_REF_NOT_FOUND");
    expect(refs.resolve(second, "c2")).toBe("bbbbbbbbbb");
    expect(() => refs.issue({
      conversationId: "c3",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "x".repeat(40),
    })).toThrow(/容量上限.*E_CONTEXT_REF_TOO_LARGE/);
  });

  it("clear 重置全进程字节计数：清理后新条目不会被旧计数提前淘汰", () => {
    const refs = new ContextRefRegistry({
      now: () => 100,
      maxBytesPerConversation: 100,
      maxBytesTotal: 20,
    });
    refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "aaaaaaaaaa", // 12 字节
    });
    refs.clear();
    const kept = refs.issue({
      conversationId: "c2",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      value: "bbbbbbbbbb", // 12 字节，重置后 total=12
    });
    const added = refs.issue({
      conversationId: "c3",
      domain: "music",
      kind: "candidate",
      expiresAt: 200,
      value: "cc", // 4 字节，12+4=16 ≤ 20，不应触发淘汰
    });
    expect(refs.resolve(kept, "c2")).toBe("bbbbbbbbbb");
    expect(refs.resolve(added, "c3")).toBe("cc");
  });

  it("clearRun 只清理指定 run 的引用，父子 run 共用会话时互不误伤", () => {
    const refs = new ContextRefRegistry({ now: () => 100 });
    const child = refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      runId: "child-run",
      value: "child",
    });
    const parent = refs.issue({
      conversationId: "c1",
      domain: "tool-image",
      kind: "image",
      expiresAt: 200,
      runId: "parent-run",
      value: "parent",
    });
    refs.clearRun("child-run");
    expect(() => refs.resolve(child, "c1")).toThrow("E_CONTEXT_REF_NOT_FOUND");
    expect(refs.resolve(parent, "c1")).toBe("parent");
  });
});

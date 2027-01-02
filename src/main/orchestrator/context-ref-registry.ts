import { randomUUID } from "crypto";

interface ContextRefEntry<T = unknown> {
  contextRef: string;
  conversationId: string;
  domain: string;
  kind: string;
  expiresAt: number;
  runId?: string;
  bytes: number;
  value: T;
}

interface ContextRefRegistryOptions {
  now?: () => number;
  maxRefsPerConversation?: number;
  /** 每会话引用值的总字节上限（默认 64MB，避免大图 base64 无限堆积）。 */
  maxBytesPerConversation?: number;
  /** 全进程引用值的总字节上限（默认 128MB）。 */
  maxBytesTotal?: number;
  createId?: () => string;
}

const DEFAULT_MAX_BYTES_PER_CONVERSATION = 64 * 1024 * 1024;
const DEFAULT_MAX_BYTES_TOTAL = 128 * 1024 * 1024;

function valueBytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 0 : Buffer.byteLength(encoded, "utf8");
  } catch {
    return Buffer.byteLength(String(value ?? ""), "utf8");
  }
}

export class ContextRefRegistry {
  private readonly entries = new Map<string, ContextRefEntry>();
  private readonly now: () => number;
  private readonly maxRefs: number;
  private readonly maxBytesPerConversation: number;
  private readonly maxBytesTotal: number;
  private readonly createId: () => string;
  private totalBytes = 0;

  constructor(options: ContextRefRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxRefs = Math.max(1, options.maxRefsPerConversation ?? 600);
    this.maxBytesPerConversation = Math.max(
      1,
      options.maxBytesPerConversation ?? DEFAULT_MAX_BYTES_PER_CONVERSATION,
    );
    this.maxBytesTotal = Math.max(1, options.maxBytesTotal ?? DEFAULT_MAX_BYTES_TOTAL);
    this.createId = options.createId ?? (() => `ctx_${randomUUID()}`);
  }

  issue<T>(input: {
    conversationId: string;
    domain: string;
    kind: string;
    expiresAt: number;
    runId?: string;
    value: T;
  }): string {
    // 全局过期清扫：不能只扫当前会话，否则其他会话的过期大图会长期驻留。
    this.sweepExpired();
    const bytes = valueBytes(input.value);
    if (bytes > this.maxBytesPerConversation || bytes > this.maxBytesTotal) {
      throw new Error(
        `图片或引用数据过大（约 ${bytes} 字节），超过容量上限（单会话 ${this.maxBytesPerConversation} / 全局 ${this.maxBytesTotal} 字节）；` +
        "请缩小图片或清理不再使用的引用（E_CONTEXT_REF_TOO_LARGE）。",
      );
    }

    // 先保证单会话计数/字节不超限（只淘汰本会话最旧条目）。
    let conversationRefs = 0;
    let conversationBytes = 0;
    for (const entry of this.entries.values()) {
      if (entry.conversationId !== input.conversationId) continue;
      conversationRefs += 1;
      conversationBytes += entry.bytes;
    }
    let evictedForConversation = 0;
    for (const [contextRef, entry] of [...this.entries]) {
      if (conversationRefs < this.maxRefs && conversationBytes + bytes <= this.maxBytesPerConversation) break;
      if (entry.conversationId !== input.conversationId) continue;
      conversationRefs -= 1;
      conversationBytes -= entry.bytes;
      this.deleteEntry(contextRef);
      evictedForConversation += 1;
    }
    if (evictedForConversation > 0) {
      console.warn(
        `[ContextRefRegistry] 会话 ${input.conversationId} 超出容量上限，已淘汰 ${evictedForConversation} 条最旧引用`,
      );
    }
    // 再保证全进程字节上限（Map 插入顺序即最旧优先，可跨会话淘汰）。
    let evictedGlobal = 0;
    if (this.totalBytes + bytes > this.maxBytesTotal) {
      for (const [contextRef] of [...this.entries]) {
        if (this.totalBytes + bytes <= this.maxBytesTotal) break;
        this.deleteEntry(contextRef);
        evictedGlobal += 1;
      }
    }
    if (evictedGlobal > 0) {
      console.warn(
        `[ContextRefRegistry] 全进程引用超出容量上限（${this.maxBytesTotal} 字节），已跨会话淘汰 ${evictedGlobal} 条最旧引用`,
      );
    }

    let contextRef: string;
    do contextRef = this.createId(); while (this.entries.has(contextRef));
    const entry: ContextRefEntry = {
      contextRef,
      conversationId: input.conversationId,
      domain: input.domain,
      kind: input.kind,
      expiresAt: input.expiresAt,
      ...(input.runId ? { runId: input.runId } : {}),
      bytes,
      value: structuredClone(input.value),
    };
    this.entries.set(contextRef, entry);
    this.totalBytes += bytes;
    return contextRef;
  }

  resolve<T>(contextRef: string, conversationId: string, expectedKind?: string): T {
    const entry = this.entries.get(contextRef);
    if (!entry) throw new Error("E_CONTEXT_REF_NOT_FOUND");
    if (entry.conversationId !== conversationId) {
      throw new Error("E_CONTEXT_REF_CONVERSATION_MISMATCH");
    }
    if (this.now() >= entry.expiresAt) {
      this.deleteEntry(contextRef);
      throw new Error("E_CONTEXT_REF_EXPIRED");
    }
    if (expectedKind && entry.kind !== expectedKind) {
      throw new Error("E_CONTEXT_REF_KIND_MISMATCH");
    }
    const value = structuredClone(entry.value) as T;
    // 引用是一次性投递：成功后立即删除，避免同进程长期持有大图 base64。
    this.deleteEntry(contextRef);
    return value;
  }

  clear(conversationId?: string): void {
    if (conversationId === undefined) {
      this.entries.clear();
      this.totalBytes = 0;
      return;
    }
    for (const [contextRef, entry] of [...this.entries]) {
      if (entry.conversationId === conversationId) this.deleteEntry(contextRef);
    }
  }

  /** 只清理某个 run 签发的引用（子代理与父 run 共用 conversationId 时避免误清）。 */
  clearRun(runId: string): void {
    for (const [contextRef, entry] of [...this.entries]) {
      if (entry.runId === runId) this.deleteEntry(contextRef);
    }
  }

  sweepExpired(): void {
    const now = this.now();
    let removed = 0;
    for (const [contextRef, entry] of [...this.entries]) {
      if (now >= entry.expiresAt) {
        this.deleteEntry(contextRef);
        removed += 1;
      }
    }
    if (removed > 0) {
      console.warn(`[ContextRefRegistry] 已清理 ${removed} 条过期引用`);
    }
  }

  private deleteEntry(contextRef: string): void {
    const entry = this.entries.get(contextRef);
    if (!entry) return;
    this.entries.delete(contextRef);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }
}

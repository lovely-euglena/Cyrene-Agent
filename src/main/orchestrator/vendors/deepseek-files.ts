/**
 * DeepSeek Files API 客户端与图像 files 通道（issue #205 / #207）。
 *
 * 规格来源（官方文档 2026-11-05 核实，api-docs.deepseek.com/guides/files_api.md 与
 * guides/vision.md，存档于 issue 评论）：
 * - POST /files：multipart，purpose 必须为 user_data；单文件 ≤64 MiB，10 分钟内完成
 * - expires_after[anchor]=created_at + expires_after[seconds]（3600-2592000，1h~30d）；
 *   两者都不传则永久有效（#207 13:01 决议：对话图片默认永久，不传 expires_after；
 *   仅工具临时图等显式场景传有限期）
 * - 配额：单用户 25 GiB / 10000 文件（GET /files 聚合水位）
 * - 引用块：{"type": "file", "file_id": "file-api-..."}（chat completions content part；
 *   file_id 引用单图上限 64 MiB，不受 32 MiB base64 内联限制，请求总图 200 MiB）
 * - 注意：Files API 仅收图片（JPEG/PNG/GIF/WebP）——文本大文档无此通道（context caching
 *   才是文本复用的官方路径），#205 原文"大文档上传"按规格修正为"图片 files 通道"
 */
import { createHash } from "node:crypto";
import { debugLog, debugWarn } from "../../agent-log";
import {
  DEFAULT_DS_FILES_POLICY,
  isDeepSeekApiBase,
  resolveDeepSeekFilesBaseUrl,
  resolveDsFilesPolicy,
  type DeepSeekFilesPolicy,
} from "../../../shared/deepseek-files";
import { collectGlobalReferencedFileIds, registerDeepSeekFileReference } from "./deepseek-file-refs";

export { isDeepSeekApiBase, resolveDeepSeekFilesBaseUrl } from "../../../shared/deepseek-files";

// #207 13:01 设计修正：对话图片一旦进入会话历史即永久保护，默认不附 expires_after
// （DS 服务端默认永久）；仅显式临时图场景传有限期。
export const DS_DEFAULT_EXPIRES_SECONDS: number | undefined = undefined;
/** 原始字节超过该阈值的 data URL 图片改走 file_id（32 MiB 内联限制留 8 MiB 余量）。 */
export const DS_FILE_INLINE_THRESHOLD_BYTES = 24 * 1024 * 1024;
const DS_QUOTA_BYTES = 25 * 1024 * 1024 * 1024; // 25 GiB
const DS_QUOTA_COUNT = 10000;
const DS_FILES_TIMEOUT_MS = 30_000;
const DS_UPLOAD_TIMEOUT_MS = 60_000;

export interface DsFileEntry {
  id: string;
  filename: string;
  bytes: number;
  created_at?: number; // Unix 秒（#207 LRU 排序用）
}

export interface DsQuotaUsage {
  count: number;
  totalBytes: number;
  quotaBytes: number;
  quotaCount: number;
  byteUsage: number;
  countUsage: number;
}

const MIME_EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
};

function log(msg: string): void {
  debugLog(`[deepseek-files] ${msg}`);
}

function logWarn(msg: string): void {
  debugWarn(`[deepseek-files] ${msg}`);
}

/** 合并调用方取消信号与单次请求超时（任一触发即 abort）。 */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  timeout.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

function requireFilesBase(baseUrl: string): string {
  const resolved = resolveDeepSeekFilesBaseUrl(baseUrl);
  if (!resolved) throw new Error("DeepSeek Files API 仅支持官方 HTTPS 域名");
  return resolved;
}

function singleFlightKey(baseUrl: string, apiKey: string): string {
  const keyHash = createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
  return `${requireFilesBase(baseUrl)}|${keyHash}`;
}

/** 解析 data URL 图片块 → { mime, bytes }；非 data URL 或非图片返回 undefined。 */
export function parseDataUrlImage(url: string): { mime: string; bytes: Buffer } | undefined {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(url);
  if (!m) return undefined;
  try {
    return { mime: m[1], bytes: Buffer.from(m[2], "base64") };
  } catch {
    return undefined;
  }
}

/**
 * 上传图片到 DS Files API。multipart：file + purpose=user_data；
 * 默认不附 expires_after（对话图片永久有效），显式 expiresSeconds 时附加。
 * 返回 file_id（file-api-...）。
 */
export async function createDeepSeekFile(
  baseUrl: string,
  apiKey: string,
  bytes: Buffer,
  filename: string,
  expiresSeconds: number | undefined = DS_DEFAULT_EXPIRES_SECONDS,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string> {
  const apiBase = requireFilesBase(baseUrl);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)]), filename);
  form.append("purpose", "user_data");
  if (expiresSeconds !== undefined) {
    form.append("expires_after[anchor]", "created_at");
    form.append("expires_after[seconds]", String(Math.min(Math.max(expiresSeconds, 3600), 2592000)));
  }
  const res = await fetchImpl(`${apiBase}/files`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: withTimeout(signal, DS_UPLOAD_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`DeepSeek files upload HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  const id = typeof data.id === "string" ? data.id : undefined;
  if (!id) throw new Error("DeepSeek files upload: response missing id");
  return id;
}

/** 列出 user_data 文件（全量分页聚合；DS 分页 limit 按 100，after 游标推进）。 */
export async function listDeepSeekFiles(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DsFileEntry[]> {
  const apiBase = requireFilesBase(baseUrl);
  const out: DsFileEntry[] = [];
  let after: string | undefined;
  for (let page = 0; page < 200; page += 1) {
    const url = new URL(`${apiBase}/files`);
    url.searchParams.set("purpose", "user_data");
    url.searchParams.set("limit", "100");
    url.searchParams.set("order", "desc");
    if (after) url.searchParams.set("after", after);
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: withTimeout(signal, DS_FILES_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`DeepSeek files list HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as { data?: Array<Record<string, unknown>>; has_more?: boolean };
    const items = Array.isArray(data.data) ? data.data : [];
    for (const it of items) {
      if (typeof it.id === "string" && typeof it.filename === "string") {
        out.push({
          id: it.id, filename: it.filename,
          bytes: typeof it.bytes === "number" ? it.bytes : 0,
          created_at: typeof it.created_at === "number" ? it.created_at : undefined,
        });
      }
    }
    if (!data.has_more || items.length === 0) break;
    after = typeof items[items.length - 1]?.id === "string" ? String(items[items.length - 1].id) : undefined;
    if (!after) break;
  }
  return out;
}

/** 删除文件（单次请求带超时与调用方取消信号）。 */
export async function deleteDeepSeekFile(
  baseUrl: string,
  apiKey: string,
  fileId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<boolean> {
  const apiBase = requireFilesBase(baseUrl);
  const res = await fetchImpl(`${apiBase}/files/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: withTimeout(signal, DS_FILES_TIMEOUT_MS),
  });
  return res.ok;
}

export interface DsCleanupOptions {
  protectedIds?: ReadonlySet<string>;
  targetUsage?: number; // 默认 0.85
  triggerUsage?: number; // 默认 0.9
  /** 手动清理：跳过触发阈值检查，且降到严格低于 targetUsage 才停。 */
  force?: boolean;
  /**
   * 主进程全量会话库引用索引（fail-closed）：清理开始前与删除前二次校验都会调用；
   * 抛错时中止清理（不发起任何后续 DELETE）。
   */
  referenceIndex?: () => Promise<ReadonlySet<string>>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface DsCleanupResult {
  deleted: number;
  failed: number;
  freedBytes: number;
  byteUsage: number;
  countUsage: number;
  reachedTarget: boolean;
}

const cleanupInFlight = new Map<string, Promise<DsCleanupResult>>();
const maintenanceInFlight = new Set<string>();

async function runCleanupDeepSeekFiles(
  baseUrl: string,
  apiKey: string,
  opts: DsCleanupOptions,
): Promise<DsCleanupResult> {
  const {
    protectedIds: staticProtected = new Set<string>(),
    targetUsage = 0.85,
    triggerUsage = 0.9,
    force = false,
    referenceIndex,
    fetchImpl = fetch,
    signal,
  } = opts;
  const apiBase = requireFilesBase(baseUrl);
  const target = Math.max(0, Math.min(1, targetUsage));
  const trigger = Math.max(0, Math.min(1, triggerUsage));

  // 第一次引用校验（fail-closed）：索引读取失败时连带列表都不发起。
  const protectedIds = new Set(staticProtected);
  if (referenceIndex) {
    for (const id of await referenceIndex()) protectedIds.add(id);
  }

  const files = await listDeepSeekFiles(apiBase, apiKey, fetchImpl, signal);
  let count = files.length;
  let totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const usage = () => ({
    byteUsage: totalBytes / DS_QUOTA_BYTES,
    countUsage: count / DS_QUOTA_COUNT,
  });
  const initialUsage = usage();
  if (!force && initialUsage.byteUsage < trigger && initialUsage.countUsage < trigger) {
    return { deleted: 0, failed: 0, freedBytes: 0, ...initialUsage, reachedTarget: true };
  }
  log(`cleanup start: ${(initialUsage.byteUsage * 100).toFixed(1)}% bytes / ${(initialUsage.countUsage * 100).toFixed(1)}% count → target ${(target * 100).toFixed(0)}%${force ? " (manual)" : ""}`);

  // 删除前二次校验：在发起任何 DELETE 前再次读取全量引用索引（失败直接抛出，不删除）。
  if (referenceIndex) {
    for (const id of await referenceIndex()) protectedIds.add(id);
  }

  // 排序缓存：created_at 升序；缺失/非法 created_at 置后（不当作 1970 优先删），id 作为稳定兜底。
  const sorted = [...files].sort((a, b) => {
    const aTime = typeof a.created_at === "number" && Number.isFinite(a.created_at) ? a.created_at : undefined;
    const bTime = typeof b.created_at === "number" && Number.isFinite(b.created_at) ? b.created_at : undefined;
    if (aTime !== undefined && bTime !== undefined && aTime !== bTime) return aTime - bTime;
    if (aTime !== undefined && bTime === undefined) return -1;
    if (aTime === undefined && bTime !== undefined) return 1;
    return a.id.localeCompare(b.id);
  });

  const failedIds = new Set<string>();
  let deleted = 0;
  let failed = 0;
  let freedBytes = 0;
  const targetReached = () => {
    const current = usage();
    return force
      ? current.byteUsage < target && current.countUsage < target
      : current.byteUsage <= target && current.countUsage <= target;
  };

  for (const victim of sorted) {
    if (targetReached()) break;
    if (protectedIds.has(victim.id) || failedIds.has(victim.id)) continue;

    let ok = false;
    try {
      ok = await deleteDeepSeekFile(apiBase, apiKey, victim.id, fetchImpl, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      logWarn(`delete failed (error), skip: ${victim.id} ${victim.filename}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!ok) {
      failed += 1;
      failedIds.add(victim.id);
      if (!signal?.aborted) logWarn(`delete failed, skip: ${victim.id} ${victim.filename}`);
      continue;
    }
    deleted += 1;
    freedBytes += victim.bytes;
    count -= 1;
    totalBytes = Math.max(0, totalBytes - victim.bytes);
    log(`auto-deleted: ${victim.id} ${victim.filename} (${(victim.bytes / 1024).toFixed(0)} KiB) — LRU 水位清理`);
  }

  const finalUsage = usage();
  const reachedTarget = finalUsage.byteUsage <= target && finalUsage.countUsage <= target;
  if (!reachedTarget) {
    const remainingUnprotected = sorted.length - protectedIds.size - failedIds.size;
    logWarn(`cleanup target not reached: ${(finalUsage.byteUsage * 100).toFixed(1)}% / ${(finalUsage.countUsage * 100).toFixed(1)}% (protected=${protectedIds.size}, failed=${failed}, remainingDeletable≈${Math.max(0, remainingUnprotected)})`);
  }
  log(`cleanup done: deleted=${deleted} failed=${failed} freed=${(freedBytes / 1024 / 1024).toFixed(1)} MiB → ${(finalUsage.byteUsage * 100).toFixed(1)}% / ${(finalUsage.countUsage * 100).toFixed(1)}%`);
  return { deleted, failed, freedBytes, ...finalUsage, reachedTarget };
}

/**
 * #207 自动/手动删除（LRU）：水位超阈值时按 created_at 升序删最老文件，直到
 * byte/count 水位降到目标以下或无可删。protectedIds + 全量会话引用索引保护仍在
 * 被引用的 file_id；删除失败文件不再从水位基数移除（避免低估水位提前停删）。
 * 同一账号并发清理单飞复用同一 Promise，避免重复 DELETE。
 */
export async function cleanupDeepSeekFiles(
  baseUrl: string,
  apiKey: string,
  opts: DsCleanupOptions = {},
): Promise<DsCleanupResult> {
  const key = singleFlightKey(baseUrl, apiKey);
  const existing = cleanupInFlight.get(key);
  if (existing) return existing;
  const task = runCleanupDeepSeekFiles(baseUrl, apiKey, opts).finally(() => {
    if (cleanupInFlight.get(key) === task) cleanupInFlight.delete(key);
  });
  cleanupInFlight.set(key, task);
  return task;
}

/** 从 messages 提取 file_id 引用集合（当前请求消息内的显式引用块）。 */
export function collectFileIds(messages?: Array<Record<string, unknown>>): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages ?? []) {
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const fileId = (block as { file_id?: unknown })?.file_id;
      if (typeof fileId === "string") ids.add(fileId);
    }
  }
  return ids;
}

/** 配额水位聚合（#207：已用/25 GiB、x/10000）。 */
export function aggregateQuota(files: DsFileEntry[]): DsQuotaUsage {
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  const count = files.length;
  return {
    count,
    totalBytes,
    quotaBytes: DS_QUOTA_BYTES,
    quotaCount: DS_QUOTA_COUNT,
    byteUsage: totalBytes / DS_QUOTA_BYTES,
    countUsage: count / DS_QUOTA_COUNT,
  };
}

export interface PreparedFilesResult {
  /** 转换发生时返回替换后的请求；无变化返回 undefined（调用方保留原请求）。 */
  request?: { messages?: Array<Record<string, unknown>> };
  uploaded: number;
  reused: number;
  fallback: number;
}

export interface DeepSeekFilesRuntimeOptions {
  /** 当前会话 id（用于引用登记表；缺失时不登记会话关联，仅登记 file 元数据）。 */
  sessionId?: string;
  /** 档案级配额管理策略（总开关 + 预警/清理阈值）。 */
  policy?: DeepSeekFilesPolicy;
  /** 请求取消信号（上传/去重 list 贯通取消）。 */
  signal?: AbortSignal;
}

/**
 * 大图预处理：遍历 messages，DS 通道 + data URL 图片原始字节超阈值 →
 * hash 去重（filename = sha256 前 16 hex + 扩展名，同名复用既有 file_id）→
 * 上传换 {"type":"file","file_id"} 引用块；失败逐块回退 base64 并留痕。
 * 上传/复用后登记引用，并把水位检查 + 自动清理放入后台单飞任务（不阻塞首包）。
 */
export async function prepareDeepSeekFileImages(
  request: { messages?: Array<Record<string, unknown>> },
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  expiresSeconds: number | undefined = DS_DEFAULT_EXPIRES_SECONDS,
  runtime: DeepSeekFilesRuntimeOptions = {},
): Promise<PreparedFilesResult> {
  const apiBase = resolveDeepSeekFilesBaseUrl(baseUrl);
  if (!apiBase) return { uploaded: 0, reused: 0, fallback: 0 };
  const messages = request.messages;
  if (!Array.isArray(messages)) return { uploaded: 0, reused: 0, fallback: 0 };

  const result: PreparedFilesResult = { uploaded: 0, reused: 0, fallback: 0 };
  let touched = false;
  const nextMessages = await Promise.all(messages.map(async (msg) => {
    const content = msg.content;
    if (!Array.isArray(content)) return msg;
    let messageChanged = false;
    const nextContent = await Promise.all(content.map(async (block) => {
      if (!block || typeof block !== "object") return block;
      const b = block as Record<string, unknown>;
      if (b.type !== "image_url") return block;
      const image = b.image_url as { url?: unknown } | undefined;
      const url = typeof image?.url === "string" ? image.url : undefined;
      if (!url) return block;
      const parsed = parseDataUrlImage(url);
      if (!parsed || parsed.bytes.byteLength <= DS_FILE_INLINE_THRESHOLD_BYTES) return block;
      const hash = createHash("sha256").update(parsed.bytes).digest("hex").slice(0, 16);
      const filename = hash + (MIME_EXT[parsed.mime] ?? ".png");
      try {
        // hash 去重：先查远端同名（DS 无按 filename 过滤，分页本地比对；
        // user_data 文件数通常不大；10000 上限场景走水位预警提示清理）。
        // 去重查询失败不阻断上传——跳过去重直接传（比放弃 files 通道好）。
        let fileId: string | undefined;
        try {
          const existing = (await listDeepSeekFiles(apiBase, apiKey, fetchImpl, runtime.signal))
            .find((f) => f.filename === filename);
          if (existing) {
            fileId = existing.id;
            result.reused += 1;
            log(`dedup hit: ${filename} → ${fileId}`);
          }
        } catch (error) {
          if (runtime.signal?.aborted) throw error;
          logWarn(`dedup lookup failed, upload anyway: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!fileId) {
          fileId = await createDeepSeekFile(apiBase, apiKey, parsed.bytes, filename, expiresSeconds, fetchImpl, runtime.signal);
          result.uploaded += 1;
          log(`uploaded: ${filename} (${(parsed.bytes.byteLength / 1024 / 1024).toFixed(1)} MiB) → ${fileId}`);
        }
        registerDeepSeekFileReference({
          sessionId: runtime.sessionId,
          fileId,
          filename,
          hash,
          bytes: parsed.bytes.byteLength,
        });
        messageChanged = true;
        return { type: "file", file_id: fileId };
      } catch (error) {
        if (runtime.signal?.aborted) throw error;
        result.fallback += 1;
        logWarn(`upload FAILED, fallback to inline base64 (${(parsed.bytes.byteLength / 1024 / 1024).toFixed(1)} MiB): ${error instanceof Error ? error.message : String(error)}`);
        return block;
      }
    }));
    if (messageChanged) touched = true;
    return messageChanged ? { ...msg, content: nextContent } : msg;
  }));
  // 水位日志 + 自动清理后台化：不 await、不阻塞对话首包；单飞防重入。
  if (result.uploaded > 0 || result.reused > 0) {
    scheduleDeepSeekQuotaMaintenance(apiBase, apiKey, {
      fetchImpl,
      policy: runtime.policy ?? DEFAULT_DS_FILES_POLICY,
    });
  }
  return touched ? { ...result, request: { ...request, messages: nextMessages } } : result;
}

export interface DeepSeekQuotaMaintenanceOptions {
  fetchImpl?: typeof fetch;
  policy?: DeepSeekFilesPolicy;
  /** 注入引用索引（测试用；缺省走全量会话库主进程索引）。 */
  referenceIndex?: () => Promise<ReadonlySet<string>>;
}

/**
 * 水位检查 + 自动清理（#207）：上传/复用后与启动时调用；后台异步、按账号单飞。
 * 关闭自动清理总开关时只记录水位预警日志，不删除任何文件。
 */
export async function runDeepSeekQuotaMaintenance(
  baseUrl: string,
  apiKey: string,
  opts: DeepSeekQuotaMaintenanceOptions = {},
): Promise<void> {
  const apiBase = requireFilesBase(baseUrl);
  const policy = opts.policy ?? DEFAULT_DS_FILES_POLICY;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const files = await listDeepSeekFiles(apiBase, apiKey, fetchImpl);
  const quota = aggregateQuota(files);
  log(`quota: ${quota.count}/${quota.quotaCount} files, ${(quota.totalBytes / 1024 / 1024 / 1024).toFixed(2)}/${(quota.quotaBytes / 1024 / 1024 / 1024).toFixed(0)} GiB (${(quota.byteUsage * 100).toFixed(1)}%)`);
  const overWarn = quota.byteUsage >= policy.warnThreshold || quota.countUsage >= policy.warnThreshold;
  if (overWarn) {
    logWarn(`WARNING: DS files quota >= ${(policy.warnThreshold * 100).toFixed(0)}%${policy.autoCleanup ? "" : " (auto cleanup disabled)"}`);
  }
  if (!policy.autoCleanup) return;
  const overTrigger = quota.byteUsage >= policy.cleanupThreshold || quota.countUsage >= policy.cleanupThreshold;
  if (!overTrigger) return;
  const targetUsage = Math.min(0.85, Math.max(0.05, policy.cleanupThreshold - 0.05));
  await cleanupDeepSeekFiles(apiBase, apiKey, {
    triggerUsage: policy.cleanupThreshold,
    targetUsage,
    referenceIndex: opts.referenceIndex ?? (() => collectGlobalReferencedFileIds()),
    fetchImpl,
  });
}

/** 触发后台水位维护（不阻塞调用方；同账号单飞，失败仅留日志）。 */
export function scheduleDeepSeekQuotaMaintenance(
  baseUrl: string,
  apiKey: string,
  opts: DeepSeekQuotaMaintenanceOptions = {},
): void {
  let key: string;
  try {
    key = singleFlightKey(baseUrl, apiKey);
  } catch {
    return;
  }
  if (maintenanceInFlight.has(key)) return;
  maintenanceInFlight.add(key);
  void runDeepSeekQuotaMaintenance(baseUrl, apiKey, opts)
    .catch((error) => {
      debugWarn(`[deepseek-files] quota maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      maintenanceInFlight.delete(key);
    });
}

/** 应用启动时水位检查调用点（遍历所有已保存的 DS 官方档案；后台执行）。 */
export function startDeepSeekFilesStartupMaintenance(): void {
  void (async () => {
    try {
      const modelSettings = await import("../../settings/model-settings");
      const settings = modelSettings.loadModelSettings();
      for (const profile of modelSettings.listSavedModelProfiles(settings)) {
        const apiBase = resolveDeepSeekFilesBaseUrl(profile.baseUrl);
        if (!apiBase) continue;
        const resolvedKey = modelSettings.resolveTestConnectionApiKey({
          provider: profile.provider,
          profileId: profile.id,
          baseUrl: profile.baseUrl,
          model: profile.model,
        });
        const apiKey = (resolvedKey || profile.apiKey || "").trim();
        if (!apiKey) continue;
        scheduleDeepSeekQuotaMaintenance(apiBase, apiKey, {
          policy: resolveDsFilesPolicy(profile),
        });
      }
    } catch (error) {
      debugWarn(`[deepseek-files] startup maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
}

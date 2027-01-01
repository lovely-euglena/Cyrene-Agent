/**
 * DeepSeek Files 引用登记表 + 全量会话库引用索引（#207 13:01 设计修正）。
 *
 * 生产环境的会话消息只持久化附件元数据（filePath），不直接持久化 DS 的 file_id；
 * 因此在图片上传/复用时把 fileId ↔ filename（sha256 前 16 hex + 扩展名）↔ 会话 id
 * 写入本地登记表，清理前再扫描全量会话库（v1 会话 messages + v2 轨迹全部审计条目）
 * 把附件按内容 hash 映射回 fileId，并叠加显式 file_id 引用块。任何会话/轨迹读取失败
 * 都抛出错误（fail-closed：清理方必须中止删除）。会话删除时同步移除登记表关联。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { debugLog, debugWarn } from "../../agent-log";
import type { ChatSessionRecord } from "../../../shared/chat-types";

export interface DsFileReferenceFileRecord {
  filename: string;
  /** sha256(bytes) 前 16 hex，与上传 filename 前 16 位同源。 */
  hash: string;
  bytes?: number;
  recordedAt: number;
}

export interface DsFileReferenceSessionRecord {
  fileIds: string[];
  updatedAt: number;
}

export interface DsFileReferenceRegistry {
  version: 1;
  files: Record<string, DsFileReferenceFileRecord>;
  sessions: Record<string, DsFileReferenceSessionRecord>;
}

interface AttachmentHashCacheEntry {
  mtimeMs: number;
  size: number;
  hash?: string;
}

const attachmentHashCache = new Map<string, AttachmentHashCacheEntry>();
const MAX_HASH_CACHE_ENTRIES = 2000;

let registryPath: string | null = null;

/** 由 chats-store.initialize 在数据根确定后调用。 */
export function configureDeepSeekFileReferenceStore(rootDir: string): void {
  registryPath = path.join(rootDir, "deepseek-file-references.json");
}

export function getDeepSeekFileReferenceStorePath(): string | null {
  return registryPath;
}

function emptyRegistry(): DsFileReferenceRegistry {
  return { version: 1, files: {}, sessions: {} };
}

function readRegistryFromDisk(pathOverride?: string | null): DsFileReferenceRegistry {
  const effectivePath = pathOverride !== undefined ? pathOverride : registryPath;
  if (!effectivePath || !fs.existsSync(effectivePath)) return emptyRegistry();
  const raw = fs.readFileSync(effectivePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<DsFileReferenceRegistry>;
  if (!parsed || parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object"
    || !parsed.sessions || typeof parsed.sessions !== "object") {
    throw new Error("deepseek-file-references: 登记表格式损坏");
  }
  const registry = emptyRegistry();
  for (const [fileId, record] of Object.entries(parsed.files)) {
    if (!record || typeof record !== "object") continue;
    const hash = (record as { hash?: unknown }).hash;
    const filename = (record as { filename?: unknown }).filename;
    if (typeof hash !== "string" || typeof filename !== "string") continue;
    registry.files[fileId] = {
      filename,
      hash,
      ...(typeof (record as { bytes?: unknown }).bytes === "number" ? { bytes: (record as { bytes: number }).bytes } : {}),
      recordedAt: typeof (record as { recordedAt?: unknown }).recordedAt === "number" ? (record as { recordedAt: number }).recordedAt : 0,
    };
  }
  for (const [sessionId, record] of Object.entries(parsed.sessions)) {
    if (!record || typeof record !== "object" || !Array.isArray((record as { fileIds?: unknown }).fileIds)) continue;
    registry.sessions[sessionId] = {
      fileIds: (record as { fileIds: unknown[] }).fileIds.filter((id): id is string => typeof id === "string"),
      updatedAt: typeof (record as { updatedAt?: unknown }).updatedAt === "number" ? (record as { updatedAt: number }).updatedAt : 0,
    };
  }
  return registry;
}

function writeRegistryToDisk(registry: DsFileReferenceRegistry, pathOverride?: string | null): void {
  const effectivePath = pathOverride !== undefined ? pathOverride : registryPath;
  if (!effectivePath) return;
  fs.mkdirSync(path.dirname(effectivePath), { recursive: true });
  const tmpPath = `${effectivePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(registry), "utf8");
  fs.renameSync(tmpPath, effectivePath);
}

/**
 * 记录一次上传/复用：file 元数据始终记录（hash→fileId 可被全量会话扫描复用）；
 * 带 sessionId 时同时登记会话引用（会话删除时由 unregister 清理）。
 */
export function registerDeepSeekFileReference(input: {
  sessionId?: string;
  fileId: string;
  filename: string;
  hash: string;
  bytes?: number;
}): void {
  if (!registryPath || !input.fileId || !input.hash || !input.filename) return;
  try {
    const registry = readRegistryFromDisk();
    const now = Date.now();
    registry.files[input.fileId] = {
      filename: input.filename,
      hash: input.hash,
      ...(typeof input.bytes === "number" ? { bytes: input.bytes } : {}),
      recordedAt: registry.files[input.fileId]?.recordedAt ?? now,
    };
    const sessionId = input.sessionId?.trim();
    if (sessionId) {
      const session = registry.sessions[sessionId] ?? { fileIds: [], updatedAt: now };
      if (!session.fileIds.includes(input.fileId)) session.fileIds.push(input.fileId);
      session.updatedAt = now;
      registry.sessions[sessionId] = session;
    }
    writeRegistryToDisk(registry);
  } catch (error) {
    debugWarn(`[deepseek-files] reference registry write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 会话删除时同步释放登记表中的会话关联（文件本体由清理流程按孤儿处理）。 */
export function unregisterDeepSeekFileReferencesForSession(sessionId: string): void {
  if (!registryPath || !sessionId) return;
  try {
    const registry = readRegistryFromDisk();
    if (!registry.sessions[sessionId]) return;
    delete registry.sessions[sessionId];
    writeRegistryToDisk(registry);
  } catch (error) {
    debugWarn(`[deepseek-files] reference registry cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function hashFileBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

function hashFileForReference(filePath: string): { hash?: string; readable: boolean } {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { readable: false };
    const cached = attachmentHashCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { hash: cached.hash, readable: true };
    }
    const bytes = fs.readFileSync(filePath);
    const hash = hashFileBytes(bytes);
    if (attachmentHashCache.size >= MAX_HASH_CACHE_ENTRIES) {
      const first = attachmentHashCache.keys().next().value;
      if (first !== undefined) attachmentHashCache.delete(first);
    }
    attachmentHashCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, hash });
    return { hash, readable: true };
  } catch {
    return { readable: false };
  }
}

/** 递归提取消息/轨迹载荷里显式持久化的 file_id 引用块。 */
export function collectFileIdsFromValue(value: unknown, out = new Set<string>()): Set<string> {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectFileIdsFromValue(item, out);
    return out;
  }
  const record = value as Record<string, unknown>;
  const fileId = record.file_id;
  if (typeof fileId === "string" && fileId) out.add(fileId);
  for (const child of Object.values(record)) {
    if (child && typeof child === "object") collectFileIdsFromValue(child, out);
  }
  return out;
}

function collectAttachmentPaths(messages: Array<Record<string, unknown>> | undefined, out: string[]): void {
  for (const message of messages ?? []) {
    const attachments = message?.attachments;
    if (!Array.isArray(attachments)) continue;
    for (const attachment of attachments) {
      const filePath = (attachment as { filePath?: unknown })?.filePath;
      if (typeof filePath === "string" && filePath.trim()) out.push(filePath);
    }
  }
}

export interface DeepSeekReferenceIndexDeps {
  listSessions?: () => Array<{ id: string }>;
  readSessionRecord?: (id: string) => ChatSessionRecord | null;
  readTranscriptEntries?: (id: string) => Promise<unknown[]>;
  registry?: DsFileReferenceRegistry;
  registryPath?: string | null;
}

async function resolveProductionDeps(): Promise<Required<Pick<DeepSeekReferenceIndexDeps, "listSessions" | "readSessionRecord" | "readTranscriptEntries">>> {
  const chatsStore = await import("../../chats/chats-store");
  const transcriptModule = await import("../conversation-transcript-store");
  const rootDir = chatsStore.getRootDir();
  const userDataRoot = rootDir ? path.dirname(rootDir) : "";
  const transcriptStore = userDataRoot ? transcriptModule.getConversationTranscriptStore(userDataRoot) : null;
  return {
    listSessions: () => chatsStore.listSessions().map((session) => ({ id: session.id })),
    readSessionRecord: (id) => chatsStore.getSessionRecord(id),
    readTranscriptEntries: async (id) => {
      if (!transcriptStore) throw new Error("会话轨迹存储不可用");
      return transcriptStore.readAuditEntries(id) as unknown as unknown[];
    },
  };
}

/**
 * 全量会话库引用索引（fail-closed）：
 * - 遍历所有会话（不分页截断）：v1 读完整 messages，v2 读轨迹全部审计条目（含归档段）；
 * - 显式 file_id 引用块 + 附件内容 hash → 登记表 fileId，两路合并；
 * - 任意会话记录/轨迹读取失败直接抛错，调用方必须中止清理；
 * - 会话已删除/裁剪后，登记表里的陈旧关联会被释放并回写。
 */
export async function collectGlobalReferencedFileIds(overrides?: DeepSeekReferenceIndexDeps): Promise<Set<string>> {
  const production = overrides?.listSessions && overrides.readSessionRecord && overrides.readTranscriptEntries
    ? null
    : await resolveProductionDeps();
  const listSessions = overrides?.listSessions ?? production!.listSessions;
  const readSessionRecord = overrides?.readSessionRecord ?? production!.readSessionRecord;
  const readTranscriptEntries = overrides?.readTranscriptEntries ?? production!.readTranscriptEntries;

  let registry: DsFileReferenceRegistry;
  let shouldWriteRegistry = false;
  const effectiveRegistryPath = overrides && "registryPath" in overrides ? (overrides.registryPath ?? null) : registryPath;
  if (overrides?.registry) {
    registry = overrides.registry;
  } else {
    registry = readRegistryFromDisk(effectiveRegistryPath);
  }

  const hashToFileIds = new Map<string, string[]>();
  for (const [fileId, fileRecord] of Object.entries(registry.files)) {
    const list = hashToFileIds.get(fileRecord.hash) ?? [];
    list.push(fileId);
    hashToFileIds.set(fileRecord.hash, list);
  }

  const sessions = listSessions();
  const presentSessionIds = new Set<string>();
  const foundIds = new Set<string>();

  for (const session of sessions) {
    const sessionId = session.id;
    presentSessionIds.add(sessionId);
    const record = readSessionRecord(sessionId);
    if (!record) throw new Error(`deepseek-files: 会话记录不可读 (${sessionId})`);

    const explicitIds = new Set<string>();
    const attachmentPaths: string[] = [];

    if (record.schemaVersion === 1) {
      if (!Array.isArray(record.messages)) {
        throw new Error(`deepseek-files: v1 会话 messages 形状异常 (${sessionId})`);
      }
      for (const message of record.messages) {
        collectFileIdsFromValue(message?.content, explicitIds);
      }
      collectAttachmentPaths(record.messages as unknown as Array<Record<string, unknown>>, attachmentPaths);
    } else if (record.schemaVersion === 2) {
      const entries = await readTranscriptEntries(sessionId);
      if (!Array.isArray(entries)) {
        throw new Error(`deepseek-files: v2 会话轨迹形状异常 (${sessionId})`);
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const payload = (entry as { payload?: unknown }).payload;
        collectFileIdsFromValue(payload, explicitIds);
        collectAttachmentPaths(
          [((payload ?? {}) as Record<string, unknown>)],
          attachmentPaths,
        );
      }
    } else {
      throw new Error(`deepseek-files: 未知会话 schema (${sessionId})`);
    }

    for (const id of explicitIds) foundIds.add(id);

    const attachmentHashes = new Set<string>();
    let unresolvedAttachment = false;
    for (const filePath of attachmentPaths) {
      const result = hashFileForReference(filePath);
      if (!result.readable) {
        unresolvedAttachment = true;
        continue;
      }
      if (!result.hash) continue;
      attachmentHashes.add(result.hash);
      for (const fileId of hashToFileIds.get(result.hash) ?? []) foundIds.add(fileId);
    }

    // 登记表会话关联兜底：附件本地文件缺失时保持保护；文件可读且历史里已无匹配时释放陈旧引用。
    const sessionRecord = registry.sessions[sessionId];
    if (sessionRecord) {
      const kept: string[] = [];
      for (const fileId of sessionRecord.fileIds) {
        const fileRecord = registry.files[fileId];
        if (!fileRecord) continue;
        const matched = explicitIds.has(fileId) || attachmentHashes.has(fileRecord.hash);
        if (matched || unresolvedAttachment) {
          foundIds.add(fileId);
          kept.push(fileId);
        } else {
          shouldWriteRegistry = true;
        }
      }
      if (kept.length !== sessionRecord.fileIds.length) {
        if (kept.length > 0) sessionRecord.fileIds = kept;
        else delete registry.sessions[sessionId];
      }
    }
  }

  for (const sessionId of Object.keys(registry.sessions)) {
    if (!presentSessionIds.has(sessionId)) {
      delete registry.sessions[sessionId];
      shouldWriteRegistry = true;
    }
  }

  if (shouldWriteRegistry) {
    try {
      writeRegistryToDisk(registry, effectiveRegistryPath);
    } catch (error) {
      debugWarn(`[deepseek-files] reference registry prune write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  debugLog(`[deepseek-files] reference index: ${foundIds.size} referenced file ids across ${sessions.length} sessions`);
  return foundIds;
}

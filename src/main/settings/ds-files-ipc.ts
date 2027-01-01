/**
 * DeepSeek Files 管理 IPC 处理器（#207 水位查询 / 手动清理）。
 *
 * 信任边界（审查修复 !237 P1-3）：
 * - 渲染层输入只作为线索：baseUrl 必须命中 DeepSeek 官方 HTTPS 域名（并规范为站点 origin）；
 * - vault 模式渲染层 apiKey 为空 → 按 profileId 从主进程档案/keyring 解析真 key；
 * - 清理引用索引完全由主进程计算，不接受渲染层传入 protectedIds。
 */
import {
  resolveDeepSeekFilesBaseUrl,
  resolveDsFilesPolicy,
  type DeepSeekFilesPolicy,
} from "../../shared/deepseek-files";
import {
  aggregateQuota,
  cleanupDeepSeekFiles,
  listDeepSeekFiles,
  type DsCleanupResult,
  type DsQuotaUsage,
} from "../orchestrator/vendors/deepseek-files";
import { collectGlobalReferencedFileIds } from "../orchestrator/vendors/deepseek-file-refs";
import {
  listSavedModelProfiles,
  loadModelSettings,
  resolveTestConnectionApiKey,
} from "./model-settings";

export interface DsFilesIpcDeps {
  loadModelSettings: typeof loadModelSettings;
  listSavedModelProfiles: typeof listSavedModelProfiles;
  resolveTestConnectionApiKey: typeof resolveTestConnectionApiKey;
  listDeepSeekFiles: typeof listDeepSeekFiles;
  cleanupDeepSeekFiles: typeof cleanupDeepSeekFiles;
  collectGlobalReferencedFileIds: typeof collectGlobalReferencedFileIds;
}

const defaultDeps: DsFilesIpcDeps = {
  loadModelSettings,
  listSavedModelProfiles,
  resolveTestConnectionApiKey,
  listDeepSeekFiles,
  cleanupDeepSeekFiles,
  collectGlobalReferencedFileIds,
};

export interface ResolvedDsFilesAuth {
  baseUrl: string;
  apiKey: string;
  policy: DeepSeekFilesPolicy;
}

type ResolveResult = { ok: true; auth: ResolvedDsFilesAuth } | { ok: false; error: string };

export function resolveDsFilesAuth(raw: unknown, deps: Partial<DsFilesIpcDeps> = {}): ResolveResult {
  const resolvedDeps = { ...defaultDeps, ...deps };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid-config" };
  }
  const input = raw as { baseUrl?: unknown; apiKey?: unknown; profileId?: unknown };
  if (input.baseUrl !== undefined && typeof input.baseUrl !== "string") {
    return { ok: false, error: "invalid-config" };
  }
  if (input.apiKey !== undefined && typeof input.apiKey !== "string") {
    return { ok: false, error: "invalid-config" };
  }
  if (input.profileId !== undefined && typeof input.profileId !== "string") {
    return { ok: false, error: "invalid-config" };
  }

  const profileId = typeof input.profileId === "string" && input.profileId.trim() ? input.profileId.trim() : undefined;
  let profile: ReturnType<typeof listSavedModelProfiles>[number] | undefined;
  if (profileId) {
    const settings = resolvedDeps.loadModelSettings();
    profile = resolvedDeps.listSavedModelProfiles(settings).find((item) => item.id === profileId);
    if (!profile) return { ok: false, error: "profile-not-found" };
  }

  const rawBaseUrl = (typeof input.baseUrl === "string" ? input.baseUrl : "") || profile?.baseUrl || "";
  const baseUrl = resolveDeepSeekFilesBaseUrl(rawBaseUrl);
  if (!baseUrl) return { ok: false, error: "unsupported-base-url" };

  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey && profile) {
    // resolveTestConnectionApiKey 在 vault 模式按 keyring 槽解析；明文模式回退档案明文 key
    apiKey = (resolvedDeps.resolveTestConnectionApiKey({
      provider: profile.provider,
      profileId: profile.id,
      baseUrl: profile.baseUrl,
      model: profile.model,
    }) || profile.apiKey || "").trim();
  }
  if (!apiKey) return { ok: false, error: "missing-api-key" };

  return {
    ok: true,
    auth: {
      baseUrl,
      apiKey,
      policy: resolveDsFilesPolicy(profile),
    },
  };
}

export interface DsFilesQuotaIpcResult {
  ok: boolean;
  quota?: DsQuotaUsage;
  error?: string;
}

export async function handleDsFilesQuota(
  raw: unknown,
  deps: Partial<DsFilesIpcDeps> = {},
): Promise<DsFilesQuotaIpcResult> {
  const resolvedDeps = { ...defaultDeps, ...deps };
  const auth = resolveDsFilesAuth(raw, resolvedDeps);
  if (!auth.ok) return { ok: false, error: auth.error };
  try {
    const files = await resolvedDeps.listDeepSeekFiles(auth.auth.baseUrl, auth.auth.apiKey);
    return { ok: true, quota: aggregateQuota(files) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export interface DsFilesCleanupIpcResult {
  ok: boolean;
  result?: DsCleanupResult;
  error?: string;
}

/** 手动清理：跳过 90% 触发阈值（force），删到低于档案预警阈值；引用索引主进程计算并二次校验。 */
export async function handleDsFilesCleanup(
  raw: unknown,
  deps: Partial<DsFilesIpcDeps> = {},
): Promise<DsFilesCleanupIpcResult> {
  const resolvedDeps = { ...defaultDeps, ...deps };
  const auth = resolveDsFilesAuth(raw, resolvedDeps);
  if (!auth.ok) return { ok: false, error: auth.error };
  try {
    const result = await resolvedDeps.cleanupDeepSeekFiles(auth.auth.baseUrl, auth.auth.apiKey, {
      force: true,
      triggerUsage: auth.auth.policy.cleanupThreshold,
      targetUsage: auth.auth.policy.warnThreshold,
      referenceIndex: () => resolvedDeps.collectGlobalReferencedFileIds(),
    });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

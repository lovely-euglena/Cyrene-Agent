/**
 * DeepSeek Files API 共享契约（main / renderer 共用）。
 *
 * - 官方域名判定：仅 https 的 deepseek.com / api.deepseek.com / *.deepseek.com，
 *   防止 api.deepseek.com.evil.io 之类子串命中；
 * - Files API 统一走站点根 origin（Anthropic transport 的 /anthropic 路径不是 Files 端点）；
 * - 配额自动管理策略：总开关 + 预警阈值 + 清理触发阈值（#207 13:06 设置项决定，百分比整数）。
 */

export const DEFAULT_DS_FILES_WARN_PERCENT = 80;
export const DEFAULT_DS_FILES_CLEANUP_PERCENT = 90;

export interface DeepSeekFilesPolicy {
  /** 自动清理总开关；关闭时只展示/记录水位预警，不自动删除。 */
  autoCleanup: boolean;
  /** 水位预警阈值（0-1）。 */
  warnThreshold: number;
  /** 自动清理触发水位（0-1）。 */
  cleanupThreshold: number;
}

/** 仅接受 DeepSeek 官方 HTTPS API 域名；自建中转/代理不适用 Files 管理。 */
export function isDeepSeekApiBase(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "deepseek.com" || host === "api.deepseek.com" || host.endsWith(".deepseek.com");
  } catch {
    return false;
  }
}

/** Files API 的规范 origin（忽略 /anthropic、/v1 等 transport 路径）；非官方返回 null。 */
export function resolveDeepSeekFilesBaseUrl(baseUrl: string): string | null {
  if (!isDeepSeekApiBase(baseUrl)) return null;
  try {
    const url = new URL(baseUrl.trim());
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

export function normalizeDsFilesThresholdPercent(value: unknown, fallback: number): number {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(99, Math.max(1, num));
}

export function resolveDsFilesPolicy(input: {
  dsFilesAutoCleanup?: unknown;
  dsFilesWarnThreshold?: unknown;
  dsFilesCleanupThreshold?: unknown;
} | null | undefined): DeepSeekFilesPolicy {
  const warnPercent = normalizeDsFilesThresholdPercent(input?.dsFilesWarnThreshold, DEFAULT_DS_FILES_WARN_PERCENT);
  let cleanupPercent = normalizeDsFilesThresholdPercent(input?.dsFilesCleanupThreshold, DEFAULT_DS_FILES_CLEANUP_PERCENT);
  if (cleanupPercent <= warnPercent) cleanupPercent = Math.min(99, warnPercent + 1);
  return {
    autoCleanup: input?.dsFilesAutoCleanup !== false,
    warnThreshold: warnPercent / 100,
    cleanupThreshold: cleanupPercent / 100,
  };
}

export const DEFAULT_DS_FILES_POLICY: DeepSeekFilesPolicy = resolveDsFilesPolicy(undefined);

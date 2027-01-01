import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => path.join(os.tmpdir(), "cyrene-ds-ipc-test") },
}));

import {
  handleDsFilesCleanup,
  handleDsFilesQuota,
  resolveDsFilesAuth,
  type DsFilesIpcDeps,
} from "./ds-files-ipc";

const PROFILE = {
  id: "pf-ds",
  provider: "DeepSeek（深度求索）",
  baseUrl: "https://api.deepseek.com/anthropic",
  model: "deepseek-v4-pro",
  apiKey: "",
  dsFilesAutoCleanup: false,
  dsFilesWarnThreshold: 70,
  dsFilesCleanupThreshold: 95,
};

function makeDeps(overrides: Partial<DsFilesIpcDeps> = {}) {
  const listDeepSeekFiles = vi.fn(async () => [
    { id: "f1", filename: "a.png", bytes: 10 },
    { id: "f2", filename: "b.png", bytes: 20 },
  ]);
  const cleanupDeepSeekFiles = vi.fn(async () => ({
    deleted: 1, failed: 0, freedBytes: 10, byteUsage: 0.1, countUsage: 0.1, reachedTarget: true,
  }));
  const collectGlobalReferencedFileIds = vi.fn(async () => new Set<string>(["file-api-ref"]));
  const resolveTestConnectionApiKey = vi.fn(() => "sk-from-keyring");
  const deps: DsFilesIpcDeps = {
    loadModelSettings: () => ({ modelProfiles: [PROFILE] } as never),
    listSavedModelProfiles: () => [PROFILE as never],
    resolveTestConnectionApiKey,
    listDeepSeekFiles: listDeepSeekFiles as never,
    cleanupDeepSeekFiles: cleanupDeepSeekFiles as never,
    collectGlobalReferencedFileIds: collectGlobalReferencedFileIds as never,
    ...overrides,
  };
  return { deps, listDeepSeekFiles, cleanupDeepSeekFiles, collectGlobalReferencedFileIds, resolveTestConnectionApiKey };
}

describe("resolveDsFilesAuth", () => {
  it("拒绝非对象/非法类型/非官方域名与 http", () => {
    const { deps } = makeDeps();
    expect(resolveDsFilesAuth(null, deps)).toEqual({ ok: false, error: "invalid-config" });
    expect(resolveDsFilesAuth({ baseUrl: 123 }, deps)).toEqual({ ok: false, error: "invalid-config" });
    expect(resolveDsFilesAuth({ baseUrl: "https://example.com", apiKey: "sk" }, deps))
      .toEqual({ ok: false, error: "unsupported-base-url" });
    expect(resolveDsFilesAuth({ baseUrl: "https://api.deepseek.com.evil.io", apiKey: "sk" }, deps))
      .toEqual({ ok: false, error: "unsupported-base-url" });
    expect(resolveDsFilesAuth({ baseUrl: "http://api.deepseek.com", apiKey: "sk" }, deps))
      .toEqual({ ok: false, error: "unsupported-base-url" });
  });

  it("profileId 在 vault 掩码空 key 下按档案回填真 key，并规范化 origin 与策略", () => {
    const { deps, resolveTestConnectionApiKey } = makeDeps();
    const result = resolveDsFilesAuth({ profileId: "pf-ds", baseUrl: PROFILE.baseUrl, apiKey: "" }, deps);
    expect(result).toEqual({
      ok: true,
      auth: {
        baseUrl: "https://api.deepseek.com",
        apiKey: "sk-from-keyring",
        policy: { autoCleanup: false, warnThreshold: 0.7, cleanupThreshold: 0.95 },
      },
    });
    expect(resolveTestConnectionApiKey).toHaveBeenCalledWith({
      provider: PROFILE.provider,
      profileId: "pf-ds",
      baseUrl: PROFILE.baseUrl,
      model: PROFILE.model,
    });
  });

  it("profileId 不存在 / 无 key 返回明确错误码；渲染层明文 key 直接使用", () => {
    const { deps } = makeDeps({ resolveTestConnectionApiKey: () => "" });
    expect(resolveDsFilesAuth({ profileId: "missing" }, deps)).toEqual({ ok: false, error: "profile-not-found" });
    expect(resolveDsFilesAuth({ profileId: "pf-ds", baseUrl: "https://api.deepseek.com" }, deps))
      .toEqual({ ok: false, error: "missing-api-key" });
    expect(resolveDsFilesAuth({ baseUrl: "https://api.deepseek.com", apiKey: "sk-draft" }, deps)).toEqual({
      ok: true,
      auth: {
        baseUrl: "https://api.deepseek.com",
        apiKey: "sk-draft",
        policy: { autoCleanup: true, warnThreshold: 0.8, cleanupThreshold: 0.9 },
      },
    });
  });

  it("resolveDeepSeekFilesBaseUrl 拒绝子串伪装并忽略 /anthropic 路径", () => {
    const { deps } = makeDeps();
    expect(resolveDsFilesAuth({ baseUrl: "https://api.deepseek.com/anthropic", apiKey: "sk" }, deps))
      .toEqual(expect.objectContaining({ ok: true, auth: expect.objectContaining({ baseUrl: "https://api.deepseek.com" }) }));
    expect(resolveDsFilesAuth({ baseUrl: "https://api.deepseek.com.evil.io/x", apiKey: "sk" }, deps))
      .toEqual({ ok: false, error: "unsupported-base-url" });
  });
});

describe("handleDsFilesQuota / handleDsFilesCleanup", () => {
  it("quota 走主进程校验并返回聚合水位", async () => {
    const { deps, listDeepSeekFiles } = makeDeps();
    const result = await handleDsFilesQuota({ profileId: "pf-ds", baseUrl: PROFILE.baseUrl, apiKey: "" }, deps);
    expect(result.ok).toBe(true);
    expect(result.quota).toEqual(expect.objectContaining({ count: 2, totalBytes: 30, quotaCount: 10000 }));
    expect(listDeepSeekFiles).toHaveBeenCalledWith("https://api.deepseek.com", "sk-from-keyring");
  });

  it("手动清理：force + 目标=预警阈值 + 触发=清理阈值，引用索引由主进程注入，忽略渲染层 protectedIds", async () => {
    const { deps, cleanupDeepSeekFiles } = makeDeps();
    const result = await handleDsFilesCleanup({
      profileId: "pf-ds",
      baseUrl: PROFILE.baseUrl,
      apiKey: "",
      protectedIds: ["renderer-injected"],
    }, deps);
    expect(result.ok).toBe(true);
    expect(cleanupDeepSeekFiles).toHaveBeenCalledTimes(1);
    const call = (cleanupDeepSeekFiles as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[0]).toBe("https://api.deepseek.com");
    expect(call[1]).toBe("sk-from-keyring");
    const opts = call[2] as {
      force: boolean;
      triggerUsage: number;
      targetUsage: number;
      protectedIds?: unknown;
      referenceIndex: () => Promise<ReadonlySet<string>>;
    };
    expect(opts.force).toBe(true);
    expect(opts.triggerUsage).toBe(0.95);
    expect(opts.targetUsage).toBe(0.7);
    expect(opts.protectedIds).toBeUndefined();
    await expect(opts.referenceIndex()).resolves.toEqual(new Set(["file-api-ref"]));
  });

  it("引用索引失败（fail-closed）时返回 ok=false 与错误信息", async () => {
    const { deps } = makeDeps({
      collectGlobalReferencedFileIds: (async () => { throw new Error("index broken"); }) as never,
      cleanupDeepSeekFiles: (async (_baseUrl: string, _apiKey: string, opts: { referenceIndex?: () => Promise<ReadonlySet<string>> }) => {
        await opts.referenceIndex?.();
        return { deleted: 0, failed: 0, freedBytes: 0, byteUsage: 0, countUsage: 0, reachedTarget: true };
      }) as never,
    });
    const result = await handleDsFilesCleanup({ baseUrl: "https://api.deepseek.com", apiKey: "sk" }, deps);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("index broken");
  });
});

describe("model-settings DS 策略字段持久化/展开", () => {
  it("normalizeModelSettings 保留档案级 DS 字段并按档案展开", async () => {
    const { normalizeModelSettings, resolveModelSettingsProfile } = await import("./model-settings");
    const settings = normalizeModelSettings({
      modelProfiles: [{
        id: "pf-ds",
        provider: PROFILE.provider,
        baseUrl: PROFILE.baseUrl,
        model: PROFILE.model,
        apiKey: "sk",
        dsFilesAutoCleanup: false,
        dsFilesWarnThreshold: 65,
        dsFilesCleanupThreshold: 92,
      }],
      defaultModelProfileId: "pf-ds",
    });
    const profile = settings.modelProfiles?.[0];
    expect(profile).toEqual(expect.objectContaining({
      dsFilesAutoCleanup: false,
      dsFilesWarnThreshold: 65,
      dsFilesCleanupThreshold: 92,
    }));
    const resolved = resolveModelSettingsProfile(settings, "pf-ds");
    expect(resolved.dsFilesAutoCleanup).toBe(false);
    expect(resolved.dsFilesWarnThreshold).toBe(65);
    expect(resolved.dsFilesCleanupThreshold).toBe(92);
  });

  it("越界阈值归一化到 1-99 整数", async () => {
    const { normalizeModelSettings } = await import("./model-settings");
    const settings = normalizeModelSettings({
      modelProfiles: [{
        id: "pf-ds",
        provider: PROFILE.provider,
        baseUrl: PROFILE.baseUrl,
        model: PROFILE.model,
        apiKey: "sk",
        dsFilesWarnThreshold: 0,
        dsFilesCleanupThreshold: 150.6,
      }],
    });
    expect(settings.modelProfiles?.[0].dsFilesWarnThreshold).toBe(1);
    expect(settings.modelProfiles?.[0].dsFilesCleanupThreshold).toBe(99);
  });
});

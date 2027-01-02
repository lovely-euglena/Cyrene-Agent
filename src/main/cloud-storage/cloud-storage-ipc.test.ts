import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => ({ userDataDir: "" }));
const hostMock = vi.hoisted(() => ({
  profiles: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ op: string; params: Record<string, unknown> }>,
}));

vi.mock("electron", () => ({
  app: { getPath: () => electronMock.userDataDir },
}));

vi.mock("./native-storage-host", () => ({
  nativeStorageHost: {
    isRunning: () => false,
    call: vi.fn(async (op: string, params: Record<string, unknown>) => {
      hostMock.calls.push({ op, params });
      if (op === "profiles.list") return [...hostMock.profiles];
      if (op === "profiles.upsert") {
        const input = params.profile as Record<string, unknown>;
        const saved = { ...input, id: String(input.id ?? `s${hostMock.profiles.length + 1}`), protocol: input.protocol ?? "sftp" };
        hostMock.profiles.push(saved);
        return saved;
      }
      if (op === "profiles.remove") {
        const index = hostMock.profiles.findIndex((profile) => profile.id === params.id);
        if (index >= 0) hostMock.profiles.splice(index, 1);
        return true;
      }
      if (op === "profiles.test") return { ok: true, latencyMs: 1 };
      throw new Error(`unexpected op: ${op}`);
    }),
  },
}));

type Handler = (...args: unknown[]) => unknown;

async function setup() {
  const handlers = new Map<string, Handler>();
  const ipc = {
    handle(channel: string, listener: Handler) {
      handlers.set(channel, listener);
    },
  };
  const { registerCloudStorageIpc } = await import("./cloud-storage-ipc");
  const { IPC } = await import("../../shared/ipc-channels");
  registerCloudStorageIpc({ ipc: ipc as never });
  const registry = await import("../orchestrator/tools/registry/tool-registry");
  await import("../orchestrator/tools/built-in-tools");
  return { handlers, IPC, registry };
}

describe("cloud storage settings IPC config-state wiring (!184 P0/P1)", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-cloud-storage-ipc-"));
    hostMock.profiles = [];
    hostMock.calls = [];
  });

  it("设置页保存：置位并持久化，模拟重启后云存储工具仍可见", async () => {
    const { handlers, IPC, registry } = await setup();
    const visible = () => new Set(registry.toolRegistry.getEnabledTools().map((tool) => tool.id));
    expect(visible().has("cloud_upload")).toBe(false);

    const save = handlers.get(IPC.CLOUD_STORAGE_PROFILE_SAVE)!;
    const saved = await save({}, { protocol: "sftp", name: "NAS", host: "10.0.0.5", username: "root", password: "secret" });
    expect(saved).toMatchObject({ name: "NAS", protocol: "sftp" });
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(true);
    expect(visible().has("cloud_upload")).toBe(true);

    // 模拟重启：新进程从磁盘 settings 直接恢复配置态，无需打开设置页/宿主运行。
    vi.resetModules();
    const settings = await import("../settings/settings-facade");
    expect(settings.loadGeneralSettings().hostedToolConfigured?.storage).toBe(true);
    const freshRegistry = await import("../orchestrator/tools/registry/tool-registry");
    freshRegistry.restoreHostedToolConfiguredFromSettings(
      settings.loadGeneralSettings().hostedToolConfigured?.ssh,
      settings.loadGeneralSettings().hostedToolConfigured?.storage,
    );
    await import("../orchestrator/tools/built-in-tools");
    const restartedVisible = new Set(freshRegistry.toolRegistry.getEnabledTools().map((tool) => tool.id));
    expect(restartedVisible.has("cloud_upload")).toBe(true);
  });

  it("设置页删除最后档案：清位并持久化 false，工具组隐藏", async () => {
    const { handlers, IPC, registry } = await setup();
    // 先通过保存路径建立一个档案并置位。
    await handlers.get(IPC.CLOUD_STORAGE_PROFILE_SAVE)!({}, { protocol: "sftp", name: "NAS", host: "10.0.0.5", username: "root" });
    const savedId = String(hostMock.profiles[0].id);
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(true);

    const remove = handlers.get(IPC.CLOUD_STORAGE_PROFILE_REMOVE)!;
    await remove({}, savedId);
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(false);
    const settings = await import("../settings/settings-facade");
    expect(settings.loadGeneralSettings().hostedToolConfigured?.storage).toBe(false);
    const visible = new Set(registry.toolRegistry.getEnabledTools().map((tool) => tool.id));
    expect(visible.has("cloud_upload")).toBe(false);
    expect(visible.has("cloud_profiles")).toBe(false);
  });

  it("设置页删除后仍有剩余档案：保持配置态 true", async () => {
    const { handlers, IPC, registry } = await setup();
    const save = handlers.get(IPC.CLOUD_STORAGE_PROFILE_SAVE)!;
    await save({}, { protocol: "sftp", name: "NAS", host: "10.0.0.5", username: "root" });
    await save({}, { protocol: "s3", name: "MinIO", bucket: "demo", endpoint: "http://127.0.0.1:9000" });
    await handlers.get(IPC.CLOUD_STORAGE_PROFILE_REMOVE)!({}, String(hostMock.profiles[0].id));
    expect(hostMock.profiles).toHaveLength(1);
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(true);
  });

  it("设置页列表发现历史档案：补位配置态并持久化", async () => {
    const { handlers, IPC, registry } = await setup();
    hostMock.profiles = [{ id: "legacy-1", name: "旧档案", protocol: "sftp" }];
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(false);

    const listed = await handlers.get(IPC.CLOUD_STORAGE_PROFILES_LIST)!({});
    expect(listed).toHaveLength(1);
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(true);
    const settings = await import("../settings/settings-facade");
    expect(settings.loadGeneralSettings().hostedToolConfigured?.storage).toBe(true);
  });
});

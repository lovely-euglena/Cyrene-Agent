import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => ({ userDataDir: "" }));

vi.mock("electron", () => ({
  app: { getPath: () => electronMock.userDataDir },
}));

function writeProfilesFile(dir: string, name: "ssh-profiles.json" | "storage-profiles.json", profiles: unknown[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, profiles }, null, 2), "utf8");
}

describe("hosted tool configured state machine (!184)", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-hosted-tool-config-"));
  });

  it("字段级持久化：两组配置态互不覆盖，restore 直接按持久值赋值", async () => {
    const settings = await import("../../../settings/settings-facade");
    const registry = await import("./tool-registry");
    const { syncHostedToolConfigured } = await import("./hosted-tool-config");

    syncHostedToolConfigured("ssh", true);
    expect(settings.loadGeneralSettings().hostedToolConfigured).toEqual({ ssh: true, storage: false });
    expect(registry.getHostedToolConfiguredSnapshot()).toEqual({ ssh: true, storage: false });

    syncHostedToolConfigured("storage", true);
    expect(settings.loadGeneralSettings().hostedToolConfigured).toEqual({ ssh: true, storage: true });

    syncHostedToolConfigured("ssh", false);
    expect(settings.loadGeneralSettings().hostedToolConfigured).toEqual({ ssh: false, storage: true });

    registry.setHostedToolConfigured({ ssh: true, storage: false });
    registry.restoreHostedToolConfiguredFromSettings(
      settings.loadGeneralSettings().hostedToolConfigured?.ssh,
      settings.loadGeneralSettings().hostedToolConfigured?.storage,
    );
    expect(registry.getHostedToolConfiguredSnapshot()).toEqual({ ssh: false, storage: true });
  });

  it("启动校准：按档案文件实际条目补位历史档案，并在清空后清零并持久化 false", async () => {
    const settings = await import("../../../settings/settings-facade");
    const registry = await import("./tool-registry");
    const { reconcileHostedToolConfiguredFromProfileFiles } = await import("./hosted-tool-config");

    // 历史档案：.NET 侧已有档案但 settings 没有 hostedToolConfigured 标记。
    writeProfilesFile(electronMock.userDataDir, "ssh-profiles.json", [{ id: "p1", name: "NAS" }]);
    writeProfilesFile(electronMock.userDataDir, "storage-profiles.json", [{ id: "s1", name: "MinIO" }]);
    registry.setHostedToolConfigured({ ssh: false, storage: false });
    reconcileHostedToolConfiguredFromProfileFiles(electronMock.userDataDir);
    expect(registry.getHostedToolConfiguredSnapshot()).toEqual({ ssh: true, storage: true });
    expect(settings.loadGeneralSettings().hostedToolConfigured).toEqual({ ssh: true, storage: true });

    // 外部清空档案：校准清零并写回 false。
    writeProfilesFile(electronMock.userDataDir, "ssh-profiles.json", []);
    writeProfilesFile(electronMock.userDataDir, "storage-profiles.json", []);
    reconcileHostedToolConfiguredFromProfileFiles(electronMock.userDataDir);
    expect(registry.getHostedToolConfiguredSnapshot()).toEqual({ ssh: false, storage: false });
    expect(settings.loadGeneralSettings().hostedToolConfigured).toEqual({ ssh: false, storage: false });
  });

  it("SSH 真实路径：默认 settings 下配置入口可见、运行类隐藏；保存置位、删除最后档案清位", async () => {
    const registry = await import("./tool-registry");
    const settings = await import("../../../settings/settings-facade");
    const { createSshTools } = await import("../../../ssh/ssh-tools");
    await import("../built-in-tools");

    const profiles: Array<Record<string, unknown>> = [];
    const call = vi.fn(async (op: string, params: Record<string, unknown>) => {
      if (op === "profiles.list") return [...profiles];
      if (op === "profiles.upsert") {
        const input = params.profile as Record<string, unknown>;
        const saved = { ...input, id: String(input.id ?? `p${profiles.length + 1}`), hasPassword: true };
        const index = profiles.findIndex((p) => p.id === saved.id);
        if (index >= 0) profiles[index] = saved;
        else profiles.push(saved);
        return saved;
      }
      if (op === "profiles.remove") {
        const index = profiles.findIndex((p) => p.id === params.id);
        if (index >= 0) profiles.splice(index, 1);
        return true;
      }
      if (op === "status") return { sessions: [] };
      throw new Error(`unexpected op: ${op}`);
    });
    const tools = createSshTools(call);
    const visible = () => new Set(registry.toolRegistry.getEnabledTools().map((tool) => tool.id));

    // 默认配置态：入口可见、运行类不可见（存根工具默认 execute 不会调宿主）。
    expect(visible().has("ssh_profile_save")).toBe(true);
    expect(visible().has("ssh_profiles")).toBe(true);
    expect(visible().has("ssh_exec")).toBe(false);

    const saveTool = tools.find((tool) => tool.id === "ssh_profile_save")!;
    expect(await saveTool.execute({ action: "add", name: "NAS", host: "10.0.0.5", username: "root", password: "secret" }))
      .toContain("已保存");
    expect(registry.getHostedToolConfiguredSnapshot()).toEqual({ ssh: true, storage: false });
    expect(settings.loadGeneralSettings().hostedToolConfigured?.ssh).toBe(true);
    expect(visible().has("ssh_exec")).toBe(true);

    // 删除最后一个档案：运行类工具隐藏，持久化为 false，配置入口仍可见可重配。
    expect(await saveTool.execute({ action: "remove", name: "NAS" })).toContain("已删除");
    expect(registry.getHostedToolConfiguredSnapshot()).toEqual({ ssh: false, storage: false });
    expect(settings.loadGeneralSettings().hostedToolConfigured?.ssh).toBe(false);
    expect(visible().has("ssh_exec")).toBe(false);
    expect(visible().has("ssh_profile_save")).toBe(true);
  });

  it("云存储工具真实路径：保存置位、删除最后档案清位并持久化 false", async () => {
    const registry = await import("./tool-registry");
    const settings = await import("../../../settings/settings-facade");
    const { createStorageTools } = await import("../../../cloud-storage/storage-tools");
    await import("../built-in-tools");

    const profiles: Array<Record<string, unknown>> = [];
    const call = vi.fn(async (op: string, params: Record<string, unknown>) => {
      if (op === "profiles.list") return [...profiles];
      if (op === "profiles.upsert") {
        const input = params.profile as Record<string, unknown>;
        const saved = { ...input, id: String(input.id ?? `s${profiles.length + 1}`), protocol: "sftp" };
        profiles.push(saved);
        return saved;
      }
      if (op === "profiles.remove") {
        const index = profiles.findIndex((p) => p.id === params.id);
        if (index >= 0) profiles.splice(index, 1);
        return true;
      }
      if (op === "status") return { sessions: [] };
      throw new Error(`unexpected op: ${op}`);
    });
    const tools = createStorageTools(call);
    const visible = () => new Set(registry.toolRegistry.getEnabledTools().map((tool) => tool.id));

    expect(visible().has("cloud_upload")).toBe(false);
    const saveTool = tools.find((tool) => tool.id === "cloud_profile_save")!;
    expect(await saveTool.execute({ action: "add", name: "NAS", protocol: "sftp", host: "10.0.0.5", username: "root", password: "secret" }))
      .toContain("已保存");
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(true);
    expect(settings.loadGeneralSettings().hostedToolConfigured?.storage).toBe(true);
    expect(visible().has("cloud_upload")).toBe(true);

    expect(await saveTool.execute({ action: "remove", name: "NAS" })).toContain("已删除");
    expect(registry.getHostedToolConfiguredSnapshot().storage).toBe(false);
    expect(settings.loadGeneralSettings().hostedToolConfigured?.storage).toBe(false);
    expect(visible().has("cloud_upload")).toBe(false);
  });
});

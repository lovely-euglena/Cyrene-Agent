// 云存储设置 IPC：档案 CRUD + 测试连接（设置页用）。
//
// 连接/凭据在 cyrene-native --storage-host（DPAPI 加密落盘），这里只做
// 入参白名单校验（profile-sanitize） + 转发，绝不回传任何秘密。

import { IPC } from "../../shared/ipc-channels";
import { createIpcScope, type IpcScope } from "../application/ipc-scope";
import { syncHostedToolConfigured } from "../orchestrator/tools/registry/hosted-tool-config";
import { nativeStorageHost } from "./native-storage-host";
import { sanitizeCloudStorageProfile } from "./profile-sanitize";

export interface CloudStorageIpcDependencies {
  /** 传入共享 scope 以便退出时统一注销；缺省时使用独立 scope。 */
  ipc?: IpcScope;
}

export function registerCloudStorageIpc(deps: CloudStorageIpcDependencies = {}): void {
  const ipc = deps.ipc ?? createIpcScope();

  ipc.handle(IPC.CLOUD_STORAGE_PROFILES_LIST, async () => {
    const profiles = await nativeStorageHost.call("profiles.list", {}, 15_000);
    // !184 P0：设置页是云存储档案的用户入口；列表结果回写配置态（历史档案由此补位/清位）。
    if (Array.isArray(profiles)) syncHostedToolConfigured("storage", profiles.length > 0);
    return profiles;
  });

  ipc.handle(IPC.CLOUD_STORAGE_PROFILE_SAVE, async (_event, raw: unknown) => {
    const profile = sanitizeCloudStorageProfile(raw);
    if (!profile) throw new Error("云存储档案参数无效（协议必须是 ftp/ftps/sftp/webdav/s3）");
    const saved = await nativeStorageHost.call("profiles.upsert", { profile }, 20_000);
    // !184 P0：设置页保存成功后同步配置态并持久化，重启后工具组仍可见（与工具路径共用状态机）。
    syncHostedToolConfigured("storage", true);
    return saved;
  });

  ipc.handle(IPC.CLOUD_STORAGE_PROFILE_REMOVE, async (_event, id: unknown) => {
    const profileId = typeof id === "string" ? id.trim() : "";
    if (!profileId) throw new Error("缺少档案 id");
    const removed = await nativeStorageHost.call("profiles.remove", { id: profileId }, 15_000);
    // !184 P1：删除后按剩余档案清位并持久化 false，避免最后一份档案删除后工具组粘滞。
    try {
      const remaining = await nativeStorageHost.call("profiles.list", {}, 15_000);
      if (Array.isArray(remaining)) syncHostedToolConfigured("storage", remaining.length > 0);
    } catch {
      /* 清点失败保留原配置态，不阻断删除结果 */
    }
    return removed;
  });

  ipc.handle(IPC.CLOUD_STORAGE_PROFILE_TEST, (_event, id: unknown) => {
    const profileId = typeof id === "string" ? id.trim() : "";
    if (!profileId) throw new Error("缺少档案 id");
    return nativeStorageHost.call("profiles.test", { profileId }, 30_000);
  });
}

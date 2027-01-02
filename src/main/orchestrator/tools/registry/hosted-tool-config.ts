// 托管工具"已配置"状态机（SSH / 云存储）——内存态 + settings 持久化 + 启动校准。
//
// 内存态读取在 tool-registry.isToolAvailable（prompt 组装期零 IO）；本模块只在
// 写入路径（工具/设置页保存/删除成功）与启动装配期运行，允许做 IO。
// 共享给 ssh-tools / storage-tools / cloud-storage-ipc，避免多处各自拼 settings patch
// 造成字段级覆盖或持久化遗漏（审查 !184 P0/P1）。

import * as fs from "node:fs";
import * as path from "node:path";
import { loadGeneralSettings, saveGeneralSettings } from "../../../settings/settings-facade";
import { getHostedToolConfiguredSnapshot, setHostedToolConfigured } from "./tool-registry";

export type HostedToolKind = "ssh" | "storage";

/** 内存态与 settings 同步为同一值：字段级持久化，保留另一组配置态。 */
export function syncHostedToolConfigured(kind: HostedToolKind, configured: boolean): void {
  if (getHostedToolConfiguredSnapshot()[kind] !== configured) {
    setHostedToolConfigured({ [kind]: configured });
  }
  try {
    const current = loadGeneralSettings().hostedToolConfigured;
    const persisted = kind === "ssh" ? current?.ssh === true : current?.storage === true;
    if (persisted === configured) return;
    saveGeneralSettings({
      hostedToolConfigured: {
        ssh: kind === "ssh" ? configured : current?.ssh === true,
        storage: kind === "storage" ? configured : current?.storage === true,
      },
    });
  } catch {
    /* settings 层不可用时降级为仅内存态（不阻断保存/删除主流程） */
  }
}

/** 读取 .NET 档案文件里的档案数是否非空；文件缺失=false，读取/解析失败=null（保留原状态）。 */
function profileFileHasProfiles(filePath: string): boolean | null {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as { profiles?: unknown };
    return Array.isArray(raw?.profiles) && raw.profiles.length > 0;
  } catch {
    return null;
  }
}

/**
 * 启动装配校准（default-dependencies 调用）：按 .NET 档案文件实际条目修正配置态。
 * 覆盖「升级前已有 SSH/云存储档案但 settings 无 hostedToolConfigured」的历史场景，
 * 以及档案被外部清空后持久化 true 的粘滞；只读计数，不启动宿主进程，不进入 prompt 组装路径。
 */
export function reconcileHostedToolConfiguredFromProfileFiles(userDataDir: string): void {
  const ssh = profileFileHasProfiles(path.join(userDataDir, "ssh-profiles.json"));
  if (ssh !== null) syncHostedToolConfigured("ssh", ssh);
  const storage = profileFileHasProfiles(path.join(userDataDir, "storage-profiles.json"));
  if (storage !== null) syncHostedToolConfigured("storage", storage);
}

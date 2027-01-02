import { afterEach, describe, expect, it } from "vitest";
import {
  toolRegistry,
  setHostedToolAvailabilityOverride,
  setHostedToolConfigured,
  getHostedToolConfiguredSnapshot,
  restoreHostedToolConfiguredFromSettings,
} from "./tool-registry";
// 副作用 import：built-in-tools 顶层完成全部注册（与 snapshot 测试同模式）
import "../built-in-tools";

/** #162 工具瘦身①：SSH/云存储/音乐三组托管工具的可用性过滤。
 * 未配置宿主/曲库时整组从 prompt（目录+schema）消失；配置后恢复。 */

const SSH_CONFIG = ["ssh_profiles", "ssh_profile_save"];
const SSH_RUNTIME = ["ssh_open", "ssh_exec", "ssh_close"];
const GROUPS: Record<string, string[]> = {
  ssh: [...SSH_CONFIG, ...SSH_RUNTIME],
  storage: ["cloud_profiles", "cloud_profile_save", "cloud_read", "cloud_download", "cloud_upload", "cloud_manage"],
  music: ["music_library", "music_now_playing", "music_play", "music_manage"],
};

function visibleIds(): Set<string> {
  return new Set(toolRegistry.getEnabledTools().map((t) => t.id));
}

afterEach(() => {
  setHostedToolAvailabilityOverride(null);
  setHostedToolConfigured({ ssh: false, storage: false });
});

describe("hosted tool availability（#162）", () => {
  it("默认态（无宿主/无曲库）：SSH 配置入口始终可见，运行类/存储/音乐工具不可见", () => {
    const ids = visibleIds();
    // !184 P0 复审：无 SSH UI/IPC，配置入口（列表/保存）必须始终可见，否则全新安装与
    // 历史档案场景下无法置位、五个工具永久不可达。
    for (const id of SSH_CONFIG) expect(ids.has(id), id).toBe(true);
    for (const id of [...SSH_RUNTIME, ...GROUPS.storage, ...GROUPS.music]) {
      expect(ids.has(id), id).toBe(false);
    }
  });

  it("配置恢复：override 置真后整组回到目录，其他组仍隐藏", () => {
    setHostedToolAvailabilityOverride({ ssh: true });
    const ids = visibleIds();
    for (const id of GROUPS.ssh) expect(ids.has(id), id).toBe(true);
    for (const id of [...GROUPS.storage, ...GROUPS.music]) expect(ids.has(id), id).toBe(false);
  });

  it("组内粒度：隐藏按组生效，组外工具不受影响（run_shell 仍在）", () => {
    setHostedToolAvailabilityOverride(null);
    const ids = visibleIds();
    expect(ids.has("run_shell")).toBe(true);
    expect(ids.has("ssh_exec")).toBe(false);
  });

  it("mode 过滤链同样生效（getEnabledToolsForMode 与总目录一致）", () => {
    setHostedToolAvailabilityOverride({ storage: true });
    const work = new Set(toolRegistry.getEnabledToolsForMode("work").map((t) => t.id));
    expect(work.has("cloud_profiles")).toBe(true);
    expect(work.has("ssh_exec")).toBe(false);
  });

  it("配置态真实路径：保存/恢复 settings 标记后对应组可见（不依赖 override 或宿主进程）", () => {
    setHostedToolConfigured({ ssh: false, storage: false });
    expect(visibleIds().has("ssh_exec")).toBe(false);
    expect(visibleIds().has("ssh_profile_save")).toBe(true);
    restoreHostedToolConfiguredFromSettings(true, false);
    const ids = visibleIds();
    for (const id of GROUPS.ssh) expect(ids.has(id), id).toBe(true);
    expect(ids.has("cloud_upload")).toBe(false);
    setHostedToolConfigured({ storage: true });
    expect(visibleIds().has("cloud_upload")).toBe(true);
  });

  it("restore 直接按持久值赋值：持久 false 会清掉内存残留（P1 粘滞修复）", () => {
    setHostedToolConfigured({ ssh: true, storage: true });
    restoreHostedToolConfiguredFromSettings(false, false);
    expect(getHostedToolConfiguredSnapshot()).toEqual({ ssh: false, storage: false });
    const ids = visibleIds();
    for (const id of [...SSH_RUNTIME, ...GROUPS.storage]) expect(ids.has(id), id).toBe(false);
    // 配置入口仍可见，可重新配置
    for (const id of SSH_CONFIG) expect(ids.has(id), id).toBe(true);
  });
});

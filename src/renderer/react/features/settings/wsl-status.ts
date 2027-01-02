import type { WslDiscoveryResult, WslVersionKind } from "../../../../shared/wsl-types";

export interface WslDetectionState {
  executable: string | null;
  distros: string[];
  version: WslVersionKind;
  wsl1Only: boolean;
}

export type WslStatusKey =
  | "wslDetecting"
  | "wslNotDetected"
  | "wslNoDistro"
  | "wslOutdated"
  | "wsl1Only"
  | "wslDistroDescription";

export function emptyWslDetectionState(): WslDetectionState {
  return { executable: null, distros: [], version: "unknown", wsl1Only: false };
}

/** IPC 返回值归一化；缺失/非法字段回退到未检测态，避免渲染层把异常响应当成可用 WSL。 */
export function toWslDetectionState(result: Partial<WslDiscoveryResult> | null | undefined): WslDetectionState {
  return {
    executable: typeof result?.executable === "string" ? result.executable : null,
    distros: Array.isArray(result?.distros) ? result.distros : [],
    version: result?.version === "store" || result?.version === "inbox-legacy"
      ? result.version
      : "unknown",
    wsl1Only: result?.wsl1Only === true,
  };
}

/**
 * 设置页 WSL 状态文案分档（IKKNG7）：
 * 检测中 → 未检测（安装指引）→ 无发行版（安装指引）→ 版本过低（升级指引）→ 仅 WSL1（升级 WSL2 指引）→ 正常。
 * 检测进行中优先返回过渡态，避免首次探测未返回时把初始空态误报为“未检测到 WSL”。
 */
export function resolveWslStatusKey(state: WslDetectionState, detecting = false): WslStatusKey {
  if (detecting) return "wslDetecting";
  if (state.executable === null) return "wslNotDetected";
  if (state.distros.length === 0) return "wslNoDistro";
  if (state.version === "inbox-legacy") return "wslOutdated";
  if (state.wsl1Only) return "wsl1Only";
  return "wslDistroDescription";
}

/** 只有找不到 wsl.exe 或无任何发行版才禁用下拉；旧内置版/WSL1 仍支持 `wsl -d <distro>`。 */
export function isWslSelectDisabled(state: WslDetectionState): boolean {
  return state.executable === null || state.distros.length === 0;
}

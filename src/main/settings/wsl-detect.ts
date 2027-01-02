import type { WslDiscoveryResult } from "../../shared/wsl-types";
import {
  discoverWsl,
  resetWslDiscoveryCache,
  type WslDiscovery,
} from "../orchestrator/wsl-runtime";

export interface WslDetectDependencies {
  resetCache: () => void;
  discover: () => Promise<WslDiscovery>;
}

const defaultDependencies: WslDetectDependencies = {
  resetCache: resetWslDiscoveryCache,
  discover: discoverWsl,
};

/**
 * `settings:wsl-detect` IPC 处理：仅当渲染层显式传 `force === true` 时才清空 30s 缓存
 * （字符串 "true"/1/false/undefined 均不跳过缓存），再探测并投影为设置页所需字段。
 */
export async function handleWslDetect(
  force: unknown,
  dependencies: Partial<WslDetectDependencies> = {},
): Promise<WslDiscoveryResult> {
  const deps = { ...defaultDependencies, ...dependencies };
  if (force === true) deps.resetCache();
  const discovery = await deps.discover();
  return {
    executable: discovery.executable,
    distros: discovery.distros,
    version: discovery.version,
    wsl1Only: discovery.wsl1Only,
  };
}

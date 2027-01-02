import { describe, expect, it, vi } from "vitest";
import { handleWslDetect } from "./wsl-detect";

const DISCOVERY = {
  executable: "C:\\Windows\\System32\\wsl.exe",
  distros: ["Ubuntu"],
  version: "store" as const,
  wsl1Only: false,
};

describe("handleWslDetect", () => {
  it("force === true 时先清缓存再探测，并投影设置页字段", async () => {
    const resetCache = vi.fn();
    const discover = vi.fn(async () => DISCOVERY);
    await expect(handleWslDetect(true, { resetCache, discover })).resolves.toEqual({
      executable: DISCOVERY.executable,
      distros: DISCOVERY.distros,
      version: DISCOVERY.version,
      wsl1Only: DISCOVERY.wsl1Only,
    });
    expect(resetCache).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it.each([false, undefined, null, "true", 1, {}])("force=%p 非严格 true 时不清缓存", async (force) => {
    const resetCache = vi.fn();
    const discover = vi.fn(async () => DISCOVERY);
    await handleWslDetect(force, { resetCache, discover });
    expect(resetCache).not.toHaveBeenCalled();
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it("缺失字段时 discover 原样传给调用方（由渲染层归一化）", async () => {
    const discover = vi.fn(async () => ({
      executable: null,
      distros: [],
      version: "unknown" as const,
      wsl1Only: false,
    }));
    await expect(handleWslDetect(false, { resetCache: vi.fn(), discover })).resolves.toEqual({
      executable: null,
      distros: [],
      version: "unknown",
      wsl1Only: false,
    });
  });
});

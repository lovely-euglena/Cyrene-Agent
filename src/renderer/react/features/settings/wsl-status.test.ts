import { describe, expect, it } from "vitest";
import {
  emptyWslDetectionState,
  isWslSelectDisabled,
  resolveWslStatusKey,
  toWslDetectionState,
  type WslDetectionState,
} from "./wsl-status";

function state(overrides: Partial<WslDetectionState> = {}): WslDetectionState {
  return {
    executable: "C:\\Windows\\System32\\wsl.exe",
    distros: ["Ubuntu"],
    version: "store",
    wsl1Only: false,
    ...overrides,
  };
}

describe("wsl-status 五态选择", () => {
  it("检测中优先于初始空态；随后五态：未检测 / 无发行版 / 版本过低 / 仅 WSL1 / 正常", () => {
    expect(resolveWslStatusKey(emptyWslDetectionState(), true)).toBe("wslDetecting");
    expect(resolveWslStatusKey(state(), true)).toBe("wslDetecting");
    expect(resolveWslStatusKey(state({ executable: null }))).toBe("wslNotDetected");
    expect(resolveWslStatusKey(state({ distros: [] }))).toBe("wslNoDistro");
    expect(resolveWslStatusKey(state({ version: "inbox-legacy", wsl1Only: true }))).toBe("wslOutdated");
    expect(resolveWslStatusKey(state({ version: "unknown", wsl1Only: true }))).toBe("wsl1Only");
    expect(resolveWslStatusKey(state())).toBe("wslDistroDescription");
  });

  it("仅未检测或无发行版禁用下拉；旧内置版/WSL1 仍可选发行版", () => {
    expect(isWslSelectDisabled(state({ executable: null }))).toBe(true);
    expect(isWslSelectDisabled(state({ distros: [] }))).toBe(true);
    expect(isWslSelectDisabled(state({ version: "inbox-legacy" }))).toBe(false);
    expect(isWslSelectDisabled(state({ wsl1Only: true }))).toBe(false);
    expect(isWslSelectDisabled(state())).toBe(false);
  });

  it("IPC 返回值归一化：缺失/非法字段回退未检测态", () => {
    expect(toWslDetectionState(undefined)).toEqual(emptyWslDetectionState());
    expect(toWslDetectionState({
      executable: "C:\\wsl.exe",
      distros: ["Ubuntu"],
      version: "bogus" as never,
      wsl1Only: true,
    })).toEqual({
      executable: "C:\\wsl.exe",
      distros: ["Ubuntu"],
      version: "unknown",
      wsl1Only: true,
    });
    expect(toWslDetectionState({
      executable: null,
      distros: "bad" as never,
      version: "store",
      wsl1Only: "true" as never,
    })).toEqual({
      executable: null,
      distros: [],
      version: "store",
      wsl1Only: false,
    });
  });
});

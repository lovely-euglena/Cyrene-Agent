// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WslDiscoveryResult } from "../../../../shared/wsl-types";

vi.mock("../../i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key, locale: "zh-CN" }),
}));

import { PreferencesSettingsPanel } from "./PreferencesSettingsPanel";

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })),
  });
}

const roots: Root[] = [];

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installSettings(detectWsl: (force?: boolean) => Promise<WslDiscoveryResult>) {
  const settings = {
    getGeneral: vi.fn(async () => ({ wslEnabled: true, wslDistro: "" })),
    channelsGetStatus: vi.fn(async () => ({})),
    detectPandoc: vi.fn(async () => ({ ok: false })),
    detectWsl: vi.fn(detectWsl),
    restartWsl: vi.fn(async () => ({ ok: true })),
    saveGeneral: vi.fn(async () => ({})),
    openMusicWindow: vi.fn(async () => true),
    openCustomStylePrompt: vi.fn(async () => ({ ok: true })),
  };
  Object.assign(window, { settings });
  return settings;
}

async function renderPanel(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(createElement(PreferencesSettingsPanel));
    await flush();
  });
  await act(async () => { await flush(); });
  return host;
}

function wslStatusKey(host: ParentNode): string {
  const row = Array.from(host.querySelectorAll<HTMLElement>(".cy-settings-row"))
    .find((item) => item.querySelector("strong")?.textContent?.trim() === "settingsPage.preferences.wslDistro");
  return row?.querySelector(".cy-settings-row__copy span")?.textContent?.trim() ?? "";
}

function wslSelect(host: ParentNode): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>('button[aria-label="settingsPage.preferences.wslDistro"]');
}

function buttonByText(host: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
    .find((item) => item.textContent?.trim() === text);
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.length = 0;
  document.body.innerHTML = "";
  delete (window as Window & { settings?: unknown }).settings;
  vi.restoreAllMocks();
});

describe("PreferencesSettingsPanel WSL 检测", () => {
  const cases: Array<[string, WslDiscoveryResult, string, boolean]> = [
    ["未检测", { executable: null, distros: [], version: "unknown", wsl1Only: false }, "wslNotDetected", true],
    ["无发行版", { executable: "C:\\wsl.exe", distros: [], version: "store", wsl1Only: false }, "wslNoDistro", true],
    ["版本过低", { executable: "C:\\wsl.exe", distros: ["Ubuntu"], version: "inbox-legacy", wsl1Only: false }, "wslOutdated", false],
    ["仅 WSL1", { executable: "C:\\wsl.exe", distros: ["Ubuntu"], version: "store", wsl1Only: true }, "wsl1Only", false],
    ["正常", { executable: "C:\\wsl.exe", distros: ["Ubuntu"], version: "store", wsl1Only: false }, "wslDistroDescription", false],
  ];

  for (const [name, result, expectedKey, disabled] of cases) {
    it(`五态展示：${name}`, async () => {
      installSettings(async () => result);
      const host = await renderPanel();
      expect(wslStatusKey(host)).toBe(`settingsPage.preferences.${expectedKey}`);
      expect(wslSelect(host)?.disabled).toBe(disabled);
    });
  }

  it("首次探测未完成时显示检测中过渡态，不提前显示未检测安装指引", async () => {
    const pending = deferred<WslDiscoveryResult>();
    const settings = installSettings(() => pending.promise);
    const host = await renderPanel();
    expect(settings.detectWsl).toHaveBeenCalledWith(false);
    expect(wslStatusKey(host)).toBe("settingsPage.preferences.wslDetecting");
    expect(wslSelect(host)?.disabled).toBe(true);

    await act(async () => {
      pending.resolve({
        executable: "C:\\wsl.exe",
        distros: ["Ubuntu"],
        version: "store",
        wsl1Only: false,
      });
      await flush();
    });
    expect(wslStatusKey(host)).toBe("settingsPage.preferences.wslDistroDescription");
    expect(wslSelect(host)?.disabled).toBe(false);
  });

  it("重新检测按钮传 force=true，异常时重置为未检测并禁用下拉", async () => {
    const settings = installSettings(async () => ({
      executable: "C:\\wsl.exe",
      distros: ["Ubuntu"],
      version: "store",
      wsl1Only: false,
    }));
    const host = await renderPanel();
    expect(wslStatusKey(host)).toBe("settingsPage.preferences.wslDistroDescription");
    expect(wslSelect(host)?.disabled).toBe(false);

    settings.detectWsl.mockRejectedValueOnce(new Error("detect failed"));
    await act(async () => {
      buttonByText(host, "settingsPage.preferences.wslDetect").click();
      await flush();
    });
    expect(settings.detectWsl).toHaveBeenLastCalledWith(true);
    expect(wslStatusKey(host)).toBe("settingsPage.preferences.wslNotDetected");
    expect(wslSelect(host)?.disabled).toBe(true);
  });

  it("乱序响应只允许最新一次探测覆盖：重启触发的新探测被旧响应迟到还原时仍保持新结果", async () => {
    const first = deferred<WslDiscoveryResult>();
    const second = deferred<WslDiscoveryResult>();
    const settings = installSettings(() => first.promise);
    settings.detectWsl.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const host = await renderPanel();
    expect(settings.detectWsl).toHaveBeenCalledWith(false);

    // 初始探测未完成时通过「重启 WSL」触发第二次探测（force=true）
    await act(async () => {
      buttonByText(host, "settingsPage.preferences.wslRestart").click();
      await flush();
    });
    expect(settings.detectWsl).toHaveBeenNthCalledWith(2, true);

    await act(async () => {
      second.resolve({
        executable: "C:\\wsl.exe",
        distros: ["Ubuntu"],
        version: "store",
        wsl1Only: false,
      });
      await flush();
    });
    expect(wslStatusKey(host)).toBe("settingsPage.preferences.wslDistroDescription");

    await act(async () => {
      first.resolve({
        executable: "C:\\wsl.exe",
        distros: ["Ubuntu"],
        version: "inbox-legacy",
        wsl1Only: false,
      });
      await flush();
    });
    expect(wslStatusKey(host)).toBe("settingsPage.preferences.wslDistroDescription");
    expect(wslSelect(host)?.disabled).toBe(false);
  });
});

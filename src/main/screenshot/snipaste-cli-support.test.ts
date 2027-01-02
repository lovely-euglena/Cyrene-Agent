import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultReadVersion,
  detectSnipasteCliSupport,
  isBlockCapableVersion,
  isQuickExit,
  parseSnipasteVersion,
} from "./snipaste-cli-support";

const execFileMock = vi.hoisted(() => vi.fn());
const statSyncMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execFileMock }));
vi.mock("node:fs", () => ({ statSync: statSyncMock }));

const originalPlatform = process.platform;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

afterEach(() => {
  setPlatform(originalPlatform);
  execFileMock.mockReset();
  statSyncMock.mockReset();
});

describe("defaultReadVersion（默认实现可达性，!180 P0）", () => {
  it("走 PowerShell FileVersionInfo 读 ProductVersion+FileVersion，默认实现让 2.11+/2.11 以下判定生效", async () => {
    setPlatform("win32");
    execFileMock.mockImplementationOnce((...args: any[]) => {
      const [file, argv, options, callback] = args;
      expect(file).toBe("powershell");
      expect(argv).toContain("-NoProfile");
      expect(argv.join(" ")).toContain("ProductVersion");
      expect(argv.join(" ")).toContain("FileVersion");
      expect(options).toMatchObject({ timeout: 3000, windowsHide: true });
      callback(null, "2.11.3 2.11.3\r\n");
    });

    await expect(detectSnipasteCliSupport("C:\\test\\snip-default-stable.exe")).resolves.toBe("supported");

    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](null, "2.8.8 Beta\r\n");
    });
    await expect(detectSnipasteCliSupport("C:\\test\\snip-default-beta.exe")).resolves.toBe("unsupported");
  });

  it("同一 exe 只读一次子进程（缓存）；读取失败/非 Windows → unknown", async () => {
    setPlatform("win32");
    execFileMock.mockImplementation((...args: any[]) => {
      args[3](null, "2.11.3\r\n");
    });
    await expect(defaultReadVersion("C:\\test\\snip-cache.exe")).resolves.toBe("2.11.3");
    await expect(defaultReadVersion("C:\\test\\snip-cache.exe")).resolves.toBe("2.11.3");
    expect(execFileMock).toHaveBeenCalledTimes(1);

    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](new Error("timeout"), "");
    });
    await expect(detectSnipasteCliSupport("C:\\test\\snip-fail.exe")).resolves.toBe("unknown");

    execFileMock.mockClear();
    setPlatform("linux");
    await expect(detectSnipasteCliSupport("C:\\test\\snip-linux.exe")).resolves.toBe("unknown");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("读取失败不缓存，下次调用重试；并发预检共享同一个 in-flight 子进程（审查 !180 P2-1）", async () => {
    setPlatform("win32");
    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](new Error("timeout"), "");
    });
    const path = "C:\\test\\snip-retry.exe";
    await expect(defaultReadVersion(path)).resolves.toBeNull();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // 失败后重试仍会拉起子进程并成功写入缓存
    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](null, "2.11.3\r\n");
    });
    await expect(detectSnipasteCliSupport(path)).resolves.toBe("supported");
    expect(execFileMock).toHaveBeenCalledTimes(2);

    // 并发调用共享同一个 in-flight Promise，只起一次子进程
    const concurrent = "C:\\test\\snip-concurrent.exe";
    let finish: ((err: Error | null, stdout: string) => void) | undefined;
    execFileMock.mockImplementationOnce((...args: any[]) => {
      finish = (err, stdout) => args[3](err, stdout);
    });
    const first = defaultReadVersion(concurrent);
    const second = defaultReadVersion(concurrent);
    await Promise.resolve();
    expect(execFileMock).toHaveBeenCalledTimes(3);
    finish!(null, "2.11.3 Beta\r\n");
    await expect(first).resolves.toBe("2.11.3 Beta");
    await expect(second).resolves.toBe("2.11.3 Beta");
    expect(execFileMock).toHaveBeenCalledTimes(3);

    // 成功后命中缓存，不再起子进程
    await expect(defaultReadVersion(concurrent)).resolves.toBe("2.11.3 Beta");
    expect(execFileMock).toHaveBeenCalledTimes(3);
  });

  it("缓存按 exe mtime 失效：运行期间升级 Snipaste 后重读版本（复审 P2-1）", async () => {
    setPlatform("win32");
    const exe = "C:\\test\\snip-upgrade.exe";
    statSyncMock.mockReturnValue({ mtimeMs: 1000 });
    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](null, "2.10.8 2.10.8\r\n");
    });
    await expect(detectSnipasteCliSupport(exe)).resolves.toBe("unsupported");
    await expect(detectSnipasteCliSupport(exe)).resolves.toBe("unsupported");
    expect(execFileMock).toHaveBeenCalledTimes(1);

    statSyncMock.mockReturnValue({ mtimeMs: 2000 });
    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](null, "2.11.3 2.11.3\r\n");
    });
    await expect(detectSnipasteCliSupport(exe)).resolves.toBe("supported");
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });
});

describe("parseSnipasteVersion / isBlockCapableVersion", () => {
  it("解析 PowerShell 组合串、Beta 后缀、四段版本；无效文本返回 null", () => {
    expect(parseSnipasteVersion("2.11.3 2.11.3")).toEqual({ major: 2, minor: 11, patch: 3 });
    expect(parseSnipasteVersion("2.8.8 Beta")).toEqual({ major: 2, minor: 8, patch: 8 });
    expect(parseSnipasteVersion("beta 2.8.8")).toEqual({ major: 2, minor: 8, patch: 8 });
    expect(parseSnipasteVersion("2.11")).toEqual({ major: 2, minor: 11, patch: 0 });
    expect(parseSnipasteVersion("2.11.3.0")).toEqual({ major: 2, minor: 11, patch: 3 });
    expect(parseSnipasteVersion("Unknown")).toBeNull();
    expect(parseSnipasteVersion("")).toBeNull();
    expect(parseSnipasteVersion(null)).toBeNull();
  });

  it("阈值 2.11：>= 2.11 支持 --block，< 2.11 不支持", () => {
    expect(isBlockCapableVersion({ major: 2, minor: 11, patch: 0 })).toBe(true);
    expect(isBlockCapableVersion({ major: 2, minor: 11, patch: 3 })).toBe(true);
    expect(isBlockCapableVersion({ major: 3, minor: 0, patch: 0 })).toBe(true);
    expect(isBlockCapableVersion({ major: 2, minor: 10, patch: 8 })).toBe(false);
    expect(isBlockCapableVersion({ major: 1, minor: 90, patch: 0 })).toBe(false);
  });
});

describe("detectSnipasteCliSupport", () => {
  const read = (version: string | null) => (path: string) => {
    void path;
    return version;
  };

  it("最新稳定版/2.11+（无 Beta 标记）→ supported；Beta 标记不再参与判定", async () => {
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.11.3 2.11.3"))).resolves.toBe("supported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.11"))).resolves.toBe("supported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.11.0 Beta"))).resolves.toBe("supported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("3.0.0"))).resolves.toBe("supported");
  });

  it("低于 2.11（含旧 Beta）→ unsupported（旧 Beta 也不认识 --block）", async () => {
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.10.8"))).resolves.toBe("unsupported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.8.8"))).resolves.toBe("unsupported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("1.0.0"))).resolves.toBe("unsupported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.8.8 Beta"))).resolves.toBe("unsupported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("beta 2.8.8"))).resolves.toBe("unsupported");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.8.8-BETA"))).resolves.toBe("unsupported");
  });

  it("版本缺失/空白/无法解析/读取异常 → unknown（走行为探测兜底）", async () => {
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read(null))).resolves.toBe("unknown");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read(""))).resolves.toBe("unknown");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("   "))).resolves.toBe("unknown");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("Unknown"))).resolves.toBe("unknown");
    const throwing = () => {
      throw new Error("boom");
    };
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", throwing)).resolves.toBe("unknown");
  });
});

describe("isQuickExit", () => {
  it("1.5s 内退出 = 秒退（参数被拒特征）；正常选区交互不命中", () => {
    expect(isQuickExit(0)).toBe(true);
    expect(isQuickExit(1499)).toBe(true);
    expect(isQuickExit(1500)).toBe(false);
    expect(isQuickExit(60_000)).toBe(false);
  });
});

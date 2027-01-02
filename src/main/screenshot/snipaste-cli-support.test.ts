import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultReadVersion, detectSnipasteCliSupport, isQuickExit } from "./snipaste-cli-support";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execFileMock }));

const originalPlatform = process.platform;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

afterEach(() => {
  setPlatform(originalPlatform);
  execFileMock.mockReset();
});

describe("defaultReadVersion（默认实现可达性，!180 P0）", () => {
  it("走 PowerShell FileVersionInfo 读 ProductVersion+FileVersion，默认实现让 stable/beta 判定生效", async () => {
    setPlatform("win32");
    execFileMock.mockImplementationOnce((...args: any[]) => {
      const [file, argv, options, callback] = args;
      expect(file).toBe("powershell");
      expect(argv).toContain("-NoProfile");
      expect(argv.join(" ")).toContain("ProductVersion");
      expect(argv.join(" ")).toContain("FileVersion");
      expect(options).toMatchObject({ timeout: 3000, windowsHide: true });
      callback(null, "2.8.8 2.8.8.0\r\n");
    });

    await expect(detectSnipasteCliSupport("C:\\test\\snip-default-stable.exe")).resolves.toBe("stable");

    execFileMock.mockImplementationOnce((...args: any[]) => {
      args[3](null, "2.8.8 Beta\r\n");
    });
    await expect(detectSnipasteCliSupport("C:\\test\\snip-default-beta.exe")).resolves.toBe("beta");
  });

  it("同一 exe 只读一次子进程（缓存）；读取失败/非 Windows → unknown", async () => {
    setPlatform("win32");
    execFileMock.mockImplementation((...args: any[]) => {
      args[3](null, "2.8.8\r\n");
    });
    await expect(defaultReadVersion("C:\\test\\snip-cache.exe")).resolves.toBe("2.8.8");
    await expect(defaultReadVersion("C:\\test\\snip-cache.exe")).resolves.toBe("2.8.8");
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
      args[3](null, "2.8.8\r\n");
    });
    await expect(detectSnipasteCliSupport(path)).resolves.toBe("stable");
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
    finish!(null, "2.8.8 Beta\r\n");
    await expect(first).resolves.toBe("2.8.8 Beta");
    await expect(second).resolves.toBe("2.8.8 Beta");
    expect(execFileMock).toHaveBeenCalledTimes(3);

    // 成功后命中缓存，不再起子进程
    await expect(defaultReadVersion(concurrent)).resolves.toBe("2.8.8 Beta");
    expect(execFileMock).toHaveBeenCalledTimes(3);
  });
});

describe("detectSnipasteCliSupport", () => {
  const read = (version: string | null) => (path: string) => {
    void path;
    return version;
  };

  it("Beta 标记（不区分大小写、ProductVersion/FileVersion 混排）→ beta", async () => {
    // !180：detectSnipasteCliSupport 异步化（defaultReadVersion 走 PowerShell 子进程）——断言补 await
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.8.8 Beta"))).resolves.toBe("beta");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("beta 2.8.8"))).resolves.toBe("beta");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.8.8-BETA"))).resolves.toBe("beta");
  });

  it("有版本但无 Beta 标记 → stable", async () => {
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("2.8.8"))).resolves.toBe("stable");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("1.0.0"))).resolves.toBe("stable");
  });

  it("版本缺失/空白/读取异常 → unknown（走行为探测兜底）", async () => {
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read(null))).resolves.toBe("unknown");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read(""))).resolves.toBe("unknown");
    await expect(detectSnipasteCliSupport("C:\\snip\\Snipaste.exe", read("   "))).resolves.toBe("unknown");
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

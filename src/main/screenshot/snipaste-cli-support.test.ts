import { describe, expect, it } from "vitest";
import { detectSnipasteCliSupport, isQuickExit } from "./snipaste-cli-support";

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

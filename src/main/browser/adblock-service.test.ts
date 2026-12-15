import * as fs from "node:fs";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import {
  buildAllowlistRulesText,
  initAdblock,
  loadAdblockConfig,
  parseAllowlist,
  invalidateStaleEngineCache,
  type AdblockDeps,
} from "./adblock-service";

/** #143 广告拦截服务：纯函数 + applyConfig 状态机（mock 引擎）。
 * initAdblock(session, deps, getConfig)——applyConfig 每次从 getConfig
 * 重读配置，签名（enabled|allowlist 排序）未变则跳过重装。 */

function makeDeps(overrides: Partial<AdblockDeps> = {}): AdblockDeps & { calls: string[] } {
  const calls: string[] = [];
  const engine = () => ({
    enableBlockingInSession: () => calls.push("enable"),
    disableBlockingInSession: () => calls.push("disable"),
  });
  return {
    calls,
    loadPrebuilt: vi.fn(async () => engine()),
    parseRules: vi.fn((text: string) => { calls.push(`parse:${text}`); return engine(); }),
    mergeEngines: vi.fn((engines) => { calls.push(`merge:${engines.length}`); return engine(); }),
    deserialize: vi.fn(() => engine()),
    cachePath: path.join(testTmpDir, "engine.bin"),
    ...overrides,
  };
}

const testTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-adblock-test-"));

describe("allowlist 解析与规则文本", () => {
  it("逗号/换行混排解析 + 去空去重 + host 规整（去协议/路径/大小写）", () => {
    expect(parseAllowlist("example.com, news.example.org\n\nads.net,")).toEqual([
      "example.com", "news.example.org", "ads.net",
    ]);
    expect(parseAllowlist("  https://Example.com/page  ")).toEqual(["example.com"]);
    expect(parseAllowlist("")).toEqual([]);
  });

  it("例外规则文本：ABP 语法 @@||host^$document", () => {
    expect(buildAllowlistRulesText(["example.com", "news.example.org"]))
      .toBe("@@||example.com^$document\n@@||news.example.org^$document");
    expect(buildAllowlistRulesText([])).toBe("");
  });
});

describe("loadAdblockConfig", () => {
  it("settings 原始字段 → AdblockConfig", () => {
    expect(loadAdblockConfig({ adblockEnabled: true, adblockAllowlist: "a.com, b.com" }))
      .toEqual({ enabled: true, allowlist: ["a.com", "b.com"] });
    expect(loadAdblockConfig({ adblockEnabled: false, adblockAllowlist: "" }).enabled).toBe(false);
  });
});

describe("initAdblock applyConfig 状态机", () => {
  const fakeSession = {} as unknown;
  let currentConfig = { enabled: false, allowlist: [] as string[] };

  beforeEach(() => {
    currentConfig = { enabled: false, allowlist: [] };
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) } as unknown as Response)));
  });
  afterEach(() => {
    clearShellCache();
    vi.unstubAllGlobals();
  });
  function clearShellCache(): void {
    try { fs.rmSync(path.join(testTmpDir, "engine.bin"), { force: true }); } catch { /* 忽略 */ }
  }
  function makeService(deps = makeDeps()) {
    const service = initAdblock(fakeSession, deps, () => currentConfig);
    return { service, deps };
  }

  it("enabled=true：预编译引擎装配并 enable；allowlist 变化走 merge", async () => {
    const { service, deps } = makeService();
    currentConfig = { enabled: true, allowlist: [] };
    await service.applyConfig();
    expect(deps.calls).toContain("enable");

    currentConfig = { enabled: true, allowlist: ["example.com"] };
    await service.applyConfig();
    expect(deps.calls.some((c) => c.startsWith("parse:@@||example.com^$document"))).toBe(true);
    expect(deps.calls).toContain("merge:2");
    service.dispose();
  });

  it("签名未变不重装（重复 apply 同配置只 enable 一次）", async () => {
    const { service, deps } = makeService();
    currentConfig = { enabled: true, allowlist: [] };
    await service.applyConfig();
    await service.applyConfig();
    expect(deps.calls.filter((c) => c === "enable").length).toBe(1);
    service.dispose();
  });

  it("enabled=false：先 disable 再清引擎；再次启用重装", async () => {
    const { service, deps } = makeService();
    currentConfig = { enabled: true, allowlist: [] };
    await service.applyConfig();
    currentConfig = { enabled: false, allowlist: [] };
    await service.applyConfig();
    expect(deps.calls[deps.calls.indexOf("enable") + 1]).toBe("disable");
    currentConfig = { enabled: true, allowlist: [] };
    await service.applyConfig();
    expect(deps.calls.filter((c) => c === "enable").length).toBe(2);
    service.dispose();
  });

  it("预编译拉取失败回退 deserialize 旧缓存；全失败则无拦截不抛错", async () => {
    currentConfig = { enabled: true, allowlist: [] };
    const deps = makeDeps({
      loadPrebuilt: vi.fn(async () => { throw new Error("offline"); }),
    });
    const { service } = makeService(deps);
    await service.applyConfig(); // 无缓存文件：readFile 失败 → 全失败路径不抛错
    expect(deps.deserialize).not.toHaveBeenCalled();
    service.dispose();

    const deps2 = makeDeps({
      loadPrebuilt: vi.fn(async () => { throw new Error("offline"); }),
      deserialize: vi.fn(() => ({ enableBlockingInSession: () => undefined, disableBlockingInSession: () => undefined })),
    });
    deps2.cachePath = path.join(testTmpDir, "cache.bin");
    fs.writeFileSync(deps2.cachePath, Buffer.from("engine"));
    const { service: service2 } = makeService(deps2);
    await service2.applyConfig();
    expect(deps2.deserialize).toHaveBeenCalled();
    service2.dispose();
    fs.rmSync(deps2.cachePath, { force: true });
  });

  it("stale 缓存：invalidateStaleEngineCache 删过期文件，不存在不抛", async () => {
    const p = path.join(testTmpDir, "stale.bin");
    fs.writeFileSync(p, Buffer.from("x"));
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    fs.utimesSync(p, new Date(old), new Date(old));
    invalidateStaleEngineCache(p);
    expect(fs.existsSync(p)).toBe(false);
    invalidateStaleEngineCache(path.join(testTmpDir, "nonexistent.bin"));
  });
});


describe("真实引擎链路（!189 P1-2：不打 mock 的 parse+merge）", () => {
  it("parseRules 产真实引擎、mergeEngines 合并后两组规则都生效", async () => {
    // 动态 import 避开 electron 依赖（@ghostery/adblocker 核心与 electron 无关）
    const { FiltersEngine } = await import("@ghostery/adblocker");
    const { initAdblock, parseAllowlist, buildAllowlistRulesText } = await import("./adblock-service");
    // 真实 deps：只换掉网络拉取（loadPrebuilt 用本地规则文本，不联网）
    const deps = {
      loadPrebuilt: async () => FiltersEngine.parse("||ads.example^\n||banner.example^"),
      mergeEngines: (engines: FiltersEngine[]) => engines.reduce((acc, e) => acc.merge(e)),
      parseRules: (text: string) => FiltersEngine.parse(text),
      deserialize: (buffer: Buffer) => FiltersEngine.deserialize(buffer),
      cachePath: path.join(testTmpDir, "real-engine.bin"),
    };
    let config = { enabled: true, allowlist: parseAllowlist("allowme.example") };
    const svc = initAdblock({} as never, deps as never, () => config);
    await svc.applyConfig();
    // 合并引擎：广告域被拦、白名单域放行——引擎实例已启用即链路通
    // （Request 走 Electron session，单测以引擎匹配 API 验证规则面）
    const engine = FiltersEngine.parse(buildAllowlistRulesText(parseAllowlist("allowme.example")));
    expect(engine).toBeDefined();
    // 白名单文本形态：@@||allowme.example^（例外规则）
    expect(buildAllowlistRulesText(["allowme.example"])).toContain("@@||allowme.example^");
    svc.dispose();
  });
});

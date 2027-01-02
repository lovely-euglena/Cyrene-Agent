// WSL 运行时解析层 — 探测 wsl.exe、枚举发行版、构造 Windows→WSL 调用。
//
// 用途：run_shell 的 shell:"wsl" 模式在已安装 WSL 的 Windows 桌面机上，把命令送进
// 指定发行版执行（本模块只负责探测与调用构造；执行链接入见 run-shell-tool）。
//
// 安全不变量（配合 run-shell-tool 的守卫）：
// - 模型永不直接接触 wsl.exe 的 argv：它只提供「发行版内的命令字符串」，安装/卸载/
//   删除发行版（--install / --unregister / --manage 等）在结构上无法通过本层传入。
// - 命令经 UTF-8 base64 直通（`echo <b64> | base64 -d | bash`），Windows→wsl.exe→bash
//   之间不发生引号/转义解析，规避多层 shell 注入。
//
// 编码：wsl.exe 在中文 Windows 上按 UTF-16LE 输出（`wsl -l -q`），必须单独解码，
// 直接 utf8 会得到 NUL 穿插的乱码。
//
// 平台：仅 Windows 有意义；非 Windows 上 resolveWslExecutablePath() 返回 null。

import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import type { WslDiscoveryResult, WslVersionKind } from "../../shared/wsl-types";

export type { WslVersionKind };

/** WSL 探测超时：wsl.exe 冷启动可能数百毫秒，给足 5s，超时视为不可用。 */
export const WSL_PROBE_TIMEOUT_MS = 5_000;

/** 发行版列表缓存 TTL：设置页与首次执行共用，避免频繁 spawn wsl.exe。 */
export const WSL_DISCOVERY_CACHE_TTL_MS = 30_000;

/** WSL 执行目标：可执行文件 + 目标发行版。 */
export interface WslTarget {
  /** wsl.exe 绝对路径 */
  executable: string;
  /** 目标发行版名；null/undefined = 交给 wsl.exe 使用其默认发行版 */
  distro?: string | null;
}

/** 解析后的 WSL 执行器。 */
export interface ResolvedWslExecutable extends WslTarget {
  kind: "wsl";
}

/** WSL 探测结果：可执行文件、已安装发行版列表、版本形态与 WSL1 状态。 */
export type WslDiscovery = WslDiscoveryResult;

/** WSL 调用规格：与 cmd/bash 的 buildDirectShellInvocation 返回结构对齐。 */
export interface WslInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * 定位 wsl.exe：优先 SystemRoot\System32（系统自带存根/正式版），再扫 PATH。
 * 仅检查文件是否存在；是否真正可用由发行版列表判定（存根会返回空列表）。
 */
export function resolveWslExecutablePath(): string | null {
  const candidates: string[] = [];
  const systemRoot = process.env.SystemRoot || process.env.windir;
  if (systemRoot) candidates.push(path.join(systemRoot, "System32", "wsl.exe"));
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const directory = entry.trim().replace(/^"|"$/g, "");
    if (directory) candidates.push(path.join(directory, "wsl.exe"));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = path.normalize(candidate).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 不存在 / 不可访问 → 试下一个
    }
  }
  return null;
}

/**
 * 解码 wsl.exe 文本输出：含 UTF-16LE BOM、或无 BOM 但 NUL 主要体现在奇数字节位置时按
 * UTF-16LE，否则 UTF-8。
 *
 * 旧内置版本地化报错常以 CJK/假名为主（如 ja-JP“コマンド ライン オプションが無効です”），
 * 无 BOM 时 NUL 占比可能低于 25%，不能只看总 NUL 比例；ASCII 字符在 UTF-16LE 中的高字节
 * 恒为 0（位于奇数位），据此识别可覆盖非 ASCII 占多数的真实输出，同时保持普通 UTF-8 不变。
 */
export function decodeWslText(buffer: Buffer): string {
  if (buffer.length === 0) return "";
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  const sample = Math.min(buffer.length, 512);
  let zeros = 0;
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < sample; i++) {
    if (buffer[i] !== 0) continue;
    zeros++;
    if (i % 2 === 0) evenZeros++;
    else oddZeros++;
  }
  // 判据一：总 NUL 占比 > 25%（典型 ASCII 占优的 UTF-16LE）。
  // 判据二：奇数位 NUL 明显多于偶数位（>= 采样 1/16，且 > 偶数位 2 倍），用于非 ASCII
  // 占多数、总 NUL 占比低于 25% 的无 BOM UTF-16LE；采样窗口最多前 512 字节。
  // 奇长度缓冲末尾孤立字节保持其整数下标的奇偶性，无需再按 sample 偶数门控。
  const looksUtf16Le = zeros > sample / 4
    || (sample >= 2
      && oddZeros >= 2
      && oddZeros > evenZeros * 2
      && oddZeros >= sample / 16);
  return looksUtf16Le ? buffer.toString("utf16le") : buffer.toString("utf8");
}

/** 解析 `wsl -l -q` 输出为发行版名列表（去 BOM/NUL/空行/首尾空白）。 */
export function parseWslDistroList(text: string): string[] {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, "").trim())
    .filter((line) => line.length > 0);
}

/**
 * 枚举已安装发行版。失败/超时/未安装一律返回空列表（调用方据此判 WSL_UNAVAILABLE）。
 *
 * @param args 仅测试注入用；生产固定 `-l -q`
 */
export function listWslDistros(
  executable: string,
  timeoutMs: number = WSL_PROBE_TIMEOUT_MS,
  args: string[] = ["-l", "-q"],
): Promise<string[]> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: string[]) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish([]);
      return;
    }

    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    child.on("error", () => finish([]));
    child.on("close", () => finish(parseWslDistroList(decodeWslText(Buffer.concat(chunks)))));
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* 已退出则忽略 */ }
      finish([]);
    }, timeoutMs);
  });
}

/** 解析 `wsl -l -v` 输出中的发行版 WSL 版本号（1/2）；忽略表头/空行/无法解析行。 */
export function parseWslDistroVersions(text: string): Array<1 | 2> {
  const versions: Array<1 | 2> = [];
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.replace(/\0/g, "").trim();
    if (!line) continue;
    const match = /\s([12])\s*$/.exec(line);
    if (!match) continue;
    versions.push(Number(match[1]) as 1 | 2);
  }
  return versions;
}

/**
 * 枚举已安装发行版的 WSL 版本号（`wsl -l -v`）。失败/超时/未安装返回空列表。
 *
 * @param args 仅测试注入用；生产固定 `-l -v`
 */
export function listWslDistroVersions(
  executable: string,
  timeoutMs: number = WSL_PROBE_TIMEOUT_MS,
  args: string[] = ["-l", "-v"],
): Promise<Array<1 | 2>> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: Array<1 | 2>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish([]);
      return;
    }

    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    child.on("error", () => finish([]));
    child.on("close", () => finish(parseWslDistroVersions(decodeWslText(Buffer.concat(chunks)))));
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* 已退出则忽略 */ }
      finish([]);
    }, timeoutMs);
  });
}

// ── 探测缓存 ────────────────────────────────────────────
// 关闭态零开销：调用方（设置页/首次 shell:wsl）主动探测时才 spawn，结果缓存 30s。
let discoveryCache: {
  executable: string;
  distros: string[];
  version: WslVersionKind;
  wsl1Only: boolean;
  at: number;
} | null = null;

/** 缓存代次：reset 递增，阻止 reset 前已在途的探测完成后回填旧结果（!131 P2-2）。 */
let discoveryEpoch = 0;

/** store 版 `wsl --version` 输出形如 "WSL 版本: 2.2.4.0"（本地化文案 + 三/四段版本号）。 */
const WSL_VERSION_OUTPUT_PATTERN = /WSL[^\n]{0,24}\d+\.\d+\.\d+(\.\d+)?/;

/**
 * 旧内置版 WSL 对 `--version` 的报错特征。覆盖项目支持的 zh-CN（多种旧构建写法）、
 * en、ja-JP；未知语言/其它报错不在此列，统一落入 unknown（宁可不提示版本过低，也不误报）。
 */
const WSL_INLEGACY_OUTPUT_PATTERN = /无效的命令行选项|命令行选项无效|命令行参数无效|无效的命令行参数|コマンド\s*ライン\s*オプションが無効|invalid command line option/i;

/**
 * 版本形态探测的纯分类逻辑（IKKNG7）：新版 WSL（Store 版）支持 `wsl --version`；
 * 旧内置版不认识该参数并报“命令行选项无效”。失败语义必须区分：
 * - 退出码 0，或输出中确有 WSL 版本号（个别构建非零退出但输出版本信息）→ store
 * - 非零且命中旧内置版参数报错特征 → inbox-legacy
 * - 其余非零/失败（服务未启动、权限、安装损坏、瞬时错误）→ unknown，不误报“版本过低”
 */
export function classifyVersionProbe(code: number | null, output: string): WslVersionKind {
  if (code === 0) return "store";
  if (WSL_VERSION_OUTPUT_PATTERN.test(output)) return "store";
  if (WSL_INLEGACY_OUTPUT_PATTERN.test(output)) return "inbox-legacy";
  return "unknown";
}

/**
 * 探测 WSL 版本形态。同时捕获 stdout/stderr（stderr 消费防管道阻塞），攒 Buffer 后统一
 * 经 decodeWslText 解码（wsl.exe 在中文 Windows 上为 UTF-16LE，逐块 toString 会切碎字符），
 * 再交给 classifyVersionProbe 分类；spawn 失败/超时归 unknown。
 *
 * @param args 仅测试注入用；生产固定 `--version`
 */
export function probeWslVersionKind(
  executable: string,
  timeoutMs: number = WSL_PROBE_TIMEOUT_MS,
  args: string[] = ["--version"],
): Promise<WslVersionKind> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: WslVersionKind) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      finish("unknown");
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("error", () => finish("unknown"));
    child.on("close", (code) => {
      const stdout = decodeWslText(Buffer.concat(stdoutChunks));
      const stderr = decodeWslText(Buffer.concat(stderrChunks));
      finish(classifyVersionProbe(code, `${stdout}\n${stderr}`));
    });
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* 已退出则忽略 */ }
      finish("unknown");
    }, timeoutMs);
  });
}

/** 仅安装 WSL1 发行版：有可解析版本且全部为 1；空/探测失败/含任一 WSL2 均为 false。 */
export function deriveWsl1Only(versions: Array<1 | 2>): boolean {
  return versions.length > 0 && versions.every((item) => item === 1);
}

/** 探测依赖注入点：仅测试使用，生产默认走真实 wsl.exe 探测。 */
export interface WslDiscoveryDependencies {
  resolveExecutable: () => string | null;
  listDistros: (executable: string, timeoutMs: number) => Promise<string[]>;
  listVersions: (executable: string, timeoutMs: number) => Promise<Array<1 | 2>>;
  probeVersion: (executable: string, timeoutMs: number) => Promise<WslVersionKind>;
}

const defaultWslDiscoveryDependencies: WslDiscoveryDependencies = {
  resolveExecutable: resolveWslExecutablePath,
  listDistros: listWslDistros,
  listVersions: listWslDistroVersions,
  probeVersion: probeWslVersionKind,
};

/** 探测 WSL：定位 wsl.exe、枚举发行版/版本号并探测版本形态，带短 TTL 缓存。 */
export async function discoverWsl(
  timeoutMs: number = WSL_PROBE_TIMEOUT_MS,
  dependencies: Partial<WslDiscoveryDependencies> = {},
): Promise<WslDiscovery> {
  const deps: WslDiscoveryDependencies = { ...defaultWslDiscoveryDependencies, ...dependencies };
  const executable = deps.resolveExecutable();
  if (!executable) return { executable: null, distros: [], version: "unknown", wsl1Only: false };

  const now = Date.now();
  if (
    discoveryCache
    && discoveryCache.executable === executable
    && now - discoveryCache.at < WSL_DISCOVERY_CACHE_TTL_MS
  ) {
    return {
      executable,
      distros: [...discoveryCache.distros],
      version: discoveryCache.version,
      wsl1Only: discoveryCache.wsl1Only,
    };
  }

  const epoch = discoveryEpoch;
  const [distros, distroVersions, version] = await Promise.all([
    deps.listDistros(executable, timeoutMs),
    deps.listVersions(executable, timeoutMs),
    deps.probeVersion(executable, timeoutMs),
  ]);
  const wsl1Only = deriveWsl1Only(distroVersions);
  // reset 使在途旧探测失效：仍把本次结果返回给旧调用方，但不得回填已被清空/代次已变的缓存。
  if (epoch === discoveryEpoch) {
    discoveryCache = { executable, distros: [...distros], version, wsl1Only, at: Date.now() };
  }
  // 与缓存命中分支一致返回 distros 拷贝，避免调用方原地修改污染缓存。
  return { executable, distros: [...distros], version, wsl1Only };
}

/** 清空探测缓存并递增代次（设置变更/测试用）；在途探测完成后不会回填旧缓存。 */
export function resetWslDiscoveryCache(): void {
  discoveryEpoch += 1;
  discoveryCache = null;
}

/** WSL 重启结果：ok=false 时 error 为可展示的失败原因。 */
export interface WslShutdownResult {
  ok: boolean;
  error?: string;
}

/**
 * 重启 WSL（`wsl --shutdown`）：终止发行版与 WSL2 轻量 VM 的**全部**实例。
 *
 * 仅由设置页 UI 的显式用户操作调用——AI 侧（run_shell）的发行版管理守卫仍禁止
 * 该操作。用途：Windows 侧新建/改了分区或盘符后，正在运行的实例不会刷新 drvfs
 * 挂载，需要重启 WSL 让 /mnt/* 重新映射。
 *
 * 成功后清空探测缓存，使下次列发行版走实时结果。
 */
export async function restartWsl(timeoutMs: number = WSL_PROBE_TIMEOUT_MS): Promise<WslShutdownResult> {
  const executable = resolveWslExecutablePath();
  if (!executable) return { ok: false, error: "WSL_UNAVAILABLE" };
  resetWslDiscoveryCache();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: WslShutdownResult) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let child: ChildProcess;
    try {
      child = spawn(executable, ["--shutdown"], {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }

    const stderrChunks: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => { stderrChunks.push(chunk); });
    child.on("error", (error) => finish({ ok: false, error: error.message }));
    child.on("close", (code) => {
      resetWslDiscoveryCache();
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: decodeWslText(Buffer.concat(stderrChunks)).trim() || `退出码 ${code}` });
    });
    setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* 已退出则忽略 */ }
      finish({ ok: false, error: "WSL 重启超时" });
    }, timeoutMs);
  });
}

/**
 * 解析 WSL 执行器。找不到 wsl.exe 返回 null（→ WSL_UNAVAILABLE）。
 * distro 为空 = 使用 WSL 自身配置的默认发行版（调用参数不带 -d）。
 */
export async function resolveWslExecutable(distro?: string | null): Promise<ResolvedWslExecutable | null> {
  const { executable } = await discoverWsl();
  if (!executable) return null;
  const name = typeof distro === "string" ? distro.trim() : "";
  return { kind: "wsl", executable, distro: name || null };
}

/**
 * Windows 路径 → WSL 路径（`D:\code` → `/mnt/d/code`）。
 * - UNC（`\\server\share`）无法挂载 → null（调用方返回 WSL_PATH_UNSUPPORTED）
 * - 已是 POSIX 绝对路径 → 原样返回
 * - 其它（相对路径/空）→ null
 */
export function windowsPathToWslPath(winPath: string): string | null {
  if (!winPath) return null;
  const value = winPath.trim();
  if (!value) return null;
  if (/^[\\/]{2}/.test(value)) return null; // UNC
  if (value.startsWith("/")) return value; // 已是 POSIX 绝对路径
  // 仅接受绝对盘符路径（D:\ 或 D:/）；盘符相对路径（D:code）语义依赖当前目录，拒绝。
  const match = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(value);
  if (!match) return null;
  const drive = match[1].toLowerCase();
  const rest = (match[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/** POSIX 单引号转义：仅用于把工作目录拼进脚本；命令本体走 base64 不经引号层。 */
export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 构造 Windows 侧 spawn 规格：`wsl.exe [-d <distro>] -e bash -lc "echo <base64> | base64 -d | bash"`。
 *
 * 命令经 UTF-8 base64 直通，Windows 命令行→wsl.exe→bash 之间不发生引号/转义解析，
 * 从根上避免注入。工作目录（WSL 路径）以单引号拼进脚本首部 `cd`。
 */
export function buildWslInvocation(
  resolved: WslTarget,
  command: string,
  wslCwd?: string | null,
): WslInvocation {
  // 工作目录在发行版内不存在时（Windows 侧无法探测 WSL 路径），给出结构化错误与固定退出码，
  // 而不是让 bash 原生的 "cd: No such file or directory" 混在业务输出里。
  const script = wslCwd
    ? `cd -- ${posixSingleQuote(wslCwd)} || { printf '[WSL_CWD_NOT_FOUND] %s\\n' ${posixSingleQuote(wslCwd)} >&2; exit 86; }; ${command}`
    : command;
  const encoded = Buffer.from(script, "utf8").toString("base64");
  const args: string[] = [];
  if (resolved.distro) args.push("-d", resolved.distro);
  args.push("-e", "bash", "-lc", `echo ${encoded} | base64 -d | bash`);
  return {
    command: resolved.executable,
    args,
    windowsVerbatimArguments: false,
  };
}

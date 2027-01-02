import { execFile } from "node:child_process";
import * as fs from "node:fs";

/**
 * Snipaste 命令行截图支持度（#178 / !180 复审：按最新版本行为核对）。
 *
 * 官方更新日志 v2.11（2025-12-08）新增命令行选项 `--block [SECONDS]`，
 * 稳定版与 Beta 同源，因此不能再拿 "Beta" 字样当支持度判据：
 *   - Snipaste >= 2.11（稳定版或 Beta）：支持 `snip --block -o clipboard`；
 *   - Snipaste <  2.11（含旧 Beta）：不认识 `--block`，发过去本体直接弹
 *     "命令行参数错误"（#172），因此预检直接给可读指引，不再发参数；
 *   - 版本读取失败/无法解析：unknown，交给秒退行为探测兜底。
 *
 * 注：官方文档把 `--block` 标为 PRO 功能；本模块只负责版本能力判定，
 * 非 Pro 许可下的实机行为归 #178 版本矩阵回填确认。
 */
export type SnipasteCliSupport = "supported" | "unsupported" | "unknown";

/** `--block` 自 Snipaste 2.11.0 起提供（v2.11 更新日志）。 */
export const SNIPASTE_BLOCK_MIN_VERSION = { major: 2, minor: 11 } as const;

const QUICK_EXIT_MS = 1500;

/** PE 版本读取缓存：仅缓存成功结果（截图链路高频，预检不重复付费）。
 * 读取失败（超时/被拦截）不落缓存，避免一次偶发失败把本进程判死为 unknown；
 * 并发预检共享同一个 in-flight Promise，不重复拉起 PowerShell（审查 !180 P2-1）。
 * 缓存同时记录 exe mtime：运行期间升级/替换 Snipaste.exe 后下次预检自动重读
 * （审查 !180 复审 P2-1）。 */
const versionCache = new Map<string, { version: string; mtimeMs: number | null }>();
const versionRequests = new Map<string, Promise<string | null>>();

function readExecutableMtimeMs(executable: string): number | null {
  try {
    const stat = fs.statSync(executable);
    return typeof stat?.mtimeMs === "number" ? stat.mtimeMs : null;
  } catch {
    // 文件暂不可达/测试桩路径：退化为按路径缓存，不阻断版本读取
    return null;
  }
}

/** !180 P0 修复：TS 链路生产可用版本读取——恒 null 会让预检不可达。
 * Electron 主进程无读第三方 PE 版本资源的 API（app.getFileVersion 不存在），
 * 改走 PowerShell FileVersionInfo：与 .NET 侧 SnipasteCapture.cs 读取对称。
 * 读不到/超时/非 Windows 返回 null（判 unknown，走秒退行为探测兜底）。 */
export async function defaultReadVersion(executable: string): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const mtimeMs = readExecutableMtimeMs(executable);
  const cached = versionCache.get(executable);
  if (cached && cached.mtimeMs === mtimeMs) return cached.version;
  if (cached) versionCache.delete(executable);

  const inflight = versionRequests.get(executable);
  if (inflight) return inflight;

  const pending = new Promise<string | null>((resolve) => {
    // PowerShell 单引号字面量：路径内 ' 转义为 ''（PowerShell 转义规则）
    const escaped = executable.replace(/'/g, "''");
    execFile(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        // 与 .NET 侧 DetectCliSupport 对齐：ProductVersion + FileVersion 都参与
        // 版本号解析（版本字段可能长短不一）。
        `$v=(Get-Item -LiteralPath '${escaped}').VersionInfo; ($v.ProductVersion + ' ' + $v.FileVersion).Trim()`,
      ],
      { timeout: 3000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const v = String(stdout).trim();
        resolve(v || null);
      },
    );
  }).then((version) => {
    // 仅缓存成功结果；失败留给下次截图重试（审查 !180 P2-1）。
    if (version) versionCache.set(executable, { version, mtimeMs });
    return version;
  }).finally(() => {
    versionRequests.delete(executable);
  });
  versionRequests.set(executable, pending);
  return pending;
}

export interface SnipasteVersion {
  major: number;
  minor: number;
  patch: number;
}

/** 解析 FileVersionInfo 文本中的首个 `major.minor[.patch]`。
 * 兼容 PowerShell 拼接的 `ProductVersion + ' ' + FileVersion`（如 "2.11.3 2.11.3"）、
 * "2.11.3 Beta"、"beta 2.8.8"、"2.11.3.0" 等格式；解析不出返回 null。 */
export function parseSnipasteVersion(version: string | null | undefined): SnipasteVersion | null {
  if (!version) return null;
  const match = /(?:^|[^\d])(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  return { major, minor, patch };
}

/** 版本号是否达到 `--block` 最低要求（2.11.0）。 */
export function isBlockCapableVersion(version: SnipasteVersion): boolean {
  if (version.major !== SNIPASTE_BLOCK_MIN_VERSION.major) {
    return version.major > SNIPASTE_BLOCK_MIN_VERSION.major;
  }
  return version.minor >= SNIPASTE_BLOCK_MIN_VERSION.minor;
}

/** 版本字符串 → CLI 支持度。版本信息缺失/读取失败/无法解析/注入实现抛错 = unknown。 */
export async function detectSnipasteCliSupport(
  executable: string,
  readVersion: (path: string) => string | null | Promise<string | null> = defaultReadVersion,
): Promise<SnipasteCliSupport> {
  let version: string | null;
  try {
    version = await readVersion(executable);
  } catch {
    return "unknown";
  }
  if (!version || !version.trim()) return "unknown";
  const parsed = parseSnipasteVersion(version);
  if (!parsed) return "unknown";
  return isBlockCapableVersion(parsed) ? "supported" : "unsupported";
}

/** 秒退阈值：正常截图选区交互远超该时长；CLI 参数被拒时 Snipaste 弹窗后
 * 1.5s 内退出。unknown 版本 + 秒退 + 非零退出 + 剪贴板无变化 → 判定 CLI 不支持。 */
export function isQuickExit(elapsedMs: number): boolean {
  return elapsedMs < QUICK_EXIT_MS;
}

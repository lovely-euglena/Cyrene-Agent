import { execFile } from "node:child_process";

/** Snipaste 命令行截图支持度。
 * `snip --block -o clipboard` 是 Snipaste Beta 版提供的 CLI；稳定版不识别
 * 这组参数，启动时本体直接弹"命令行参数错误"（用户视角：功能坏了）。
 * 预检读 exe 版本信息里的 Beta 标记，稳定版直接给可读错误，不再触发弹窗。 */
export type SnipasteCliSupport = "beta" | "stable" | "unknown";

const QUICK_EXIT_MS = 1500;

/** PE 版本读取缓存：仅缓存成功结果（截图链路高频，预检不重复付费）。
 * 读取失败（超时/被拦截）不落缓存，避免一次偶发失败把本进程判死为 unknown；
 * 并发预检共享同一个 in-flight Promise，不重复拉起 PowerShell（审查 !180 P2-1）。 */
const versionCache = new Map<string, string>();
const versionRequests = new Map<string, Promise<string | null>>();

/** !180 P0 修复：TS 链路生产可用版本读取——恒 null 会让 stable 预检不可达
 * （稳定版用户照旧弹"命令行参数错误"）。Electron 主进程无读第三方 PE 版本
 * 资源的 API（app.getFileVersion 不存在），改走 PowerShell FileVersionInfo：
 * 与 .NET 侧 SnipasteCapture.cs 的 FileVersionInfo 读取对称。读不到/超时/非
 * Windows 返回 null（判 unknown，走秒退行为探测兜底——兜底语义保留）。 */
export async function defaultReadVersion(executable: string): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const cached = versionCache.get(executable);
  if (cached !== undefined) return cached;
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
        // Beta 标记判定（部分版本 Beta 标记只落在其中一个字段）。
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
    if (version) versionCache.set(executable, version);
    return version;
  }).finally(() => {
    versionRequests.delete(executable);
  });
  versionRequests.set(executable, pending);
  return pending;
}

/** 版本字符串 → CLI 支持度。版本信息缺失/读取失败/注入实现抛错 = unknown。
 * !180：异步化——defaultReadVersion 走子进程；调用点（snipaste-client.start）
 * 本就在 async 链，注入的同步实现（测试）照常兼容。 */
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
  return /beta/i.test(version) ? "beta" : "stable";
}

/** 秒退阈值：正常截图选区交互远超该时长；CLI 参数被拒时 Snipaste 弹窗后
 * 1.5s 内退出。unknown 版本 + 秒退 + 剪贴板无变化 → 判定 CLI 不支持。 */
export function isQuickExit(elapsedMs: number): boolean {
  return elapsedMs < QUICK_EXIT_MS;
}

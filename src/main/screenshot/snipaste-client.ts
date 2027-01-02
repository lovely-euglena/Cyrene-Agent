// Snipaste 截图后端——把「Snipaste 命令行」包装成与内置 helper 相同的
// ScreenshotHelperClient 接口，供截图服务无感替换。
//
// 交互流程（命令行为 `Snipaste.exe snip --block -o clipboard`）：
//   1. 确保 Snipaste 常驻进程在运行（不在则拉起并等待就绪）；
//   2. 记录调用前剪贴板图片（取消判定基准）；
//   3. --block 等待用户完成截图/标注并退出截图界面；
//   4. 读剪贴板新图片：无变化 = 用户取消（SCREENSHOT_CANCELLED），
//      有变化 = 成功；chat-button 模式写入截图目录并回传文件路径与尺寸；
//   5. hotkey 模式（clipboard-only）不落盘。
//
// 为什么走剪贴板而不是 -o <文件>：-o clipboard 是官方文档里的免费版示例，
// 标注后的结果就是用户点击「复制」时写入的内容，语义最稳；文件输出在不同
// 版本/授权下的行为差异更大。
//
// 已知限制：Snipaste 截图界面由常驻进程持有，外部无法关闭，因此 cancel() 为
// 无操作；交互硬上限（默认 10 分钟）仅用于防止 Promise 永久挂起。

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile, spawn } from "node:child_process";
import type {
  CaptureState,
  HelperProcessState,
  PendingRequest,
  ScreenshotHelperClient,
  ScreenshotMode,
  ScreenshotResult,
} from "./helper-client";
import { SNIPASTE_EXE_NAME } from "./snipaste-detect";
import { detectSnipasteCliSupport, isQuickExit, type SnipasteCliSupport } from "./snipaste-cli-support";

export interface SnipasteChildProcess {
  on(event: "error", listener: (error: Error) => void): unknown;
  /** exit 事件带退出码（!180 P1-1：秒退兜底需区分「转发成功 exit 0」与「拒参退出非零」） */
  on(event: "exit", listener: (code: number | null) => void): unknown;
  kill(): unknown;
}

export interface SnipasteClientOptions {
  /** 解析 Snipaste.exe 绝对路径；null = 未安装/未检测到。 */
  resolveExecutable: () => Promise<string | null>;
  screenshotDirectory: string;
  /** 读当前剪贴板图片（PNG buffer）；空剪贴板返回 null。 */
  readClipboardPng: () => Buffer | null;
  spawnImpl?: (command: string, args: string[]) => SnipasteChildProcess;
  isProcessRunningImpl?: (executable: string) => Promise<boolean>;
  startProcessImpl?: (executable: string) => void;
  writeFileImpl?: (filePath: string, data: Buffer) => Promise<void>;
  sleepImpl?: (ms: number) => Promise<void>;
  platform?: NodeJS.Platform;
  /** 读 exe 版本字符串（测试注入用；默认 PowerShell FileVersionInfo——见 snipaste-cli-support.ts defaultReadVersion）。 */
  readVersionImpl?: (executable: string) => string | null | Promise<string | null>;
  now?: () => number;
  createRequestId?: () => string;
  logger?: Pick<Console, "debug" | "warn" | "error">;
  /** 拉起常驻进程后的就绪等待上限（毫秒），默认 8s。 */
  residentReadyTimeoutMs?: number;
  /** 就绪轮询间隔（毫秒），默认 250ms。 */
  residentReadyPollMs?: number;
  /** 单次截图交互硬上限（毫秒），默认 10 分钟。 */
  maxInteractionMs?: number;
  clipboardPollMs?: number;
  clipboardPollWindowMs?: number;
}

/** 解析 PNG 尺寸（IHDR：签名 8 字节 + 长度/类型 8 字节后是宽高）。 */
export function readPngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (buffer[i] !== signature[i]) return null;
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function defaultSpawn(command: string, args: string[]): SnipasteChildProcess {
  return spawn(command, args, { stdio: "ignore", windowsHide: true });
}

function defaultStartProcess(executable: string): void {
  try {
    const child = spawn(executable, [], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch {
    // 拉起失败由后续 isProcessRunning 轮询兜底报 SNIPASTE_START_FAILED
  }
}

function defaultIsProcessRunning(executable: string): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile(
      "tasklist.exe",
      ["/FI", `IMAGENAME eq ${path.basename(executable) || SNIPASTE_EXE_NAME}`, "/NH"],
      { windowsHide: true, timeout: 4000 },
      (error, stdout) => {
        const name = (path.basename(executable) || SNIPASTE_EXE_NAME).toLowerCase();
        resolve(!error && String(stdout ?? "").toLowerCase().includes(name));
      },
    );
  });
}

async function defaultWriteFile(filePath: string, data: Buffer): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, data);
}

export class SnipasteScreenshotClient implements ScreenshotHelperClient {
  private state: HelperProcessState = "stopped";
  private currentCaptureState: CaptureState = "idle";
  private executable: string | null = null;
  private pendingDetect: Promise<void> | null = null;
  private readonly emptyRequests = new Map<string, PendingRequest>();

  constructor(private readonly options: SnipasteClientOptions) {}

  get processState(): HelperProcessState {
    return this.state;
  }

  get captureState(): CaptureState {
    return this.currentCaptureState;
  }

  get pendingRequests(): ReadonlyMap<string, PendingRequest> {
    return this.emptyRequests;
  }

  ensureStarted(): Promise<void> {
    if (this.state === "ready" && this.executable) return Promise.resolve();
    if (this.pendingDetect) return this.pendingDetect;
    this.state = "starting";
    this.pendingDetect = (async () => {
      const executable = await this.options.resolveExecutable();
      if (!executable) {
        this.state = "unavailable";
        throw new Error("SNIPASTE_NOT_FOUND");
      }
      this.executable = executable;
      this.state = "ready";
      this.options.logger?.debug("[Snipaste] 使用可执行文件:", executable);
    })();
    return this.pendingDetect.finally(() => {
      this.pendingDetect = null;
    });
  }

  /** 在途截图互斥（P1 修复）：chat-button 与 hotkey 并发触发时防止
   * before/after 剪贴板判定交叉污染（A 的基准被 B 的截图判成取消）。 */
  private inFlight = false;
  /** 最近一次预检的 CLI 支持度（start 内刷新；unknown 时启用秒退行为探测）。 */
  private cliSupport: SnipasteCliSupport = "unknown";

  async start(
    mode: ScreenshotMode,
    _source: PendingRequest["source"],
  ): Promise<ScreenshotResult> {
    await this.ensureStarted();
    const executable = this.executable;
    if (!executable) throw new Error("SNIPASTE_NOT_FOUND");

    // 版本预检（#178）：稳定版没有 `snip` CLI，直接发参数会让 Snipaste 本体
    // 弹"命令行参数错误"。预检命中稳定版时给可读错误，不再触发弹窗。
    const cliSupport = await detectSnipasteCliSupport(executable, this.options.readVersionImpl);
    this.cliSupport = cliSupport;
    if (cliSupport === "stable") {
      this.options.logger?.debug("[Snipaste] 版本预检：稳定版无命令行截图支持", executable);
      throw new Error("SNIPASTE_CLI_UNSUPPORTED");
    }

    await this.ensureResidentRunning(executable);

    if (this.inFlight) {
      // 重入保护：上一次截图的剪贴板判定/写盘未完成前拒绝新请求，
      // 避免两个 start() 的 before/after 基准交叉（结果互相误判取消）。
      throw new Error("SCREENSHOT_IN_FLIGHT");
    }
    this.inFlight = true;
    const requestId = (this.options.createRequestId ?? randomUUID)();
    const before = this.options.readClipboardPng();
    this.currentCaptureState = "selecting";
    try {
      const child = (this.options.spawnImpl ?? defaultSpawn)(
        executable,
        ["snip", "--block", "-o", "clipboard"],
      );
      const { elapsedMs, exitCode } = await this.waitChild(child);

      this.currentCaptureState = "committing";
      // 剪贴板就绪轮询（P1 修复）：`snip --block` 的 CLI 进程若走「转发给
      // 常驻进程后立即退出」模式（版本行为差异），waitChild 瞬间返回时剪贴板
      // 还没写入，立刻读会误判取消。轮询窗口给常驻进程留出写入时间：
      //   - 出现新图（≠before）→ 提前结束
      //   - 持续无变化满窗口 → 判定用户取消（取消判定延迟 = 窗口时长，可接受）
      const after = await this.waitForClipboardChange(before);
      if (!after || (before !== null && before.equals(after))) {
        // 行为探测兜底（#178）：版本信息读不出（unknown）时，"CLI 进程秒退 +
        // 剪贴板无变化"大概率是稳定版拒绝了参数（弹窗后退出）——报可读的
        // CLI 不支持，而不是误导性的"已取消"。
        // !180 P1-1 收窄：生产 cliSupport 恒为 unknown，原兜底是线上唯一新增行为，
        // 但 Beta「转发给常驻进程后立即退出」也是秒退（exit 0）——用户选区耗时超过
        // 轮询窗时剪贴板无变化，会被误报「请升级 Snipaste Beta」（用户本来就是
        // Beta）。加退出码判别：转发成功/主动取消 exit 0 走取消语义；拒参/异常
        // 退出（非零码）才报 CLI 不支持；exitCode 为 null（信号终止）同样保持取消。
        if (this.cliSupport === "unknown" && isQuickExit(elapsedMs) && exitCode !== null && exitCode !== 0) {
          throw new Error("SNIPASTE_CLI_UNSUPPORTED");
        }
        throw new Error("SCREENSHOT_CANCELLED:user");
      }
      const size = readPngSize(after);

      let filePath: string | null = null;
      if (mode === "clipboard-and-file") {
        if (!size) throw new Error("INVALID_SNIPASTE_IMAGE");
        filePath = path.join(this.options.screenshotDirectory, `${requestId}.png`);
        await (this.options.writeFileImpl ?? defaultWriteFile)(filePath, after);
      }

      return {
        requestId,
        filePath,
        width: size?.width ?? 0,
        height: size?.height ?? 0,
        mime: "image/png",
        clipboardWritten: true,
        hasAnnotations: false,
      };
    } finally {
      this.currentCaptureState = "idle";
      this.inFlight = false;
    }
  }

  /**
   * 等待剪贴板出现新图（相对 before），或超窗口返回当前值。
   * 200ms 间隔轮询（常驻进程写入通常 <1s；--block 阻塞模式天然等用户完成，
   * 本窗口只兜转发模式下的瞬时返回场景）。
   */
  private async waitForClipboardChange(before: Buffer | null): Promise<Buffer | null> {
    const pollMs = this.options.clipboardPollMs ?? 200;
    const windowMs = this.options.clipboardPollWindowMs ?? 3000;
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = now() + windowMs;
    let current = this.options.readClipboardPng();
    while (now() < deadline) {
      if (current && (before === null || !before.equals(current))) return current;
      await sleep(pollMs);
      current = this.options.readClipboardPng();
    }
    return current;
  }

  /** Snipaste 截图界面归常驻进程所有，外部无法关闭；调用取消为无操作。 */
  cancel(_requestId: string): void {
    // 有意留空（见文件头「已知限制」）。
  }

  async shutdown(): Promise<void> {
    this.state = "stopped";
  }

  private async ensureResidentRunning(executable: string): Promise<void> {
    const isRunning = this.options.isProcessRunningImpl ?? defaultIsProcessRunning;
    if (await isRunning(executable)) return;

    this.options.logger?.debug("[Snipaste] 常驻进程未运行，正在拉起…");
    (this.options.startProcessImpl ?? defaultStartProcess)(executable);

    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const timeoutMs = this.options.residentReadyTimeoutMs ?? 8000;
    const pollMs = this.options.residentReadyPollMs ?? 250;
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(pollMs);
      if (await isRunning(executable)) return;
    }
    throw new Error("SNIPASTE_START_FAILED");
  }

  /** 等待 CLI 进程退出；返回存活毫秒数与退出码（秒退探测用，#178/!180 P1-1）。
   * 超时仍 reject SNIPASTE_TIMEOUT。 */
  private waitChild(child: SnipasteChildProcess): Promise<{ elapsedMs: number; exitCode: number | null }> {
    return new Promise<{ elapsedMs: number; exitCode: number | null }>((resolve, reject) => {
      let settled = false;
      const startedAt = Date.now();
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 已退出
        }
        finish(() => reject(new Error("SNIPASTE_TIMEOUT")));
      }, this.options.maxInteractionMs ?? 10 * 60_000);
      child.on("error", (error) => finish(() => reject(new Error(`SNIPASTE_FAILED:${error.message}`))));
      child.on("exit", (code) => finish(() => resolve({ elapsedMs: Date.now() - startedAt, exitCode: code })));
    });
  }
}

/**
 * 可切换后端的截图客户端门面：生命周期层持有一个实例并把它交给截图服务，
 * 切换后端（设置变更）只替换内部委托对象，服务与 IPC 无需感知。
 */
export class SwitchableScreenshotClient implements ScreenshotHelperClient {
  constructor(private active: ScreenshotHelperClient) {}

  setActive(client: ScreenshotHelperClient): void {
    this.active = client;
  }

  get processState(): HelperProcessState {
    return this.active.processState;
  }

  get captureState(): CaptureState {
    return this.active.captureState;
  }

  get pendingRequests(): ReadonlyMap<string, PendingRequest> {
    return this.active.pendingRequests;
  }

  ensureStarted(): Promise<void> {
    return this.active.ensureStarted();
  }

  start(mode: ScreenshotMode, source: PendingRequest["source"]): Promise<ScreenshotResult> {
    return this.active.start(mode, source);
  }

  cancel(requestId: string): void {
    this.active.cancel(requestId);
  }

  shutdown(): Promise<void> {
    return this.active.shutdown();
  }
}

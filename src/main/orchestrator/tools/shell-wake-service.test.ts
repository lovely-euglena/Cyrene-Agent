import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStartupReadiness } from "../../application/readiness";
import { createShutdownCoordinator } from "../../application/shutdown";
import { installAppShutdownHandlers } from "../../application/electron-lifecycle";

type QuitEvent = { preventDefault(): void };

const { fakeApp, mockChatWindow, sent } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event: QuitEvent) => void>>();
  const fakeApp = {
    on: vi.fn((event: "before-quit", listener: (event: QuitEvent) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    }),
    removeListener: vi.fn((event: "before-quit", listener: (event: QuitEvent) => void) => {
      listeners.get(event)?.delete(listener);
    }),
    quit: vi.fn(),
    emit(event: "before-quit"): QuitEvent {
      const evt = { preventDefault: vi.fn() };
      for (const listener of [...(listeners.get(event) ?? [])]) listener(evt);
      return evt;
    },
    listenerCount(event: "before-quit"): number {
      return listeners.get(event)?.size ?? 0;
    },
  };
  const sent: unknown[] = [];
  const mockChatWindow = {
    isDestroyed: () => false,
    webContents: {
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
    },
  };
  return { fakeApp, mockChatWindow, sent };
});

vi.mock("electron", () => ({ app: fakeApp }));
vi.mock("../../windows/window-state", () => ({ reactChatWindow: mockChatWindow }));

import {
  clearShellJobTerminalSubscribers,
  startShellJob,
  subscribeShellJobTerminal,
} from "./builtin-tools/shell-job-manager";
import { initShellWakeService } from "./shell-wake-service";
import { IPC } from "../../../shared/ipc-channels";
import type { ShellJobTerminalEvent } from "../../../shared/shell-job-terminal";

const tempDirs: string[] = [];

function makeLogDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-wake-test-"));
  tempDirs.push(dir);
  return dir;
}

function startNodeJob(args: string[], totalMs = 10_000, sessionId?: string): { jobId: string } {
  return startShellJob({
    spec: {
      command: process.execPath,
      args,
      env: {},
      cwd: process.cwd(),
      windowsVerbatimArguments: false,
      ranViaSandbox: false,
    },
    command: "node -e shell-wake-test",
    shell: "bash",
    logDir: makeLogDir(),
    totalMs,
    sessionId,
  });
}

describe("shell-wake-service", () => {
  beforeEach(() => {
    clearShellJobTerminalSubscribers();
    sent.length = 0;
    mockChatWindow.webContents.send.mockClear();
    fakeApp.quit.mockClear();
  });

  afterEach(() => {
    clearShellJobTerminalSubscribers();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("运行中任务 + before-quit 受控退出：quiesce 先停派发，disposeAllShellJobs 不再通知 renderer", async () => {
    const readiness = createStartupReadiness();
    const coordinator = createShutdownCoordinator({ readiness, timeoutMs: 1000 });
    let service: ReturnType<typeof initShellWakeService> | null = initShellWakeService();
    coordinator.register({
      id: "shell-wake",
      phase: "quiesce",
      dispose: async () => {
        service?.dispose();
        service = null;
      },
    });
    // 与生产一致：生命周期钩子先注册，首个后台任务启动后才挂 disposeAllShellJobs 监听
    const unregister = installAppShutdownHandlers({ app: fakeApp as never, coordinator });
    const { jobId } = startNodeJob(["-e", "setTimeout(() => {}, 30000)"], 30_000);

    expect(fakeApp.listenerCount("before-quit")).toBeGreaterThanOrEqual(2);
    const evt = fakeApp.emit("before-quit");
    expect(evt.preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => expect(fakeApp.quit).toHaveBeenCalledOnce(), { timeout: 2_000 });
    expect(jobId).toBeTruthy();
    expect(sent).toHaveLength(0);
    unregister();
  });

  it("dispose 只退订自己，不清空其他终态订阅方；广播载荷不含 logFile/totalBytes", async () => {
    const extra: ShellJobTerminalEvent[] = [];
    const offExtra = subscribeShellJobTerminal((evt) => extra.push(evt));
    const service = initShellWakeService();
    service.dispose();

    startNodeJob(["-e", "process.exit(0)"]);
    await vi.waitFor(() => expect(extra).toHaveLength(1), { timeout: 5_000 });
    expect(sent).toHaveLength(0);
    offExtra();

    // 重新挂服务后验证最小化载荷、命令摘要与会话归属透传
    const active = initShellWakeService();
    startNodeJob(["-e", "process.exit(0)"], 10_000, "conv-a");
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5_000 });
    const record = sent[0] as { channel: string; payload: Record<string, unknown> };
    expect(record.channel).toBe(IPC.SHELL_JOB_TERMINAL);
    expect(record.payload).toMatchObject({
      status: "exited",
      exitCode: 0,
      command: "node -e shell-wake-test",
      sessionId: "conv-a",
    });
    expect(record.payload).not.toHaveProperty("logFile");
    expect(record.payload).not.toHaveProperty("totalBytes");
    active.dispose();
  });
});

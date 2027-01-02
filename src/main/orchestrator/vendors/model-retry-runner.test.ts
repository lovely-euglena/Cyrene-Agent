import { describe, expect, it, vi } from "vitest";
import { AgentRuntimeError } from "../agent-runtime-error";

async function loadRunner() {
  const runner = await import("./model-retry-runner").catch(() => undefined);
  expect(runner).toBeDefined();
  return runner!;
}

function transientError(retryAfterMs = 0) {
  const error = new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "模型暂不可用。", {
    modelFailure: { provider: "test", model: "m", category: "SERVER_ERROR", retryable: true },
  }) as AgentRuntimeError & { retryAfterMs?: number };
  error.retryAfterMs = retryAfterMs;
  return error;
}

describe("runModelRequestWithRetry", () => {
  it("在预算内重试各类请求错误，包括 MiniMax 风格 529、鉴权失败和未知异常", async () => {
    const { runModelRequestWithRetry } = await loadRunner();
    const errors = [
      new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "HTTP 529 server_error", {
        modelFailure: { provider: "minimax", model: "MiniMax-M3", category: "UNKNOWN", status: 529, vendorCode: "server_error" },
      }),
      new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "API key invalid", {
        modelFailure: { provider: "minimax", model: "MiniMax-M3", category: "AUTH", retryable: false },
      }),
      new Error("unclassified request failure"),
    ];

    for (const error of errors) {
      Object.assign(error, { retryAfterMs: 0 });
      let calls = 0;
      await expect(runModelRequestWithRetry(async () => {
        calls += 1;
        if (calls === 1) throw error;
        return "recovered";
      }, { provider: "minimax", model: "MiniMax-M3", maxRetries: 1, idleTimeoutMs: 1_000 })).resolves.toBe("recovered");
      expect(calls).toBe(2);
    }
  });

  it("最多执行首次请求加用户配置的额外次数", async () => {
    const { runModelRequestWithRetry } = await loadRunner();
    let calls = 0;
    await expect(runModelRequestWithRetry(async () => {
      calls += 1;
      throw transientError();
    }, { provider: "test", model: "m", maxRetries: 2, idleTimeoutMs: 1_000 })).rejects.toThrow("模型暂不可用");
    expect(calls).toBe(3);
  });

  it("首次请求收到可见增量后不重发", async () => {
    const { runModelRequestWithRetry } = await loadRunner();
    let calls = 0;
    await expect(runModelRequestWithRetry(async ({ onVisibleDelta }) => {
      calls += 1;
      onVisibleDelta();
      throw transientError();
    }, {
      provider: "test", model: "m", maxRetries: 5, idleTimeoutMs: 1_000,
    })).rejects.toThrow("模型暂不可用");
    expect(calls).toBe(1);
  });

  it("重试后收到可见增量时清状态并停止后续重发", async () => {
    const { runModelRequestWithRetry } = await loadRunner();
    let calls = 0;
    const statuses: string[] = [];
    await expect(runModelRequestWithRetry(async ({ onVisibleDelta }) => {
      calls += 1;
      if (calls === 1) throw transientError();
      onVisibleDelta();
      throw transientError();
    }, {
      provider: "test", model: "m", maxRetries: 5, idleTimeoutMs: 1_000,
      onStatus: (status) => statuses.push(status.phase),
    })).rejects.toThrow("模型暂不可用");
    expect(calls).toBe(2);
    expect(statuses).toEqual(["waiting", "attempting", "cleared"]);
  });

  it("无可见输出时持续活动最多延续 idle×8，之后按空闲超时失败", async () => {
    vi.useFakeTimers();
    try {
      const { runModelRequestWithRetry } = await loadRunner();
      const pending = runModelRequestWithRetry(({ signal, onStreamActivity }) => new Promise<never>((_resolve, reject) => {
        const activity = setInterval(() => onStreamActivity(), 40);
        signal.addEventListener("abort", () => {
          clearInterval(activity);
          reject(new Error("aborted"));
        }, { once: true });
      }), {
        provider: "test", model: "m", maxRetries: 0, idleTimeoutMs: 100,
      });
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(820);
      let settled = false;
      void outcome.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(80);
      expect(await outcome).toMatchObject({ error: { code: "E_MODEL_REQUEST_TIMEOUT" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("持续协议增量（无可见文本/推理，如长工具调用流）刷新保活上限，不误判空闲超时", async () => {
    vi.useFakeTimers();
    try {
      const { runModelRequestWithRetry } = await loadRunner();
      let finish: (() => void) | undefined;
      const pending = runModelRequestWithRetry(({ signal, onStreamActivity, onProtocolDelta }) => new Promise<string>((resolve, reject) => {
        const activity = setInterval(() => onStreamActivity(), 40);
        const protocol = setInterval(() => onProtocolDelta(), 60);
        const cleanup = () => {
          clearInterval(activity);
          clearInterval(protocol);
        };
        signal.addEventListener("abort", () => {
          cleanup();
          reject(new Error("aborted"));
        }, { once: true });
        finish = () => {
          cleanup();
          resolve("done");
        };
      }), {
        provider: "test", model: "m", maxRetries: 0, idleTimeoutMs: 100,
      });
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      // idle×8 = 800ms；持续协议增量 + 原始活动越过 800ms 仍应存活
      await vi.advanceTimersByTimeAsync(1600);
      let settled = false;
      void outcome.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      finish?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(await outcome).toMatchObject({ value: "done" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("可见增量重新起算空闲与保活上限", async () => {
    vi.useFakeTimers();
    try {
      const { runModelRequestWithRetry } = await loadRunner();
      let visibleDelta: (() => void) | undefined;
      const pending = runModelRequestWithRetry(({ signal, onStreamActivity, onVisibleDelta }) => new Promise<never>((_resolve, reject) => {
        visibleDelta = onVisibleDelta;
        const activity = setInterval(() => onStreamActivity(), 40);
        signal.addEventListener("abort", () => {
          clearInterval(activity);
          reject(new Error("aborted"));
        }, { once: true });
      }), {
        provider: "test", model: "m", maxRetries: 0, idleTimeoutMs: 100,
      });
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(500);
      visibleDelta?.();
      await vi.advanceTimersByTimeAsync(400);
      let settled = false;
      void outcome.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(await outcome).toMatchObject({ error: { code: "E_MODEL_REQUEST_TIMEOUT" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("attempt 结束后迟到的 onStreamActivity 不再重建空闲计时器", async () => {
    vi.useFakeTimers();
    try {
      const { runModelRequestWithRetry } = await loadRunner();
      let lateActivity: (() => void) | undefined;
      await expect(runModelRequestWithRetry(async ({ onStreamActivity }) => {
        lateActivity = onStreamActivity;
        return "done";
      }, {
        provider: "test", model: "m", maxRetries: 0, idleTimeoutMs: 100,
      })).resolves.toBe("done");
      expect(vi.getTimerCount()).toBe(0);
      lateActivity?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("取消退避等待后不发起下一次请求", async () => {
    const { runModelRequestWithRetry } = await loadRunner();
    const controller = new AbortController();
    let calls = 0;
    const statuses: string[] = [];
    const pending = runModelRequestWithRetry(async () => {
      calls += 1;
      throw transientError(50_000);
    }, {
      provider: "test", model: "m", maxRetries: 2, idleTimeoutMs: 1_000,
      signal: controller.signal,
      onStatus: (status) => {
        statuses.push(status.phase);
        if (status.phase === "waiting") controller.abort();
      },
    });
    await expect(pending).rejects.toThrow();
    expect(calls).toBe(1);
    expect(statuses.at(-1)).toBe("cleared");
  });
});

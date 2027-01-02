import { describe, expect, it, vi } from "vitest";
import { applyPendingSessionModel } from "./pending-session-model";

describe("ensureSession 暂存模型落地", () => {
  it("成功后返回 ok 并把暂存模型写入新会话", async () => {
    const setSessionModel = vi.fn(async () => ({
      ok: true as const,
      session: { id: "session-1", model: "glm-a2" },
    }));

    await expect(applyPendingSessionModel(setSessionModel, "session-1", "glm-a2"))
      .resolves.toEqual({ ok: true });
    expect(setSessionModel).toHaveBeenCalledWith("session-1", "glm-a2");
  });

  it("模型已移出清单（invalid-model）时返回可观察的失败结果", async () => {
    const setSessionModel = vi.fn(async () => ({
      ok: false as const,
      error: "invalid-model",
    }));

    await expect(applyPendingSessionModel(setSessionModel, "session-1", "stale-model"))
      .resolves.toEqual({ ok: false, error: "invalid-model" });
  });

  it("IPC 抛异常时转为失败结果而不是让 ensureSession 中途失败", async () => {
    const setSessionModel = vi.fn(async () => {
      throw new Error("bridge unavailable");
    });

    await expect(applyPendingSessionModel(setSessionModel, "session-1", "glm-a2"))
      .resolves.toEqual({ ok: false, error: "bridge unavailable" });
  });
});

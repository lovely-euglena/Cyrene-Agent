// 欢迎页暂存模型在 ensureSession 建会话后落地：显式返回结果，避免
// setSessionModel 的失败被静默丢弃。调用方无论成功失败都清空暂存（会话已创建，
// 失败时回退档案默认模型），失败路径给用户可见提示。
export interface PendingSessionModelApplyResult {
  ok: boolean;
  error?: string;
}

export async function applyPendingSessionModel(
  setSessionModel: (
    sessionId: string,
    model: string,
  ) => Promise<{ ok: true; session: unknown } | { ok: false; error: string }>,
  sessionId: string,
  model: string,
): Promise<PendingSessionModelApplyResult> {
  try {
    const result = await setSessionModel(sessionId, model);
    if (result.ok) return { ok: true };
    return { ok: false, error: result.error || "unknown-error" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

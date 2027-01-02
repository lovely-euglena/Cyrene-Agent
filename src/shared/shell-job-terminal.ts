/** 后台 Shell 任务终态通知契约（#182）：main / preload / renderer 共用。 */

/** 终态集合（running 不派发终态事件）。 */
export type ShellJobTerminalStatus = "exited" | "timed_out" | "stopped" | "failed";

/**
 * 终态事件载荷：按 renderer 轻提示消费方最小化，不携带日志路径与输出字节数，
 * 避免不必要的路径暴露；需要详情时由用户触发 shell_job 查询。
 */
export interface ShellJobTerminalEvent {
  jobId: string;
  status: ShellJobTerminalStatus;
  exitCode: number | null;
  reason: string | null;
  /** 命令文本（main → renderer 广播前由 shell-wake-service 单行化并截断）。 */
  command: string;
  /** 触发该后台任务的会话 ID（ToolContext.conversationId）；无法取得时为 null。 */
  sessionId: string | null;
}

/** preload 暴露给 renderer 的订阅 API。 */
export interface ShellJobEventsApi {
  onTerminal(callback: (event: ShellJobTerminalEvent) => void): () => void;
}

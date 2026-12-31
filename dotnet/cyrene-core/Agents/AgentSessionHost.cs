using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Text.Json;

namespace CyreneNative.Agents;

using CyreneNative.Tools;

/// <summary>
/// 多 Agent 会话宿主骨架（cyrene-native --agent-host）。
///
/// 底层架构（v1 骨架，LLM 回调闭环后续接）：
///
///   Electron（API keys/流式 UI/权限审批）
///        ↕ agent-host 协议（stdio JSON 行）
///   ┌─ AgentSessionHost ─────────────────────────┐
///   │  session "s1"  session "s2"  session "s3"  │  ← 会话级隔离
///   │   ├ state      ├ state        ├ state       │    （独立上下文/工具白名单）
///   │   ├ inbox      ├ inbox        ├ inbox      │
///   │   └ step loop  └ step loop    └ step loop  │
///   └────────────────────────────────────────────┘
///
/// 关键设计：LLM 推理不在本进程——step 产生 llm_request 帧回传 Electron
/// （模型密钥/供应商适配/流式渲染留在主进程），应答经 llm_response 回注，
/// host 只负责会话生命周期、状态机、上下文管理与多 Agent 编排。
/// 这样密钥永不落 .NET 进程，权限审批闸门保持在 Electron 侧。
///
/// 协议：
///   → {"op":"create","sessionId":"s1","config":{...}}
///   → {"op":"destroy","sessionId":"s1"}
///   → {"op":"step","callId":"c1","sessionId":"s1","message":"..."}
///   → {"op":"llm_response","callId":"c1","content":"..."}   ← Electron 回注
///   → {"op":"list"}
///   → {"op":"shutdown"}
///   ← {"op":"ready"}
///   ← {"op":"sessions","sessions":[...]}
///   ← {"op":"llm_request","callId":"c1","sessionId":"s1","messages":[...],"meta":{...}}
///   ← {"op":"result","callId":"c1","ok":true,"data":{...}}
///   ← {"op":"event","sessionId":"s1","type":"state_changed",...}
/// </summary>
internal sealed class AgentSessionHost
{
    public enum SessionState { Idle, Thinking, WaitingLlm, WaitingTool, Done, Failed }

    public sealed class Session
    {
        public required string Id { get; init; }
        public required JsonElement Config { get; init; }
        public SessionState State { get; set; } = SessionState.Idle;
        public List<object> History { get; } = [];
        public DateTimeOffset CreatedAt { get; } = DateTimeOffset.UtcNow;
        public int TurnCount { get; set; }
        /// <summary>destroy 标记：continuation 闭包持引用，晚到 llm_response 必须先校验（防僵尸会话复活）。</summary>
        public bool Destroyed { get; set; }
        /// <summary>连续「全部工具被白名单拒绝」轮数（防死磕循环）。</summary>
        public int DeniedStreak { get; set; }
    }

    private readonly ConcurrentDictionary<string, Session> _sessions = new();

    public int Count => _sessions.Count;

    public Session Create(string sessionId, JsonElement config)
    {
        if (_sessions.ContainsKey(sessionId))
            throw new InvalidOperationException($"会话已存在: {sessionId}");
        var s = new Session { Id = sessionId, Config = config.Clone() };
        _sessions[sessionId] = s;
        return s;
    }

    public bool Destroy(string sessionId)
    {
        if (!_sessions.TryRemove(sessionId, out var s)) return false;
        s.Destroyed = true; // 拦截在途 continuation（pending 字典里的闭包仍持引用）
        return true;
    }

    public Session? Get(string sessionId) => _sessions.TryGetValue(sessionId, out var s) ? s : null;

    public IReadOnlyCollection<Session> List() => _sessions.Values.ToArray();

    /// <summary>单会话最大轮数（防失控循环——无终止条件时的硬闸）。</summary>
    public const int MaxTurns = 64;

    /// <summary>
    /// 单步推进（P1 闭环版）：用户消息 → WaitingLlm → llm_request。
    /// llm_response 回注后：若 content 含 tool_calls 字段则追加 assistant
    /// 消息并再次发 llm_request（多轮工具闭环，工具实际执行在 Electron
    /// 审批后经 tool_result 帧回注）；纯文本则落史返回 idle。
    /// 终止判定：turn 上限 / content.done=true / 纯文本。
    /// </summary>
    public (object llmRequest, Func<JsonElement, (string Outcome, string SessionId)> onAssistant) BeginStep(string sessionId, string message)
    {
        var s = Get(sessionId) ?? throw new InvalidOperationException($"会话不存在: {sessionId}");
        if (s.State is SessionState.Thinking or SessionState.WaitingLlm or SessionState.WaitingTool)
            throw new InvalidOperationException($"会话 {sessionId} 正在推进中（{s.State}），拒绝重入 step");
        s.TurnCount++;
        if (s.TurnCount > MaxTurns) throw new InvalidOperationException($"会话 {sessionId} 超过最大轮数 {MaxTurns}");
        s.State = SessionState.WaitingLlm;
        s.History.Add(new { role = "user", content = message });
        return (BuildLlmRequest(s), MakeContinuation(s));
    }

    /// <summary>回注 tool_result（工具已执行）后继续下一轮 llm_request。</summary>
    public (object llmRequest, Func<JsonElement, (string Outcome, string SessionId)> onAssistant) ContinueWithToolResult(string sessionId, JsonElement toolResult)
    {
        var s = Get(sessionId) ?? throw new InvalidOperationException($"会话不存在: {sessionId}");
        if (s.State != SessionState.WaitingTool) throw new InvalidOperationException($"会话 {sessionId} 不在等工具结果状态");
        s.TurnCount++;
        if (s.TurnCount > MaxTurns)
        {
            s.State = SessionState.Failed;
            throw new InvalidOperationException($"会话 {sessionId} 超过最大轮数 {MaxTurns}");
        }
        // A2：result 兼容单对象（单工具）与数组（多工具同轮）两种形态
        if (toolResult.ValueKind == JsonValueKind.Array)
            foreach (var r in toolResult.EnumerateArray())
                s.History.Add(new { role = "tool", content = r.Clone() });
        else
            s.History.Add(new { role = "tool", content = toolResult.Clone() });
        s.State = SessionState.WaitingLlm;
        return (BuildLlmRequest(s), MakeContinuation(s));
    }

    public void MarkFailed(string sessionId, string reason)
    {
        if (Get(sessionId) is { } s)
        {
            s.State = SessionState.Failed;
            s.History.Add(new { role = "system", content = $"[error] {reason}" });
        }
    }

    private static object BuildLlmRequest(Session s) => new
    {
        sessionId = s.Id,
        turn = s.TurnCount,
        messages = s.History,
        config = s.Config,
    };

    /// <summary>构造 llm_response 的续跑闭包：tool_calls→工具环；纯文本→idle。</summary>
    private Func<JsonElement, (string Outcome, string SessionId)> MakeContinuation(Session s) => (content) =>
    {
        // 僵尸会话拦截：destroy 后晚到的 llm_response 短路（不再写 History/State）
        if (s.Destroyed) return ("session_destroyed", s.Id);
        // content 形状（Electron 回注）：
        //   纯文本：{"text": "..."}
        //   带工具：{"text": "...", "toolCalls": [{"id","name","arguments"}]}
        string? text = content.ValueKind == JsonValueKind.Object && content.TryGetProperty("text", out var t)
            ? t.GetString() : null;
        JsonElement tc = default;
        var hasToolCalls = content.ValueKind == JsonValueKind.Object
            && content.TryGetProperty("toolCalls", out tc)
            && tc.ValueKind == JsonValueKind.Array
            && tc.GetArrayLength() > 0;
        if (hasToolCalls)
        {
            // J6 白名单主路径拦截（A1 修复：此前仅 selftest 验函数，真实
            // 循环未调用——LLM 幻觉出白名单外工具会直达 tool_request）
            var allowedCalls = new List<JsonElement>();
            var denied = new List<string>();
            foreach (var call in tc.EnumerateArray())
            {
                var name = call.TryGetProperty("name", out var n) ? n.GetString() : null;
                if (name is not null && Orchestrator.ToolAllowed(this, s.Id, name))
                    allowedCalls.Add(call.Clone());
                else denied.Add(name ?? "?");
            }
            if (denied.Count > 0)
                s.History.Add(new { role = "system", content = "工具被白名单拒绝: " + string.Join(", ", denied) });
            if (allowedCalls.Count == 0)
            {
                // 拒绝全部：不再静默 Done（模型永远收不到拒绝原因，会话从模型
                // 视角死亡）。改为回 Idle + result 带 denied 清单——拒绝 system
                // 消息已在 History，上层可再发 step 让 LLM 看到原因换策略。
                // 连续 3 轮全拒才硬终止（防死磕循环）。
                s.DeniedStreak++;
                if (s.DeniedStreak >= 3)
                {
                    s.State = SessionState.Failed;
                    return ("done_denied", s.Id);
                }
                s.State = SessionState.Idle;
                return ("idle_denied", s.Id);
            }
            s.DeniedStreak = 0;
            s.History.Add(new { role = "assistant", content = new { text, toolCalls = allowedCalls } });
            s.State = SessionState.WaitingTool;
            return ("waiting_tool", s.Id);   // Electron 执行工具后 tool_result 回注继续
        }
        s.History.Add(new { role = "assistant", content = text ?? "" });
        s.State = SessionState.Done;
        return ("done", s.Id);
    };

    // ── 进程入口（协议循环）──

    public static int RunProtocolLoop(CyreneNative.Notifications.INotificationSink? notificationSink = null)
    {
        var stdout = Console.OpenStandardOutput();
        var ioLock = new SemaphoreSlim(1, 1);
        var host = new AgentSessionHost();
        var pending = new ConcurrentDictionary<string, Func<JsonElement, (string Outcome, string SessionId)>>();

        void Send(object frame) => ToolHost.WriteFrame(stdout, ioLock, frame);

        // 审查修复（!217 P0-1）：通知协议帧——sink 是进程内对象（--agent-host 子进程无托盘时
        // 为 null），终态通知同时经 stdout 协议帧发给 Electron 主进程（agent-process-manager
        // 的 routeFrame 路由到系统通知）。kind 语义与 AgentNotificationDispatcher 对齐。
        void SendNotificationFrame(string outcome)
        {
            if (!CyreneNative.Notifications.AgentNotificationDispatcher.TryMapOutcome(outcome, out var kind)) return;
            var (title, body) = CyreneNative.Notifications.AgentNotificationDispatcher.DefaultText(kind);
            Send(new { op = "notification", kind = kind.ToString(), title, body });
        }
        Send(new { op = "ready" });

        using var stdin = Console.OpenStandardInput();
        using var reader = new StreamReader(stdin, Encoding.UTF8);
        string? line;
        while ((line = reader.ReadLine()) is not null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonElement root;
            try { root = JsonDocument.Parse(line).RootElement.Clone(); }
            catch { continue; }
            var op = root.TryGetProperty("op", out var o) ? o.GetString() : null;
            try
            {
                switch (op)
                {
                    case "create":
                    {
                        var id = root.GetProperty("sessionId").GetString()!;
                        var cfg = root.TryGetProperty("config", out var c) ? c.Clone() : JsonDocument.Parse("{}").RootElement;
                        host.Create(id, cfg);
                        Send(new { op = "event", sessionId = id, type = "created" });
                        break;
                    }
                    case "destroy":
                    {
                        var id = root.GetProperty("sessionId").GetString()!;
                        if (host.Destroy(id)) Send(new { op = "event", sessionId = id, type = "destroyed" });
                        break;
                    }
                    case "list":
                        Send(new
                        {
                            op = "sessions",
                            sessions = host.List().Select(s => new
                            {
                                id = s.Id,
                                state = s.State.ToString().ToLowerInvariant(),
                                turns = s.TurnCount,
                                createdAt = s.CreatedAt,
                            }),
                        });
                        break;
                    case "step":
                    {
                        var callId = root.GetProperty("callId").GetString()!;
                        var id = root.GetProperty("sessionId").GetString()!;
                        var message = root.TryGetProperty("message", out var m) ? m.GetString() : "";
                        var (req, onAssistant) = host.BeginStep(id, message ?? "");
                        pending[callId] = onAssistant;
                        Send(new { op = "llm_request", callId, session = req });
                        break;
                    }
                    case "llm_response":
                    {
                        var callId = root.GetProperty("callId").GetString()!;
                        if (pending.TryRemove(callId, out var onComplete))
                        {
                            // ok 判定严格化：缺省 true；bool 必须为 true；number 必须 ≠0；
                            // 字符串一律 false（旧实现对 "false" 字符串误判为 ok）。
                            var ok = !root.TryGetProperty("ok", out var okEl)
                                || okEl.ValueKind == JsonValueKind.True
                                || (okEl.ValueKind == JsonValueKind.Number && okEl.GetDouble() != 0);
                            if (ok && root.TryGetProperty("content", out var content))
                            {
                                var (outcome, sessionFromClosure) = onComplete(content);
                                // sessionId 以闭包带出为准（会话本体事实来源），
                                // 回注帧字段仅作兜底对账
                                var sid = sessionFromClosure
                                    ?? (root.TryGetProperty("sessionId", out var sidEl) ? sidEl.GetString() : null);
                                if (outcome == "session_destroyed")
                                {
                                    // 晚到回注命中已销毁会话：安全短路，不产生 tool_request
                                    Send(new { op = "result", callId, ok = false, error = "session destroyed" });
                                }
                                else if (outcome == "waiting_tool")
                                {
                                    // 会话进入 WaitingTool：result 换成 tool_request，
                                    // Electron 执行（含审批）后 tool_result 帧回注继续
                                    var sess = host.Get(sid ?? "");
                                    var lastEntry = sess?.History.Count > 0 ? sess.History[^1] : null;
                                    Send(new
                                    {
                                        op = "tool_request",
                                        callId,
                                        sessionId = sid,
                                        assistantMessage = lastEntry,
                                    });
                                }
                                else if (outcome == "idle_denied" || outcome == "done_denied")
                                {
                                    // 白名单全拒：回 Idle（上层可续步）或连续 3 轮硬终止
                                    Send(new { op = "result", callId, ok = true, data = new { state = outcome, denied = true } });
                                    // done_denied 是硬终态值得通知；idle_denied 静默（可续步）
                                    CyreneNative.Notifications.AgentNotificationDispatcher.DispatchOutcome(notificationSink, outcome);
                                    SendNotificationFrame(outcome);
                                }
                                else
                                {
                                    Send(new { op = "result", callId, ok = true, data = new { state = outcome } });
                                    // issue #153：.NET 版通知后端——终态意图经 sink 吐给宿主平台
                                    CyreneNative.Notifications.AgentNotificationDispatcher.DispatchOutcome(notificationSink, outcome);
                                    // 审查修复（!217 P0-1）：sink 是进程内对象，--agent-host 子进程
                                    // 无托盘——同时发协议帧，由读 stdout 的 Electron 主进程展示系统通知
                                    SendNotificationFrame(outcome);
                                }
                            }
                            else
                            {
                                var err = root.TryGetProperty("error", out var e) ? e.GetString() : "llm 失败";
                                var sid = root.TryGetProperty("sessionId", out var sidEl) ? sidEl.GetString() : null;
                                if (sid is not null) host.MarkFailed(sid, err ?? "llm 失败");
                                Send(new { op = "result", callId, ok = false, error = err });
                                // issue #153：llm 失败终态同样通知（sink + 协议帧双出口）
                                notificationSink?.Show(CyreneNative.Notifications.NotificationKind.TaskFailed,
                                    CyreneNative.Notifications.AgentNotificationDispatcher.DefaultText(CyreneNative.Notifications.NotificationKind.TaskFailed).Title,
                                    CyreneNative.Notifications.AgentNotificationDispatcher.DefaultText(CyreneNative.Notifications.NotificationKind.TaskFailed).Body);
                                Send(new
                                {
                                    op = "notification",
                                    kind = "task_failed",
                                    title = CyreneNative.Notifications.AgentNotificationDispatcher.DefaultText(CyreneNative.Notifications.NotificationKind.TaskFailed).Title,
                                    body = CyreneNative.Notifications.AgentNotificationDispatcher.DefaultText(CyreneNative.Notifications.NotificationKind.TaskFailed).Body,
                                });
                            }
                        }
                        break;
                    }
                    case "tool_result":
                    {
                        // Electron 完成工具执行（含审批）后回注结果，续跑会话。
                        // 生命周期修复：llm_response 已消费 pending[callId]（waiting_tool
                        // 分支），此处不能再查 pending——由会话状态（WaitingTool）
                        // 做准入校验，续跑注册新一轮 continuation
                        var callId = root.GetProperty("callId").GetString()!;
                        var sid = root.TryGetProperty("sessionId", out var sidEl) && sidEl.ValueKind == JsonValueKind.String
                            ? sidEl.GetString() : null;
                        if (sid is null) throw new InvalidOperationException("tool_result 缺 sessionId 字段");
                        if (!root.TryGetProperty("result", out var resultEl))
                            throw new InvalidOperationException("tool_result 缺 result 字段");
                        var (req2, onAssistant2) = host.ContinueWithToolResult(sid, resultEl);
                        pending[callId] = onAssistant2;
                        Send(new { op = "llm_request", callId, session = req2 });
                        break;
                    }
                    case "orchestrate":
                    {
                        // J5：编排入口（Sequential/Supervisor）——见 Orchestrator
                        var orcCallId = root.GetProperty("callId").GetString()!;
                        var orch = new Orchestrator(host);
                        Send(orch.Start(orcCallId, root));
                        break;
                    }
                    case "shutdown":
                        return 0;
                }
            }
            catch (Exception ex)
            {
                // 契约修复（E1）：异常也必须回 result ok:false——否则 TS 侧
                // pending[callId] 永不 resolve（泄漏+挂起到超时）
                var ecid = root.TryGetProperty("callId", out var ec) && ec.ValueKind == JsonValueKind.String ? ec.GetString() : null;
                if (!string.IsNullOrEmpty(ecid))
                    Send(new { op = "result", callId = ecid, ok = false, error = ex.Message, errorCode = "E_AGENT" });
                Send(new { op = "log", level = "error", message = ex.Message });
            }
        }
        return 0;
    }
}

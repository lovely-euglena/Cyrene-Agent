import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const chatPageSource = fs.readFileSync(fileURLToPath(new URL("./ChatPage.tsx", import.meta.url)), "utf8");
const runControllerSource = fs.readFileSync(fileURLToPath(new URL("./run/AgentRunController.ts", import.meta.url)), "utf8");

describe("ChatPage feedback", () => {
  it("统一反馈入口承接错误上报与确认流程，不残留浏览器默认弹窗", () => {
    expect(chatPageSource).toContain("useFeedback");
    // 错误上报与失败提示走轻提示 / 模态框
    expect(chatPageSource).toMatch(/feedback\.notice\(\{\s*tone:\s*"error"/);
    expect(chatPageSource).toMatch(/feedback\.alert\(\{/);
    expect(chatPageSource).toMatch(/feedback\.confirm\(\{/);
    // 破坏性选择走确认弹窗
    expect(chatPageSource).not.toContain("window.alert");
    expect(chatPageSource).not.toContain("window.confirm");
  });
});

describe("ChatPage 轨迹回退派发（CTA Phase 1）", () => {
  it("edit 派发 replace_user、regenerate 派发 keep_user，锚点保留原 user 消息 ID", () => {
    // restartLastChatTurn 接收必填 disposition：edit 传 replace_user，regenerate 传 keep_user
    expect(chatPageSource).toMatch(/restartLastChatTurn\(\s*[\w.]+,\s*[\w.]+,\s*"replace_user"/);
    expect(chatPageSource).toMatch(/restartLastChatTurn\(\s*[\w.]+,\s*[\w.]+,\s*"keep_user"/);
    // 派发 input 携带轨迹回退元数据：锚点 = 通过校验的原 user 消息 ID
    expect(chatPageSource).toMatch(/transcriptRewind:\s*\{\s*anchorUserTurnId:\s*expectedUserMessageId,\s*disposition,?\s*\}/);
  });

  it("桌面四模式的 run 入口只允许结构化 currentUser，不把完整 UI 历史作为输入", () => {
    expect(runControllerSource).toContain("currentUser");
    expect(runControllerSource).not.toMatch(/run\(\{[\s\S]*messages:/);
  });
});

describe("ChatPage 自动开卷失败告警", () => {
  it("openExam 返回 false 或抛异常时输出 console.warn 并指向本会话试卷列表", () => {
    expect(chatPageSource).toMatch(
      /openExam\(event\.examId,\s*event\.conversationId\)[\s\S]{0,300}?if \(!opened\) console\.warn\([^\n]*本会话试卷/,
    );
    expect(chatPageSource).toMatch(
      /\.catch\(\(error\) => console\.warn\("\[learn-exam\] 自动开卷异常",\s*event\.examId,\s*error\)\)/,
    );
  });
});

describe("ChatPage 上下文压缩呼吸条接线", () => {
  it("订阅主进程推送的压缩阶段，并与手动压缩共用同一条尾部呼吸提示", () => {
    // 自动压缩发生在 run 开始前的主进程侧，渲染端没有 AG-UI 事件可听，只能订阅 IPC 推送
    expect(chatPageSource).toContain("onCompactionPhase");
    // 自动压缩只在本会话命中时才显示，避免切到别的会话还挂着呼吸条
    expect(chatPageSource).toMatch(/compacting=\{[^}]*autoCompactingSessionId === activeSessionId[^}]*\}/);
  });
});

describe("ChatPage 对话级模型切换接线", () => {
  it("发送入口先等待模型切换屏障，保证切完立刻发送读到的是新模型", () => {
    // sendMessage 第一件事即 await barrier()：不等任何 UI 反馈也要保证因果序
    expect(chatPageSource).toMatch(/async function sendMessage\(content: string\) \{[\s\S]{0,300}?await modelSwitcher\.barrier\(\);/);
  });

  it("切模型与切档案走同一 operation token 切换器，不各自直连 IPC", () => {
    expect(chatPageSource).toContain("createSessionModelSwitcher");
    expect(chatPageSource).toMatch(/onSelectSessionModel=\{\(model\) => \{[\s\S]{0,300}?modelSwitcher\.switchModel\(/);
    const profileSelectionStart = chatPageSource.indexOf("onSelectModelProfile={(modelProfileId) => {");
    const profileSelectionEnd = chatPageSource.indexOf("\n            }}", profileSelectionStart);
    const profileSelectionSource = chatPageSource.slice(profileSelectionStart, profileSelectionEnd);
    expect(profileSelectionStart).toBeGreaterThan(-1);
    expect(profileSelectionEnd).toBeGreaterThan(profileSelectionStart);
    expect(profileSelectionSource).toContain("modelSwitcher.switchProfile(activeSessionId, modelProfileId)");
    expect(profileSelectionSource).toContain("setPendingModelProfileByMode");
    expect(profileSelectionSource).toContain("delete next[mode]");
    expect(chatPageSource).toContain("setPendingSessionModelByMode((current) => ({ ...current, [mode]: model }))");
    expect(chatPageSource).toContain("applyPendingSessionModel(");
    expect(chatPageSource).toContain("store.setSessionModel(sessionId, model)");
    // ensureSession 不再忽略失败结果：失败提示用户并清掉暂存（回退档案默认）
    expect(chatPageSource).toMatch(
      /applyPendingSessionModel\([\s\S]{0,500}?if \(!result\.ok\) \{[\s\S]{0,300}?feedback\.notice\(\{\s*tone: "error"[\s\S]{0,200}?pendingModelApplyFailed/,
    );
  });
});

describe("ChatPage 首条消息暂存工作区绑定", () => {
  // 复现"新开对话 → 最近项目选了历史工作区 → 发消息却报未绑定工作区"：
  // 欢迎页暂存路径不验证目录存在，sendMessage 里 setWorkspace 失败（如目录已被
  // 移动/删除）时若静默跳过，消息仍会入队，随后被主进程派发守卫拒绝。
  const start = chatPageSource.indexOf("async function sendMessage(content: string)");
  const end = chatPageSource.indexOf("async function submitTextToSession", start);
  const sendMessageSource = chatPageSource.slice(start, end);

  it("sendMessage 中暂存工作区绑定必须存在失败分支", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(sendMessageSource).toContain("setWorkspace(");
  });

  it("绑定失败必须提示用户并中止发送，不得静默入队后由派发守卫拒绝", () => {
    // 失败分支：可见反馈（错误弹窗）+ 不继续入队（块级 return；按缩进区分回调内的 return next）
    expect(sendMessageSource).toMatch(
      /workspaceResult[\s\S]{0,1200}?\} else \{[\s\S]{0,600}?feedback\.alert\([\s\S]{0,800}?\n        return;/,
    );
  });

  it("欢迎页从最近项目选定工作区时必须验证目录可用，失效路径不得显示为已选上", () => {
    // selectRecentProject → applyWorkspaceSelection（最近项目与系统选择框共用落地
    // 路径）：选中即走主进程 validateWorkspacePath 验证；目录已消失时提示重选，
    // 而不是让 UI 显示"已选上"、等发消息才被派发守卫拒绝
    const selectionStart = chatPageSource.indexOf("async function applyWorkspaceSelection");
    const selectionEnd = chatPageSource.indexOf("async function createNewTask", selectionStart);
    const selectionSource = chatPageSource.slice(selectionStart, selectionEnd);
    expect(selectionStart).toBeGreaterThan(-1);
    expect(selectionEnd).toBeGreaterThan(selectionStart);
    expect(selectionSource).toMatch(/validateWorkspacePath\(/);
    // 验证失败必须阻断落地（不设置 workspaceNames、不暂存）
    expect(selectionSource).toMatch(
      /if \(!validated\?\.ok\) \{[\s\S]{0,400}?return;/,
    );
  });
});

describe("ChatPage 后台任务终态通知（#182 第一刀）", () => {
  it("运行中只保留最近一条待发通知，空闲后补发而非丢弃", () => {
    expect(chatPageSource).toContain("pendingShellJobNoticeRef");
    expect(chatPageSource).toMatch(/if \(interactionBusyRef\.current\) \{\s*pendingShellJobNoticeRef\.current = event;\s*return;/);
    expect(chatPageSource).toMatch(/if \(!interactionBusy && pendingShellJobNoticeRef\.current\)/);
    expect(chatPageSource).toContain("showShellJobTerminalNotice(pending)");
  });

  it("interactionBusyRef 在 useEffect 中提交后更新，订阅 effect 依赖补全", () => {
    expect(chatPageSource).not.toMatch(/interactionBusyRef\.current = interactionBusy;\s*\n\s*useEffect/);
    expect(chatPageSource).toMatch(/useEffect\(\(\) => \{[\s\S]{0,200}?interactionBusyRef\.current = interactionBusy;/);
    expect(chatPageSource).toMatch(/\}, \[interactionBusy, showShellJobTerminalNotice\]\);/);
    expect(chatPageSource).toMatch(/\}, \[showShellJobTerminalNotice\]\);/);
    expect(chatPageSource).toMatch(/useCallback\(\(event: ShellJobTerminalEvent\) => \{[\s\S]*?\}, \[feedback, t\]\);/);
  });

  it("stopped 使用 warning 语气，仅失败/超时/非 0 退出用 error", () => {
    expect(chatPageSource).toMatch(/event\.status === "stopped"\s*\?\s*"warning"\s*:\s*"error"/);
    expect(chatPageSource).not.toMatch(/tone: event\.status === "exited" && event\.exitCode === 0 \? "info" : "error"/);
  });

  it("按 sessionId 识别其他会话任务并切换独立文案，避免误导归属", () => {
    expect(chatPageSource).toContain("activeSessionIdForNoticeRef");
    expect(chatPageSource).toMatch(/event\.sessionId && event\.sessionId !== activeSessionIdForNoticeRef\.current/);
    expect(chatPageSource).toContain("chatPage.shellJobTerminal.otherSessionNotice");
  });
});

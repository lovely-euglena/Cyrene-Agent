import { BrowserWindow, clipboard } from "electron";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { IPC, type PasteClipboardFilesResult } from "../../shared/ipc-channels";
import { createIpcScope, type IpcScope } from "../application/ipc-scope";
import { getCapabilityOrOpenAI } from "../orchestrator/vendors";
import { normalizeReasoningPreference } from "../../shared/reasoning";
import {
  listSavedModelProfiles,
  getDefaultModelProfile,
  loadModelSettings,
  saveModelProfile,
  saveModelSettings,
  loadVisionConfig,
  resolveSessionModelSettings,
} from "../settings/model-settings";
import { resolveSessionProfileBinding } from "../../shared/session-model";
import { resolveVendorRuntimeSettings } from "../orchestrator/vendors/runtime-settings";
import { resolveTransport } from "../orchestrator/vendors/transport-detector";
import { getSession, getSessionRecord } from "./chats-store";
import { describePendingAttachment } from "../rag/file-ingest";
import { processDocumentIndexRequest } from "../rag/document-index-ipc";
import {
  enqueueDocumentIndexJob,
  cancelDocumentIndexJob,
} from "../rag/document-index-queue";
import { retrieveQueuedDocumentChunks } from "../rag/document-index-worker";
import { validateCaptionImagePath, buildImageCaptionPrompt } from "../chat/image-caption";
import { decideImageSendStrategy } from "../chat/image-send-strategy";
import type { WindowManager } from "../windows/window-manager";
import { reactChatSession, reactChatSettingsSection, reactChatWindow } from "../windows/window-state";
import {
  activeChatTargetRegistry,
  parseActiveTargetPayload,
} from "../plugin-host/active-chat-target";
import { activeConversationRegistry } from "./active-conversation-registry";
import { flushSummaryMemory } from "../memory/summary-memory-scheduler";

export interface ChatUiIpcDependencies {
  live2dWindowLifecycle: { getDiagnostics(): unknown };
  get windowManager(): WindowManager | null;
  /** 传入共享 scope 以便退出时统一注销；缺省时使用独立 scope。 */
  ipc?: IpcScope;
}

// 活动会话不再用模块变量记录：activeChatTargetRegistry 同时维护会话、模式、
// 渲染目标标识与失效监听，供语音输入租约冻结提交目标使用。

/** 兼容旧语义：当前活动会话 ID（无目标或欢迎页时为 null）。 */
export function getActiveChatSessionId(): string | null {
  return activeChatTargetRegistry.getActive()?.sessionId ?? null;
}

activeChatTargetRegistry.onInvalidated((_reason, affected) => {
  if (!affected) return;
  activeConversationRegistry.clearWindow(affected.webContentsId);
  void flushSummaryMemory(affected.sessionId).catch((error) => {
    console.warn("[SummaryMemory] flush on chat window invalidation failed:", affected.sessionId, error);
  });
});

export function registerChatUiIpc(deps: ChatUiIpcDependencies): void {
  const { live2dWindowLifecycle } = deps;
  const ipc = deps.ipc ?? createIpcScope();

  ipc.handle(IPC.LIVE2D_GET_MAIN_DIAGNOSTICS, () => ({
    window: live2dWindowLifecycle.getDiagnostics(),
  }));

  ipc.on(IPC.CHAT_MINIMIZE, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipc.on(IPC.CHAT_CLOSE, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipc.on(IPC.CHAT_TOGGLE_MAXIMIZE, (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow) return;
    if (senderWindow.isMaximized()) {
      senderWindow.unmaximize();
    } else {
      senderWindow.maximize();
    }
  });

  ipc.handle(IPC.CHAT_IS_MAXIMIZED, (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });

  ipc.handle(IPC.CHAT_GET_REASONING_STATE, (_event, payload?: { sessionId?: unknown; modelProfileId?: unknown; model?: unknown }) => {
    const baseSettings = loadModelSettings();
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : undefined;
    // 会话存在（v1/v2 都读）：统一走会话级解析（binding + effective model，Invariant C），
    // 否则 UI 档位会按档案默认模型计算，与实际发送模型错档。
    // 不能回退顶层镜像：顶层可能是空壳（provider 指向别家、三件套全空），
    // 与 channel bot 不回复是同一病根。
    const sessionRecord = sessionId ? getSessionRecord(sessionId) : null;
    if (sessionRecord) {
      const settings = resolveSessionModelSettings(baseSettings, sessionRecord);
      const cap = getCapabilityOrOpenAI(settings.provider);
      return {
        providerKey: settings.provider,
        providerId: cap.id,
        model: settings.model,
        preference: settings.reasoning,
        manualReasoning: settings.manualReasoning,
        thinkingOverride: resolveVendorRuntimeSettings(settings).thinkingOverride,
        // PRO 档（reasoning.mode="pro"）仅 Responses 协议存在，UI 据此决定是否显示
        transport: resolveTransport({
          baseUrl: settings.baseUrl,
          explicitTransport: settings.explicitTransport,
          provider: settings.provider,
        }),
        modelProfileId: resolveSessionProfileBinding(baseSettings, sessionRecord).resolvedProfileId ?? null,
      };
    }
    // 欢迎页（无会话）：渲染端待定档案 > 默认档案（现状保留）。
    // 显式传了 modelProfileId 但档案已失效时，不接受其 model（避免旧档案模型串入回退档案，
    // Invariant B/C）；未传 modelProfileId 时默认档案即当前选择，可按其清单解析暂存 model。
    const profiles = listSavedModelProfiles(baseSettings);
    const requestedId = typeof payload?.modelProfileId === "string" && payload.modelProfileId ? payload.modelProfileId : undefined;
    const requestedModel = typeof payload?.model === "string" && payload.model ? payload.model : undefined;
    const requestedProfile = requestedId ? profiles.find((item) => item.id === requestedId) : undefined;
    const bindingProfileId = requestedId
      ? requestedProfile?.id
      : getDefaultModelProfile(baseSettings)?.id;
    const binding = resolveSessionProfileBinding(baseSettings, {
      modelProfileId: bindingProfileId,
      model: requestedModel,
    });
    const settings = binding.profile
      ? resolveSessionModelSettings(baseSettings, { modelProfileId: bindingProfileId, model: requestedModel })
      : baseSettings;
    const cap = getCapabilityOrOpenAI(settings.provider);
    return {
      providerKey: settings.provider,
      providerId: cap.id,
      model: settings.model,
      preference: settings.reasoning,
      manualReasoning: settings.manualReasoning,
      thinkingOverride: resolveVendorRuntimeSettings(settings).thinkingOverride,
      transport: resolveTransport({
        baseUrl: settings.baseUrl,
        explicitTransport: settings.explicitTransport,
        provider: settings.provider,
      }),
      modelProfileId: binding.resolvedProfileId ?? null,
    };
  });

  ipc.handle(IPC.CHAT_SET_REASONING, (_event, payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const p = payload as { sessionId?: unknown; modelProfileId?: unknown; providerKey?: unknown; preference?: unknown };
    if (typeof p.providerKey !== "string" || typeof p.preference !== "object" || !p.preference) return;
    const normalized = normalizeReasoningPreference(p.preference);
    if (!normalized) return;

    const current = loadModelSettings();
    const session = typeof p.sessionId === "string" ? getSession(p.sessionId) : undefined;
    if (session?.modelProfileId) {
      const profile = listSavedModelProfiles(current).find((item) => item.id === session.modelProfileId);
      if (!profile || profile.provider !== p.providerKey) return;
      saveModelProfile({ ...profile, reasoning: normalized });
      return;
    }

    // 无会话（欢迎页）：与 GET 对称——优先写渲染端待定档案，其次默认档案，
    // 都没有才写顶层镜像。否则 GET 读的是档案、SET 写的是顶层，切了等于没切。
    const profiles = listSavedModelProfiles(current);
    const requestedId = typeof p.modelProfileId === "string" && p.modelProfileId ? p.modelProfileId : undefined;
    const profile = profiles.find((item) => item.id === requestedId) ?? getDefaultModelProfile(current);
    if (profile) {
      if (profile.provider !== p.providerKey) return;
      saveModelProfile({ ...profile, reasoning: normalized });
      return;
    }

    if (current.provider !== p.providerKey) return;
    saveModelSettings({ reasoning: normalized });
  });

  ipc.handle(IPC.CHAT_INGEST_FILES, async (_event, paths: unknown) => {
    // !136 复审 P0 修复：preload（ingestDroppedFiles）发送的是 {path, mime} 对象数组，
    // 原实现只收 string[]——整个数组被过滤为空返回 []，Windows 粘贴非图片文件
    // （PDF/文本/压缩包）静默无附件。对齐上游 origin/origin e18c9759 的形态兼容：
    // string 与 {path, mime} 对象都接受。审查修复（P1-1）：mime 透传给
    // describePendingAttachment 兜底——无扩展名/异常扩展名图片（渲染端按 File.type
    // 已生成预览）此前被判 document/unsupported，附件 kind 与预览不一致。
    const list = Array.isArray(paths)
      ? paths.flatMap((entry): Array<{ path: string; mime?: string }> => {
        if (typeof entry === "string") return [{ path: entry }];
        if (entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string") {
          const path = (entry as { path: string }).path;
          const rawMime = (entry as { mime?: unknown }).mime;
          const mime = typeof rawMime === "string" && rawMime.trim() ? rawMime.trim() : undefined;
          return path ? [{ path, mime }] : [];
        }
        return [];
      })
      : [];
    if (list.length === 0) return [];
    try {
      return list.map(({ path: filePath, mime }) => describePendingAttachment(filePath, mime));
    } catch (err: any) {
      console.error("[Cyrene] ingestFiles ERROR:", err?.message || err);
      return [];
    }
  });

  ipc.handle(IPC.CHAT_PASTE_FILES, async (event): Promise<PasteClipboardFilesResult> => {
    const chatWindow = reactChatWindow;
    if (!chatWindow || chatWindow.isDestroyed() || event.sender !== chatWindow.webContents) {
      return { ok: false, error: "forbidden" };
    }
    const attachments: ReturnType<typeof describePendingAttachment>[] = [];
    const seenPaths = new Set<string>();
    try {
      // Electron 43 兼容（!136 审查 P0）：无参 clipboard.read(): ClipboardItem[] 是 Electron 44
      // 才有的 API——本仓依赖 ^43（d.ts 仅 read(format: string): string），运行时同样拿不到
      // ClipboardItem。本 handler 仅覆盖 URI-list（file://）场景（渲染层已按 hasFileUri 守卫
      // preventDefault），改用 read(format) 单格式读取。实测 Electron 43.7.7 Windows 上
      // availableFormats() 会漏报 text/uri-list（writeBuffer 写入后返回 []，read 却能读到），
      // 因此不再用 availableFormats 做前置门禁，直接 read("text/uri-list")（缺失格式返回 ""）。
      // Windows 的 CF_HDROP 场景不走此 handler（渲染层 web File 对象直取，见 ChatComposer
      // paste 分支）。审查 P1-7：仅聊天窗口可调用，避免其他窗口读取系统剪贴板中的本地文件路径。
      const uriList = clipboard.read("text/uri-list");
      if (!uriList) return { ok: true, attachments };
      for (const line of uriList.split(/\r?\n/)) {
        const value = line.trim();
        if (!value || value.startsWith("#")) continue;
        try {
          const url = new URL(value);
          if (url.protocol !== "file:") continue;
          const filePath = fileURLToPath(url);
          if (seenPaths.has(filePath)) continue;
          const fileStat = await stat(filePath);
          if (!fileStat.isFile()) continue;
          seenPaths.add(filePath);
          attachments.push(describePendingAttachment(filePath));
        } catch {
          // 忽略无效 URI、已删除文件和目录。
        }
      }
    } catch (err: any) {
      // 审查 P2-1：剪贴板读取失败必须与「没有可识别文件」区分，交由渲染层显示错误提示。
      console.error("[Cyrene] pasteClipboardFiles ERROR:", err?.message || err);
      return { ok: false, error: err?.message || String(err) };
    }
    return { ok: true, attachments };
  });

  ipc.handle(IPC.CHAT_PROCESS_DOCUMENTS, async (event, payload: unknown) => {
    const filePaths = payload && typeof payload === "object" && Array.isArray((payload as { filePaths?: unknown }).filePaths)
      ? (payload as { filePaths: unknown[] }).filePaths.filter((p): p is string => typeof p === "string")
      : [];
    if (filePaths.length === 0) return [];
    const query = typeof (payload as { query?: unknown }).query === "string"
      ? (payload as { query: string }).query
      : "";
    return processDocumentIndexRequest({
      filePaths,
      query,
      sender: event.sender,
      enqueue: enqueueDocumentIndexJob,
      retrieve: retrieveQueuedDocumentChunks,
    });
  });

  ipc.handle(IPC.CHAT_CANCEL_DOCUMENT_INDEX, (_event, payload: unknown) => {
    const jobId = payload && typeof payload === "object" ? (payload as { jobId?: unknown }).jobId : undefined;
    return typeof jobId === "string" && cancelDocumentIndexJob(jobId);
  });

  ipc.handle(IPC.CHAT_CAPTION_IMAGE, async (_event, payload: unknown) => {
    const filePath = payload && typeof payload === "object"
      ? (payload as { filePath?: unknown }).filePath
      : undefined;
    const hasAnnotations = payload && typeof payload === "object"
      ? (payload as { hasAnnotations?: unknown }).hasAnnotations === true
      : false;
    const validated = validateCaptionImagePath(filePath);
    if (!validated.ok) return { ok: false, error: validated.error };

    const visionCfg = loadVisionConfig();
    if (!visionCfg) {
      return { ok: false, error: "未配置视觉模型，无法分析图片" };
    }

    try {
      const { captionImage } = await import("../orchestrator/vision-captioner");
      const caption = await captionImage(
        { base64: validated.buffer.toString("base64"), mime: validated.mime },
        buildImageCaptionPrompt(hasAnnotations),
        visionCfg,
      );
      if (caption.startsWith("[错误")) {
        return { ok: false, error: caption };
      }
      return { ok: true, caption };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipc.handle(IPC.CHAT_GET_IMAGE_PREVIEW, (_event, payload: unknown) => {
    const filePath = payload && typeof payload === "object"
      ? (payload as { filePath?: unknown }).filePath
      : undefined;
    const validated = validateCaptionImagePath(filePath);
    if (!validated.ok) return { ok: false, error: validated.error };
    return {
      ok: true,
      dataUrl: `data:${validated.mime};base64,${validated.buffer.toString("base64")}`,
    };
  });

  ipc.handle(IPC.CHAT_GET_IMAGE_SEND_STRATEGY, (_event, payload: unknown) => {
    // 按会话统一解析（binding + effective model）：会话绑定的档案若声明了 multimodal
    // 则优先于全局值；无 sessionId / 会话不存在 → 回退全局（现行为）。
    const sessionId = payload && typeof payload === "object"
      ? (payload as { sessionId?: unknown }).sessionId
      : undefined;
    let settings = loadModelSettings();
    if (typeof sessionId === "string" && sessionId) {
      const sessionRecord = getSessionRecord(sessionId);
      if (sessionRecord) settings = resolveSessionModelSettings(settings, sessionRecord);
    }
    return decideImageSendStrategy({
      multimodal: settings.multimodal,
      vision: loadVisionConfig(),
    });
  });

  // 状态栏专用入口：打开/复用 reactChatWindow
  // 注意：必须用 deps.windowManager 实时读取 getter，不能在注册时解构。
  // registerChatUiIpc 在模块加载阶段调用，那时 windowManager 仍为 null，
  // 解构会捕获 null 并导致后续 ?. 永远短路，按钮点了打不开窗口。
  ipc.handle(IPC.CHATS_OPEN_IN_REACT_WINDOW, (_event, sessionId: string) => {
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) return false;
    void deps.windowManager?.openReactChatWindow(sessionId);
    return true;
  });

  // reactChatWindow → main：声明 ChatPage 已挂好 IPC 监听
  ipc.on(IPC.CHATS_REACT_READY, (event) => {
    console.info(`[ChatPerf] react-ready (renderer init + bundle + store hydrate)`);

    const win = reactChatWindow;
    if (!win || win.isDestroyed()) return;
    if (event.sender !== win.webContents) return;
    const pending = reactChatSession.markReady();
    if (pending) {
      win.webContents.send(IPC.CHATS_REACT_SWITCH_SESSION, pending);
    }
    // 设置入口定位：未 ready 期间挂起的 section 在 React 挂载完成后冲发
    const pendingSection = reactChatSettingsSection.markReady();
    if (pendingSection) {
      win.webContents.send(IPC.SETTINGS_SWITCH_SECTION, pendingSection);
    }
  });

  // 聊天窗口启动/切换会话时上报当前活跃目标（会话 + 模式 + 渲染目标标识）；
  // 只有聊天窗口的 webContents 可以登记，其他窗口的上报被忽略；main 广播给所有窗口
  ipc.handle(IPC.CHATS_SET_ACTIVE_SESSION, (event, payload: unknown) => {
    const chatWindow = reactChatWindow;
    if (!chatWindow || chatWindow.isDestroyed() || event.sender !== chatWindow.webContents) {
      return false;
    }
    let activeSessionId: string | null = null;
    const previousSessionId = activeConversationRegistry.get(event.sender.id)?.sessionId ?? null;
    if (payload == null) {
      activeChatTargetRegistry.clearActive(event.sender);
    } else {
      const parsed = parseActiveTargetPayload(payload);
      if (parsed) {
        activeChatTargetRegistry.setActive({ sender: event.sender, ...parsed });
        activeSessionId = parsed.sessionId;
      }
    }
    if (previousSessionId && previousSessionId !== activeSessionId) {
      void flushSummaryMemory(previousSessionId).catch((error) => {
        console.warn("[SummaryMemory] flush on session switch failed:", previousSessionId, error);
      });
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try { win.webContents.send(IPC.CHATS_ACTIVE_SESSION_CHANGED, activeSessionId); } catch { /* ignore */ }
    }
    return true;
  });

  ipc.handle(IPC.CHATS_GET_ACTIVE_SESSION, () => getActiveChatSessionId());
}

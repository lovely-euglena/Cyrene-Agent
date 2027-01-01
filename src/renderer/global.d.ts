// Global type augmentations for renderer

import type { ReviewSnapshot, ReviewRestoreOutcome } from "../shared/review-types";
import type { AppUpdateApi } from "../shared/app-update";
import type { PluginManagementApi, PluginPanelApi } from "../shared/plugin-management";
import type { MomentsApi } from "../shared/moments-types";
import type { WorkspaceListResult, WorkspaceReadResult } from "../shared/workspace-files-types";
import type { OpenInAppListResult, OpenInAppOpenResult } from "../shared/open-in-app-types";

interface SystemApi {
  openExternal: (url: string) => Promise<{ ok: boolean; error?: string }>;
}

interface ReviewApi {
  get: (runId: string) => Promise<ReviewSnapshot | null>;
  /** 把本次 Run 修改过的文件恢复到运行前状态 */
  restore: (runId: string) => Promise<ReviewRestoreOutcome>;
}

interface WorkspaceFilesApi {
  /** 列出工作区内某目录的条目（懒加载；隐藏文件已过滤，目录优先排序） */
  list: (sessionId: string, relPath: string) => Promise<WorkspaceListResult>;
  /** 读取工作区内某文件内容（预览用；1MB 上限、二进制拒绝） */
  read: (sessionId: string, relPath: string) => Promise<WorkspaceReadResult>;
}

interface OpenInAppApi {
  /** 探测本机可打开工作区的应用（主进程进程内缓存；不含固定的资源管理器项） */
  listApps: (sessionId: string) => Promise<OpenInAppListResult>;
  /** 执行打开动作：explorer 固定项 + 探测到的应用 id */
  open: (sessionId: string, appId: string) => Promise<OpenInAppOpenResult>;
}

/** 聊天窗口通过 contextBridge 暴露的 window.chat（对应 preload 的 chatApi）。
 *  只声明渲染端实际使用的方法面，完整实现见 src/preload/index.ts。 */
interface ChatWindowApi {
  minimize: () => void;
  close: () => void;
  toggleMaximize: () => void;
  /** 已启用的贴纸列表（主进程返回 { id, src } 结构） */
  getEnabledStickers: () => Promise<Array<{ id: string; src: string }>>;
  /** 读取本地图片并转为 dataUrl 预览；失败返回 ok=false + error */
  getImagePreview: (filePath: string) => Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  /** 主进程通用设置（只声明渲染端读取的字段） */
  getGeneralSettings: () => Promise<{
    language?: string;
    currentStyleId?: string;
    ttsEarlyReadSplitEnabled?: boolean;
    ttsEarlyReadSplitMode?: "sentence" | "paragraph";
  }>;
}

/** 设置窗口通过 contextBridge 暴露的 window.settings（对应 preload 的 settingsApi）。
 *  只声明聊天页技能/工具模式面板用到的子集，完整实现见 src/preload/index.ts。 */
interface SettingsWindowApi {
  onSwitchSection?: (callback: (section: string) => void) => (() => void) | void;
  /** 请求主进程打开设置页并定位到指定标签（main 回推 onSwitchSection） */
  openSection?: (section?: string) => Promise<unknown>;
  /** 打开本地音乐窗口；原生窗口未启用时返回 false */
  openMusicWindow?: () => Promise<boolean>;
  getSkillCatalog: () => Promise<unknown>;
  getSkillModeOverrides: () => Promise<unknown>;
  /** 重新扫描技能目录；失败返回 ok=false + error */
  rescanSkills: () => Promise<{ ok: boolean; error?: string }>;
  setSkillModeOverride: (skillId: string, mode: string, next: boolean) => Promise<unknown>;
  getToolCatalog: () => Promise<unknown>;
  getToolModeOverrides: () => Promise<unknown>;
  getGeneral: () => Promise<unknown>;
  setToolModeOverride: (toolId: string, mode: string, next: boolean) => Promise<unknown>;
  // MCP 服务器管理（设置页 MCP 面板用）
  addMcpServer: (config: import("./settings/shared/types").McpServerConfigView) => Promise<{ ok: boolean; toolIds?: string[]; error?: string }>;
  removeMcpServer: (serverId: string) => Promise<{ ok: boolean; error?: string }>;
  listMcpServers: () => Promise<Array<{ id: string; name: string; connected: boolean; toolCount: number; toolIds: string[] }>>;
  listMcpServerConfigs: () => Promise<import("./settings/shared/types").McpServerConfigView[]>;
  saveGeneral: (payload: Record<string, unknown>) => Promise<unknown>;
  /** 「一键复制全局配置」（IKJMO8）：全局 Git 配置 → 应用独立配置文件 */
  copyGlobalGitConfig: () => Promise<{ ok: boolean; copied: string[]; path: string; message?: string }>;
  getPermissionLevel: () => Promise<{ level: string }>;
  setPermissionLevel: (level: string) => Promise<{ ok: boolean; level?: string; error?: string }>;
  openChromeGpu: () => void;
  openCustomStylePrompt: () => Promise<unknown>;
  channelsGetStatus: () => Promise<unknown>;
  // 云端同步（IKJK2I 设置页「云端」面板；动作类统一 SyncOpResult<T>）
  syncGetConfig?: () => Promise<import("../shared/sync-types").SyncConfigPublic>;
  syncSaveConfig?: (
    input: import("../shared/sync-types").SyncSaveConfigInput,
  ) => Promise<import("../shared/sync-types").SyncOpResult<import("../shared/sync-types").SyncConfigPublic>>;
  syncGetStatus?: () => Promise<import("../shared/sync-types").SyncStatus>;
  syncNow?: () => Promise<import("../shared/sync-types").SyncOpResult<import("../shared/sync-types").SyncStatus>>;
  syncPair?: (
    input: import("../shared/sync-types").SyncPairInput,
  ) => Promise<import("../shared/sync-types").SyncOpResult<import("../shared/sync-types").SyncConfigPublic>>;
  syncPairCode?: () => Promise<import("../shared/sync-types").SyncOpResult<import("../shared/sync-types").SyncPairCodeResult>>;
  syncUnpair?: () => Promise<import("../shared/sync-types").SyncOpResult<import("../shared/sync-types").SyncConfigPublic>>;
  /** main → 设置页：同步配置 / 状态变化广播（保存 / 配对 / 解除配对 / 手动同步终态；面板据此刷新） */
  onSyncChanged?: (callback: () => void) => (() => void) | void;
  setPetAlwaysOnTop: (value: boolean) => void;
  setPetVisible: (value: boolean) => void;
  setPetZoom: (value: number) => void;
  // 便携模式 / 缓存目录（通用设置「数据与存储」）
  getPortableStatus?: () => Promise<import("../shared/portable-mode").PortableDataLocationStatus>;
  pickPortableDir?: () => Promise<string | null>;
  applyPortableMode?: (payload: { enabled: boolean; dir: string }) =>
    Promise<import("../shared/portable-mode").PortableApplyResult>;
  getCacheDirStatus?: () => Promise<{ effectiveDir: string; override: string | null; portableActive: boolean }>;
  pickCacheDir?: () => Promise<string | null>;
  setCacheDir?: (dir: string) => Promise<{ ok: boolean; changed: boolean; restartRequired: boolean }>;
  // OCR（OCR 设置页：本地引擎可用性 + 语言列表）
  getOcrStatus?: () => Promise<import("../shared/ocr").OcrStatus>;
  // 文档转换（偏好设置：Pandoc 路径检测，走 .NET 文档组件）
  detectPandoc?: (pandocPath?: string) => Promise<{ ok: boolean; version?: string; exe?: string; formats?: number; error?: string }>;
  // WSL（偏好设置：探测本机 WSL 与已安装发行版，只读）
  detectWsl?: () => Promise<{ executable: string | null; distros: string[] }>;
  // WSL（偏好设置：重启 WSL，让 Windows 侧分区/盘符变更后的挂载刷新）
  restartWsl?: () => Promise<{ ok: boolean; error?: string }>;
  // 云存储（云存储设置页：档案 CRUD + 测试连接）
  cloudStorageProfiles?: () => Promise<import("../shared/cloud-storage").CloudStorageProfileView[]>;
  cloudStorageSaveProfile?: (profile: Record<string, unknown>) => Promise<import("../shared/cloud-storage").CloudStorageProfileView>;
  cloudStorageRemoveProfile?: (id: string) => Promise<boolean>;
  cloudStorageTestProfile?: (id: string) => Promise<{ ok: boolean; latencyMs?: number }>;
  // 界面字体（外观设置：导入/恢复默认）
  pickUiFont?: () => Promise<string | null>;
  importUiFont?: (sourcePath: string) => Promise<import("../shared/ui-font").UiFont>;
  resetUiFont?: () => Promise<import("../shared/ui-font").UiFont>;
  // 昔涟设置：RAG 模型操作（打开目录/安装说明/下载站/体检/删除缓存）
  cyreneModelAction?: (verb: "open-docs" | "open-dir" | "open-site" | "open-model-downloader" | "check-model-update" | "delete-embedding") =>
    Promise<{ ok: boolean; message?: string; dir?: string; error?: string }>;
  listModelProfiles: () => Promise<{ profiles: Array<{
    id: string;
    provider: string;
    displayName?: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    explicitTransport?: import("../shared/api-endpoint").ApiTransport;
    reasoning?: import("../shared/reasoning").ReasoningPreference;
    contextWindowTokens?: number;
    multimodal?: boolean;
    modelOptions?: Record<string, { contextWindowTokens?: number; multimodal?: boolean }>;
    /** 档案内可切换的模型清单；缺省 = 单模型档案（编辑页按 [model] 展示） */
    models?: string[];
    dsFilesAutoCleanup?: boolean;
    dsFilesWarnThreshold?: number;
    dsFilesCleanupThreshold?: number;
  }>; defaultModelProfileId?: string }>;
  saveModelProfile: (profile: {
    id?: string;
    provider: string;
    displayName?: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    explicitTransport?: import("../shared/api-endpoint").ApiTransport;
    reasoning?: import("../shared/reasoning").ReasoningPreference;
    contextWindowTokens?: number;
    multimodal?: boolean;
    modelOptions?: Record<string, { contextWindowTokens?: number; multimodal?: boolean }>;
    models?: string[];
    dsFilesAutoCleanup?: boolean;
    dsFilesWarnThreshold?: number;
    dsFilesCleanupThreshold?: number;
  }) => Promise<{ added: boolean; profiles: unknown[]; defaultModelProfileId?: string }>;
  deleteModelProfile: (id: string) => Promise<unknown>;
  setDefaultModelProfile: (id: string) => Promise<unknown>;
  getConfig: () => Promise<{
    memoryMode?: "vector" | "summary" | "wiki" | "off";
    vision?: { baseUrl: string; apiKey: string; model: string };
    thinkingOverride?: -1 | 0 | 1;
    disableMaxToken?: boolean;
    modelRequestMaxRetries?: number;
  }>;
  saveConfig: (config: Record<string, unknown>) => Promise<unknown>;
  testConnection: (config: {
    provider: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    /** 复审 P1-6：被测档案 id（掩码空 key 时主进程按槽位回填真 key）。 */
    profileId?: string;
    explicitTransport?: import("../shared/api-endpoint").ApiTransport;
    reasoning?: import("../shared/reasoning").ReasoningPreference;
    manualReasoning?: import("../shared/manual-reasoning").ManualReasoningConfig;
  }) => Promise<{ ok: boolean; latency?: number; sample?: string; error?: string }>;
  previewReasoning: (config: {
    provider: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    explicitTransport?: import("../shared/api-endpoint").ApiTransport;
    reasoning?: import("../shared/reasoning").ReasoningPreference;
    manualReasoning?: import("../shared/manual-reasoning").ManualReasoningConfig;
  }) => Promise<Record<string, unknown>>;
  testVision: (config: { baseUrl: string; apiKey: string; model: string }) => Promise<{ ok: boolean; latency?: number; sample?: string; error?: string }>;
  dsFilesQuota: (config: { profileId?: string; baseUrl: string; apiKey: string }) => Promise<{ ok: boolean; quota?: { count: number; totalBytes: number; quotaBytes: number; quotaCount: number; byteUsage: number; countUsage: number }; error?: string }>;
  dsFilesCleanup: (config: { profileId?: string; baseUrl: string; apiKey: string }) => Promise<{ ok: boolean; result?: { deleted: number; failed: number; freedBytes: number; byteUsage: number; countUsage: number; reachedTarget: boolean }; error?: string }>;
  getTimeoutSettings: () => Promise<import("../shared/timeout-types").TimeoutSettings>;
  saveTimeoutSettings: (config: Partial<import("../shared/timeout-types").TimeoutSettings>) => Promise<import("../shared/timeout-types").TimeoutSettings>;
}

interface BrowserPanelApi {
  getState: () => Promise<import("../shared/browser-panel-types").BrowserPanelState | null>;
  setBounds: (bounds: import("../shared/browser-panel-types").BrowserPanelBounds | null) => Promise<boolean>;
  navigate: (url: string) => Promise<import("../shared/browser-panel-types").BrowserPanelResult>;
  goBack: () => Promise<boolean>;
  goForward: () => Promise<boolean>;
  reload: () => Promise<boolean>;
  stop: () => Promise<boolean>;
  clearCookies: () => Promise<import("../shared/browser-panel-types").BrowserPanelResult>;
  newTab: () => Promise<boolean>;
  openInNewTab: (url: string) => Promise<import("../shared/browser-panel-types").BrowserPanelResult>;
  openExam: (examId: string, conversationId: string) => Promise<boolean>;
  activateTab: (tabId: string) => Promise<boolean>;
  closeTab: (tabId: string) => Promise<boolean>;
  startElementPicker: () => Promise<boolean>;
  cancelElementPicker: () => Promise<boolean>;
  onStateChanged: (callback: (state: import("../shared/browser-panel-types").BrowserPanelState) => void) => () => void;
  onElementSelected: (callback: (element: import("../shared/browser-panel-types").BrowserElementSelection) => void) => () => void;
  onOpenForControl: (callback: () => void) => () => void;
}

declare global {
  interface Window {
    cyrene?: {
      quit: () => void;
    };
    cyreneAvatar?: {
      get: () => Promise<string | null>;
      upload: () => Promise<boolean>;
      reset: () => Promise<void>;
      onChanged: (callback: () => void) => () => void;
    };
    system?: SystemApi;
    news?: import("../shared/news-types").NewsApi;
    review?: ReviewApi;
    workspaceFiles?: WorkspaceFilesApi;
    openInApp?: OpenInAppApi;
    appUpdate?: AppUpdateApi;
    plugins?: PluginManagementApi;
    pluginPanel?: PluginPanelApi;
    moments?: MomentsApi;
    toast?: ToastRendererApi;
    chat?: ChatWindowApi;
    settings?: SettingsWindowApi;
    browserPanel?: BrowserPanelApi;
    learnExamPage: import("../../shared/learn-exam").LearnExamPageApi;
    memoryPanel?: import("./settings/shared/types").MemoryPanelApi;
    knowledgeBase?: import("../shared/knowledge-base-types").KnowledgeBaseApi;
    tts?: {
      loadSettings: () => Promise<Record<string, unknown>>;
      saveSettings: (patch: Record<string, unknown>) => Promise<unknown>;
    };
    call?: {
      start: () => void;
      sendAudioFrame: (frame: ArrayBuffer) => void;
      turnEnd: () => void;
      ttsDone: () => void;
      stop: () => void;
      onState: (callback: (state: string) => void) => () => void;
      onAsrResult: (callback: (data: { partial?: string; final?: string }) => void) => () => void;
      onTtsAudio: (callback: (data: { base64: string; text?: string }) => void) => () => void;
      onError: (callback: (data: { message: string }) => void) => () => void;
    };
    live2dSpeech?: {
      prepare: () => void;
      startMouth: (durationMs: number) => void;
      stopMouth: () => void;
    };
    cyreneScheduler?: import("./settings/scheduler/types").SchedulerApi;
  }
}

// 注意：静态资源（*.png / *.svg / *.md?raw 等）的 declare module 通配声明
// 不在此文件声明——本文件因类型导入而成为"模块"，模块内的通配声明不参与模块解析。
// 这些声明已移至脚本式的 assets.d.ts。

export {};

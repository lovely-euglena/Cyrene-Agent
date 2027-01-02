import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const state = {
    general: {
      petVisible: true,
      petVisibilityPersist: true,
      petTrayTempToggle: false,
    } as Record<string, unknown>,
  };
  return {
    state,
    saveGeneralSettings: vi.fn((patch: Record<string, unknown>) => {
      state.general = { ...state.general, ...patch };
      return state.general;
    }),
  };
});

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "C:/temp") },
  BrowserWindow: {},
  dialog: { showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  nativeTheme: { on: vi.fn(), shouldUseDarkColors: false },
}));

vi.mock("../cache-dir", () => ({ hfModelCacheDir: vi.fn(() => "C:/cache"), resolveCacheDir: vi.fn(() => "C:/cache") }));
vi.mock("../style-prompt", () => ({ ensureCustomStylePrompt: vi.fn() }));
vi.mock("../code-git/dedicated-git-config", () => ({ copyGlobalConfigToDedicated: vi.fn() }));
vi.mock("../windows/window-state", () => ({
  reactChatWindow: null,
  sidebarWindow: null,
  tasksWindow: null,
  settingsWindow: null,
}));
vi.mock("../rag/reranker", () => ({
  initReranker: vi.fn(),
  getRerankerInstallStatus: vi.fn(),
  resetReranker: vi.fn(),
}));
vi.mock("./secrets-keyring", () => ({
  maskGeneralSettingsForUi: vi.fn((value: unknown) => value),
  maskModelSettingsForUi: vi.fn((value: unknown) => value),
}));
vi.mock("../rag", () => ({ switchEmbeddingModel: vi.fn() }));
vi.mock("../rag/embedding-switch-finalize", () => ({ finalizeEmbeddingModelSwitch: vi.fn() }));
vi.mock("../rag/embedding-sidecar", () => ({ resolveSidecarPath: vi.fn(() => "sidecar.exe") }));
vi.mock("../embedding-manager", () => ({
  downloadEmbeddingModel: vi.fn(),
  deleteEmbeddingModel: vi.fn(() => []),
}));
vi.mock("../orchestrator/vendors/test-connection", () => ({ testVendorConnection: vi.fn() }));
vi.mock("./vision-test", () => ({ testVisionConnection: vi.fn() }));
vi.mock("../orchestrator/vendors", () => ({ getAdapterForConfig: vi.fn() }));
vi.mock("./model-settings", () => ({
  normalizeModelSettings: vi.fn((value: unknown) => value),
  getPublicModelConfig: vi.fn(() => ({})),
  listSavedModelProfiles: vi.fn(() => []),
  resolveTestConnectionApiKey: vi.fn(),
  resolveVisionTestApiKey: vi.fn(),
  saveModelProfile: vi.fn(),
  setDefaultModelProfile: vi.fn(),
  saveModelSettings: vi.fn((value: unknown) => value),
}));
vi.mock("../timeout-manager", () => ({
  getTimeoutSettings: vi.fn(() => ({})),
  saveTimeoutSettings: vi.fn((value: unknown) => value),
}));
vi.mock("../chats/chats-ipc", () => ({ broadcastChatsChanged: vi.fn() }));
vi.mock("../orchestrator/wsl-runtime", () => ({ discoverWsl: vi.fn(), restartWsl: vi.fn() }));
vi.mock("../memory/memory-mode", () => ({ normalizeMemoryMode: vi.fn((mode: unknown) => mode) }));
vi.mock("../system-ui-theme", () => ({
  getEffectiveUiTheme: vi.fn(),
  watchSystemUiTheme: vi.fn(),
}));
vi.mock("../sync-mcp-builtin", () => ({
  syncPlaywrightMcp: vi.fn(),
  syncFilesystemMcp: vi.fn(),
}));

import { IPC } from "../../shared/ipc-channels";
import { registerSettingsIpc } from "./settings-ipc";

describe("settings IPC · pet visibility controls (IKM0TM)", () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const listeners = new Map<string, (...args: any[]) => void>();

  beforeEach(() => {
    handlers.clear();
    listeners.clear();
    mocks.state.general = { petVisible: true, petVisibilityPersist: true, petTrayTempToggle: false };
    mocks.saveGeneralSettings.mockClear();

    registerSettingsIpc({
      windowManager: null,
      getGeneralSettings: () => mocks.state.general as never,
      saveGeneralSettings: mocks.saveGeneralSettings as never,
      getModelSettings: () => ({}) as never,
      saveModelSettings: vi.fn((value: unknown) => value) as never,
      runtimeStateService: { getState: vi.fn(() => ({})) } as never,
      proactiveLifecycle: { getProactiveChatService: () => null },
      reconcileUserMemoryIndex: vi.fn(async () => {}),
      embeddingIndexService: {} as never,
      syncVolcanoSearchMcp: vi.fn(),
      syncPlaywrightMcp: vi.fn(),
      syncFilesystemMcp: vi.fn(),
      ipc: {
        handle: (channel, listener) => { handlers.set(channel, listener); },
        removeHandler: vi.fn(),
        on: (channel, listener) => { listeners.set(channel, listener); },
        dispose: vi.fn(),
      },
    });
  });

  it("persists petVisibilityPersist and petTrayTempToggle through their IPC channels", () => {
    listeners.get(IPC.SETTINGS_SET_PET_VISIBILITY_PERSIST)!({}, false);
    expect(mocks.saveGeneralSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ petVisibilityPersist: false }),
    );

    listeners.get(IPC.SETTINGS_SET_PET_TRAY_TEMP_TOGGLE)!({}, true);
    expect(mocks.saveGeneralSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ petTrayTempToggle: true }),
    );
    expect(mocks.state.general.petVisibilityPersist).toBe(false);
    expect(mocks.state.general.petTrayTempToggle).toBe(true);
  });
});

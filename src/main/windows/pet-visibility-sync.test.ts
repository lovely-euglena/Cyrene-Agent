import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_DISCLAIMER_VERSION } from "../../shared/disclaimer";

const mocks = vi.hoisted(() => ({
  userDataDir: "",
  createdWindows: [] as Array<ReturnType<typeof createFakeWindow>>,
  createPetWindow: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: () => mocks.userDataDir,
    once: vi.fn(),
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  screen: { getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })) },
  nativeImage: { createFromPath: vi.fn(() => ({ isEmpty: () => true })) },
  nativeTheme: { shouldUseDarkColors: false },
}));
vi.mock("../startup/create-pet-window", () => ({
  createPetWindow: mocks.createPetWindow,
  PET_WINDOW_BASE_HEIGHT: 500,
  PET_WINDOW_BASE_WIDTH: 400,
}));
vi.mock("./create-aux-windows", () => ({
  createCallWindow: vi.fn(), createReactChatWindowShell: vi.fn(), createStickerManagerWindow: vi.fn(),
  createLazyReactChatWindowHandle: vi.fn(), createSettingsWindow: vi.fn(), createSidebarWindow: vi.fn(), createTasksWindow: vi.fn(),
  loadReactChatWindowPage: vi.fn(), loadOnboardingWindowPage: vi.fn(), createOnboardingBrowserWindow: vi.fn(),
  showReactChatWindow: vi.fn(),
}));
vi.mock("./startup-window-load", () => ({ CHAT_READY_TIMEOUT_MS: 1, loadWindowForStartup: vi.fn() }));
vi.mock("./create-music-player-window", () => ({ createMusicPlayerWindow: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock("../pet-window-movement", () => ({ PetWindowMoveController: class { dispose() {} finishDragging() {} moveRelative() {} queueAbsolute() {} } }));
vi.mock("./window-state", () => ({ setGetCurrentAppIconPath: vi.fn() }));
vi.mock("../locale-context", () => ({ updateLocaleContext: vi.fn() }));
vi.mock("../orchestrator/mcp-manager", () => ({
  addMcpServer: vi.fn(async () => ({ ok: true })),
  listMcpServers: () => [],
  removeMcpServer: vi.fn(async () => undefined),
}));
vi.mock("../app-icon", () => ({ getAppIconPath: vi.fn(() => "") }));
vi.mock("../orchestrator/tools/registry/tool-registration", () => ({ syncBuiltInToolToggles: vi.fn() }));
vi.mock("../settings/model-settings", () => ({ loadModelSettings: vi.fn(() => ({})), getPublicModelConfig: vi.fn(() => ({})) }));
vi.mock("../settings/launch-at-login", () => ({
  syncLaunchAtLogin: vi.fn(),
  resolveTrayLoginItemOptions: vi.fn(() => undefined),
  consumeInstallerLaunchAtLoginSelection: vi.fn(() => null),
  applyInstallerLaunchAtLoginSelection: vi.fn((settings: object) => settings),
}));
vi.mock("../system-ui-theme", () => ({ getEffectiveUiTheme: vi.fn(() => "pearl-white") }));

function createFakeWindow() {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  let visible = false;
  let destroyed = false;
  return {
    on: vi.fn((event: string, listener: (...args: any[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    once: vi.fn((event: string, listener: (...args: any[]) => void) => {
      const wrapped = (...args: any[]) => {
        listeners.set(event, (listeners.get(event) ?? []).filter((candidate) => candidate !== wrapped));
        listener(...args);
      };
      listeners.set(event, [...(listeners.get(event) ?? []), wrapped]);
    }),
    emit(event: string) { for (const listener of [...(listeners.get(event) ?? [])]) listener(); },
    hide: vi.fn(() => { visible = false; for (const listener of [...(listeners.get("hide") ?? [])]) listener(); }),
    show: vi.fn(() => { visible = true; for (const listener of [...(listeners.get("show") ?? [])]) listener(); }),
    destroy: vi.fn(() => { destroyed = true; for (const listener of [...(listeners.get("closed") ?? [])]) listener(); }),
    isDestroyed: vi.fn(() => destroyed),
    isVisible: vi.fn(() => visible),
    setAlwaysOnTop: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    getPosition: vi.fn(() => [0, 0]),
    webContents: { send: vi.fn() },
  };
}

async function setup(initialPetVisible: boolean) {
  vi.resetModules();
  mocks.createdWindows = [];
  mocks.createPetWindow.mockReset();
  mocks.createPetWindow.mockImplementation(() => {
    const window = createFakeWindow();
    mocks.createdWindows.push(window);
    return window;
  });

  const facade = await import("../settings/settings-facade");
  const { createWindowManager } = await import("./window-manager");
  const { handleGeneralSettingsChanged } = await import("../settings/general-settings-lifecycle");

  facade.saveGeneralSettings({
    petVisible: initialPetVisible,
    disclaimerAcceptedVersion: CURRENT_DISCLAIMER_VERSION,
  });
  const manager = createWindowManager({
    getCurrentAppIconPath: () => "icon",
    isDev: false,
    loadPetWindowSettingsSlice: () => facade.loadGeneralSettings(),
    persistPetWindowPosition: vi.fn(),
    loadPetVisible: () => facade.loadGeneralSettings().petVisible,
    savePetVisible: (visible) => {
      facade.saveGeneralSettings({ petVisible: visible });
    },
  });
  const deps = {
    windowManager: manager,
    tray: null,
    screenshotService: null,
    proactiveLifecycle: { getProactiveChatService: () => null },
    broadcastToAuxWindows: vi.fn(),
  };
  const unsubscribe = facade.onGeneralSettingsChanged((before, after) => {
    handleGeneralSettingsChanged(before, after, deps);
  });
  return { facade, manager, unsubscribe };
}

describe("pet visibility write-back + general settings lifecycle (IKLZKS-B)", () => {
  beforeEach(() => {
    mocks.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-pet-sync-"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lazy-created pet window is not shown before ready-to-show after a tray toggle", async () => {
    const { facade, manager, unsubscribe } = await setup(false);

    manager.togglePetWindow();
    expect(mocks.createdWindows).toHaveLength(1);
    const win = mocks.createdWindows[0];
    expect(facade.loadGeneralSettings().petVisible).toBe(true);
    expect(win.show).not.toHaveBeenCalled();

    win.emit("ready-to-show");
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.isVisible()).toBe(true);

    unsubscribe();
    manager.dispose();
  });

  it("executes each tray toggle visibility action only once", async () => {
    const { facade, manager, unsubscribe } = await setup(true);
    const win = manager.createPetWindow();
    win.emit("ready-to-show");
    win.show.mockClear();

    manager.togglePetWindow();
    expect(win.hide).toHaveBeenCalledTimes(1);
    expect(facade.loadGeneralSettings().petVisible).toBe(false);

    win.hide.mockClear();
    manager.togglePetWindow();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(facade.loadGeneralSettings().petVisible).toBe(true);

    unsubscribe();
    manager.dispose();
  });
});

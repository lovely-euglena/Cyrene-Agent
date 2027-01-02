import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GeneralSettings } from "./general-settings";
import type { WindowManager } from "../windows/window-manager";
import { applyGeneralSettings, handleGeneralSettingsChanged } from "./general-settings-lifecycle";
import { syncLaunchAtLogin } from "./launch-at-login";

const themeMock = vi.hoisted(() => ({ dark: false }));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "C:\\test-userdata") }, nativeImage: {},
  nativeTheme: { get shouldUseDarkColors() { return themeMock.dark; } },
}));
vi.mock("../windows/broadcast", () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock("../windows/window-state", () => ({ setGetCurrentAppIconPath: vi.fn() }));
vi.mock("../locale-context", () => ({ updateLocaleContext: vi.fn() }));
vi.mock("../orchestrator/mcp-manager", () => ({
  addMcpServer: vi.fn(), listMcpServers: () => [], removeMcpServer: vi.fn(),
}));
vi.mock("../app-icon", () => ({ getAppIconPath: vi.fn() }));
vi.mock("../orchestrator/tools/registry/tool-registration", () => ({ syncBuiltInToolToggles: vi.fn() }));
vi.mock("./model-settings", () => ({ loadModelSettings: vi.fn(), getPublicModelConfig: vi.fn() }));
vi.mock("./launch-at-login", () => ({
  syncLaunchAtLogin: vi.fn(),
  resolveTrayLoginItemOptions: vi.fn(() => undefined),
}));

function createHarness(petVisible = true) {
  const settings = {
    petVisible, petAlwaysOnTop: true, petZoom: 1, launchAtLogin: false,
    asrEngine: "off", searchEngine: "off",
  } as GeneralSettings;
  let visible = petVisible;
  const windowManager = {
    showPetWindow: vi.fn(() => { visible = true; }),
    hidePetWindow: vi.fn(() => { visible = false; }),
    setPetWindowAlwaysOnTop: vi.fn(),
    applyPetWindowZoom: vi.fn(),
    broadcast: vi.fn(),
  };
  const deps = {
    windowManager: windowManager as unknown as WindowManager,
    tray: null,
    screenshotService: null,
    proactiveLifecycle: { getProactiveChatService: () => null },
    broadcastToAuxWindows: vi.fn(),
    onWindowCornerRadiusChanged: vi.fn(),
  };
  return { settings, windowManager, deps, isVisible: () => visible };
}

describe("general settings window lifecycle", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps a pet hidden from the tray hidden when changing ASR provider (#85)", () => {
    const h = createHarness();
    h.windowManager.hidePetWindow();
    handleGeneralSettingsChanged(h.settings, { ...h.settings, asrEngine: "aliyun" }, h.deps);
    expect(h.isVisible()).toBe(false);
    expect(h.windowManager.showPetWindow).not.toHaveBeenCalled();
    expect(h.windowManager.setPetWindowAlwaysOnTop).not.toHaveBeenCalled();
    expect(h.windowManager.applyPetWindowZoom).not.toHaveBeenCalled();
    expect(syncLaunchAtLogin).not.toHaveBeenCalled();
  });

  it("keeps a temporarily shown pet visible when unrelated settings are saved", () => {
    const h = createHarness(false);
    h.windowManager.showPetWindow();
    handleGeneralSettingsChanged(h.settings, { ...h.settings, asrEngine: "local" }, h.deps);
    expect(h.isVisible()).toBe(true);
    expect(h.windowManager.hidePetWindow).not.toHaveBeenCalled();
  });

  it.each([true, false])("applies an explicit visibility change to %s", (visible) => {
    const h = createHarness(!visible);
    handleGeneralSettingsChanged(h.settings, { ...h.settings, petVisible: visible }, h.deps);
    expect(h.isVisible()).toBe(visible);
    expect(visible ? h.windowManager.showPetWindow : h.windowManager.hidePetWindow).toHaveBeenCalledOnce();
  });

  it("IKM0TM：启动与变化时同步托盘临时入口显隐，未变化不重复推送", () => {
    const h = createHarness();
    const setPetTempToggleEnabled = vi.fn();
    h.deps.tray = { setPetTempToggleEnabled } as never;

    applyGeneralSettings({ ...h.settings, petTrayTempToggle: true }, h.deps);
    expect(setPetTempToggleEnabled).toHaveBeenCalledWith(true);

    setPetTempToggleEnabled.mockClear();
    handleGeneralSettingsChanged(
      { ...h.settings, petTrayTempToggle: true },
      { ...h.settings, petTrayTempToggle: false },
      h.deps,
    );
    expect(setPetTempToggleEnabled).toHaveBeenCalledWith(false);

    setPetTempToggleEnabled.mockClear();
    handleGeneralSettingsChanged(
      { ...h.settings, petTrayTempToggle: false },
      { ...h.settings, petTrayTempToggle: false, asrEngine: "local" },
      h.deps,
    );
    expect(setPetTempToggleEnabled).not.toHaveBeenCalled();
  });

  it("IKM0TM：petVisible 等变化广播给已打开的设置页刷新", () => {
    const h = createHarness(true);
    handleGeneralSettingsChanged(
      { ...h.settings, petVisible: true },
      { ...h.settings, petVisible: false },
      h.deps,
    );
    expect(h.windowManager.broadcast).toHaveBeenCalledWith(
      "settings:general-changed",
      expect.objectContaining({ petVisible: false }),
    );
  });

  it("applies changed window preferences without revealing a hidden pet", () => {
    const h = createHarness();
    h.windowManager.hidePetWindow();
    handleGeneralSettingsChanged(h.settings, {
      ...h.settings, petAlwaysOnTop: false, petZoom: 1.5, launchAtLogin: true,
    }, h.deps);
    expect(h.isVisible()).toBe(false);
    expect(h.windowManager.setPetWindowAlwaysOnTop).toHaveBeenCalledWith(false);
    expect(h.windowManager.applyPetWindowZoom).toHaveBeenCalledWith(1.5);
    expect(syncLaunchAtLogin).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ getPath: expect.any(Function) }),
      undefined,
    );
  });

  it("syncs native windows when window corner radius changes (and only then)", () => {
    const h = createHarness();
    // 未变化：不通知 native
    handleGeneralSettingsChanged({ ...h.settings, windowCornerRadius: 24 }, { ...h.settings, windowCornerRadius: 24 }, h.deps);
    expect(h.deps.onWindowCornerRadiusChanged).not.toHaveBeenCalled();

    // 变化：通知一次且带上新值
    handleGeneralSettingsChanged({ ...h.settings, windowCornerRadius: 24 }, { ...h.settings, windowCornerRadius: 8 }, h.deps);
    expect(h.deps.onWindowCornerRadiusChanged).toHaveBeenCalledTimes(1);
    expect(h.deps.onWindowCornerRadiusChanged).toHaveBeenCalledWith(8);
  });

  it("broadcasts the resolved theme when the saved choice changes", () => {
    const h = createHarness();
    themeMock.dark = true;
    handleGeneralSettingsChanged(
      { ...h.settings, uiTheme: "pearl-white" },
      { ...h.settings, uiTheme: "system" },
      h.deps,
    );
    expect(h.windowManager.broadcast).toHaveBeenCalledWith("ui-theme:changed", "charcoal-pink");
  });

  it.each([true, false])("fully applies startup settings with petVisible=%s", (visible) => {
    const h = createHarness(visible);
    applyGeneralSettings(h.settings, h.deps);
    expect(visible ? h.windowManager.showPetWindow : h.windowManager.hidePetWindow).toHaveBeenCalledOnce();
    expect(h.windowManager.setPetWindowAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(h.windowManager.applyPetWindowZoom).toHaveBeenCalledWith(1);
    expect(syncLaunchAtLogin).toHaveBeenCalledWith(
      false,
      expect.objectContaining({ getPath: expect.any(Function) }),
      undefined,
    );
  });
});

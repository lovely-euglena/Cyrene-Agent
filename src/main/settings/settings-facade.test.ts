import fs from "fs";
import os from "os";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GeneralSettings } from "./general-settings";
import { normalizeGeneralSettings } from "./settings-facade";

const electronMock = vi.hoisted(() => ({
  userDataDir: "",
}));

vi.mock("electron", () => ({
  app: {
    getPath: () => electronMock.userDataDir,
  },
}));

describe("general window state persistence setting", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-window-state-settings-"));
  });

  it("defaults to true for fresh and legacy settings", () => {
    expect(normalizeGeneralSettings({}).rememberWindowState).toBe(true);
    expect(normalizeGeneralSettings({ petAlwaysOnTop: false } as never).rememberWindowState).toBe(true);
  });

  it("keeps an explicit false value", () => {
    expect(normalizeGeneralSettings({ rememberWindowState: false }).rememberWindowState).toBe(false);
  });

  it("round trips through general-settings.json", async () => {
    const first = await import("./settings-facade");
    first.saveGeneralSettings({ rememberWindowState: false });

    vi.resetModules();
    const reloaded = await import("./settings-facade");
    expect(reloaded.loadGeneralSettings().rememberWindowState).toBe(false);
  });
});

describe("dedicated git config sync (IKJMO8)", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-gitcfg-settings-"));
  });

  it("默认开：保存设置时同步独立配置文件（含身份与 include）", async () => {
    const facade = await import("./settings-facade");
    facade.saveGeneralSettings({ gitCommitAuthorName: "Sync", gitCommitAuthorEmail: "sync@example.com" });
    const file = path.join(electronMock.userDataDir, "git", "config");
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain('name = "Sync"');
    expect(text).toContain("path = ~/.gitconfig");
  });

  it("默认值 true / 显式 false 保留", () => {
    expect(normalizeGeneralSettings({}).gitUseDedicatedConfig).toBe(true);
    expect(normalizeGeneralSettings({ gitUseDedicatedConfig: false }).gitUseDedicatedConfig).toBe(false);
  });
});

describe("hosted tool configured persistence (!184)", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-hosted-tools-settings-"));
  });

  it("defaults to both unconfigured and normalizes malformed input", () => {
    expect(normalizeGeneralSettings({}).hostedToolConfigured).toEqual({ ssh: false, storage: false });
    expect(normalizeGeneralSettings({ hostedToolConfigured: { ssh: true, storage: "yes" } } as never).hostedToolConfigured)
      .toEqual({ ssh: true, storage: false });
  });

  it("round trips through general-settings.json and restores tool visibility after restart", async () => {
    const first = await import("./settings-facade");
    first.saveGeneralSettings({ hostedToolConfigured: { ssh: true, storage: true } });

    vi.resetModules();
    const reloaded = await import("./settings-facade");
    const general = reloaded.loadGeneralSettings();
    expect(general.hostedToolConfigured).toEqual({ ssh: true, storage: true });

    const registry = await import("../orchestrator/tools/registry/tool-registry");
    registry.setHostedToolConfigured({ ssh: false, storage: false });
    registry.restoreHostedToolConfiguredFromSettings(
      general.hostedToolConfigured?.ssh,
      general.hostedToolConfigured?.storage,
    );
    await import("../orchestrator/tools/built-in-tools");
    const ids = new Set(registry.toolRegistry.getEnabledTools().map((tool) => tool.id));
    expect(ids.has("ssh_exec")).toBe(true);
    expect(ids.has("cloud_upload")).toBe(true);
    expect(ids.has("music_play")).toBe(false);
    registry.setHostedToolConfigured({ ssh: false, storage: false });
  });

  it("ssh profile save marks and persists configured state (real tool path)", async () => {
    const first = await import("./settings-facade");
    const { createSshTools } = await import("../ssh/ssh-tools");
    const call = vi.fn(async (op: string) => {
      if (op === "profiles.list") return [];
      if (op === "profiles.upsert") {
        return { id: "p-new", name: "NAS", host: "192.168.1.10", port: 22, username: "cyrene", authType: "password", hasPassword: true };
      }
      throw new Error(`unexpected op: ${op}`);
    });
    const saveTool = createSshTools(call).find((tool) => tool.id === "ssh_profile_save")!;
    const result = await saveTool.execute({
      action: "add", name: "NAS", host: "192.168.1.10", username: "cyrene", password: "secret",
    });
    expect(result).toContain("已保存");

    vi.resetModules();
    const reloaded = await import("./settings-facade");
    expect(reloaded.loadGeneralSettings().hostedToolConfigured).toEqual({ ssh: true, storage: false });
    const registry = await import("../orchestrator/tools/registry/tool-registry");
    registry.setHostedToolConfigured({ ssh: false, storage: false });
    registry.restoreHostedToolConfiguredFromSettings(true, false);
    await import("../orchestrator/tools/built-in-tools");
    expect(registry.toolRegistry.getEnabledTools().some((tool) => tool.id === "ssh_exec")).toBe(true);
    registry.setHostedToolConfigured({ ssh: false, storage: false });
  });
});

describe("general theme choice persistence", () => {
  it("keeps the system choice while preserving the legacy light default", () => {
    expect(normalizeGeneralSettings({}).uiTheme).toBe("pearl-white");
    expect(normalizeGeneralSettings({ uiTheme: "system" }).uiTheme).toBe("system");
  });
});

describe("general LSP settings", () => {
  it("keeps valid user server overrides and safely drops malformed settings", () => {
    const settings = normalizeGeneralSettings({
      lspServerOverrides: [
        { id: "python-pyright", command: "basedpyright-langserver", args: ["--stdio"] },
        { id: "python-pyright", command: "duplicate" },
        { id: "unknown-server", command: "not-allowed" },
        { id: "gopls", command: "  " },
        { id: "typescript-language-server", initializationOptions: { preferences: { includeCompletionsForModuleExports: true } }, constructor: "unsafe" },
      ] as unknown as GeneralSettings["lspServerOverrides"],
    });

    expect(settings.lspServerOverrides).toEqual([
      { id: "python-pyright", command: "basedpyright-langserver", args: ["--stdio"] },
      { id: "typescript-language-server", initializationOptions: { preferences: { includeCompletionsForModuleExports: true } } },
    ]);
  });

  it("loads older settings without requiring an LSP migration", () => {
    expect(normalizeGeneralSettings({}).lspServerOverrides).toEqual([]);
  });
});

describe("general Harness tool concurrency settings", () => {
  it("defaults to four and normalizes the configured safe range", () => {
    expect(normalizeGeneralSettings({}).maxParallelToolCalls).toBe(4);
    expect(normalizeGeneralSettings({ maxParallelToolCalls: 0 } as never).maxParallelToolCalls).toBe(1);
    expect(normalizeGeneralSettings({ maxParallelToolCalls: 99 } as never).maxParallelToolCalls).toBe(12);
    expect(normalizeGeneralSettings({ maxParallelToolCalls: 3.8 } as never).maxParallelToolCalls).toBe(3);
    expect(normalizeGeneralSettings({ maxParallelToolCalls: "invalid" } as never).maxParallelToolCalls).toBe(4);
  });
});

describe("general ASR settings", () => {
  it("keeps Mossland as a supported ASR provider", () => {
    const settings = normalizeGeneralSettings({ asrEngine: "mossland" } as never);

    expect(settings.asrEngine).toBe("mossland");
  });
});

describe("general Mossland TTS settings", () => {
  it("uses the current flash model by default", () => {
    expect(normalizeGeneralSettings({}).ttsMosslandModel).toBe("moss-tts-1.5-flash");
  });

  it("migrates the legacy model and synchronous pcm format", () => {
    const settings = normalizeGeneralSettings({
      ttsMosslandModel: "moss-tts",
      ttsMosslandFormat: "pcm",
    } as never);

    expect(settings.ttsMosslandModel).toBe("moss-tts-1.5-flash");
    expect(settings.ttsMosslandFormat).toBe("mp3");
  });

  it("keeps both documented synchronous models", () => {
    expect(normalizeGeneralSettings({ ttsMosslandModel: "moss-tts-1.5-flash" } as never).ttsMosslandModel)
      .toBe("moss-tts-1.5-flash");
    expect(normalizeGeneralSettings({ ttsMosslandModel: "moss-tts-1.0-pro" } as never).ttsMosslandModel)
      .toBe("moss-tts-1.0-pro");
  });

  it("defaults an empty Mossland model and trims a saved snapshot id", () => {
    expect(normalizeGeneralSettings({ ttsMosslandModel: "   " } as never).ttsMosslandModel)
      .toBe("moss-tts-1.5-flash");
    expect(normalizeGeneralSettings({ ttsMosslandModel: "  moss-tts-1.5-flash-20260828  " } as never).ttsMosslandModel)
      .toBe("moss-tts-1.5-flash-20260828");
  });
});

describe("tool switch persistence round trip (chatToolsEnabled + toolModeOverrides)", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-settings-rt-"));
  });

  /** 模拟"重启"：resetModules 后重新 import，generalSettingsCache 归零、从磁盘重读 */
  async function importFresh() {
    return import("./settings-facade");
  }

  it("keeps chatToolsEnabled and toolModeOverrides across a simulated restart", async () => {
    const { saveGeneralSettings } = await importFresh();
    // 首次开启 Chat 工具增强（ToolModePanel.toggleChatTools → saveGeneral）
    saveGeneralSettings({
      chatToolsEnabled: true,
      toolModeOverrides: { music_search: { chat: true }, weather: { chat: true } },
    });

    // 重启后读取
    const reloaded = await importFresh();
    const afterRestart = reloaded.loadGeneralSettings();
    expect(afterRestart.chatToolsEnabled).toBe(true);
    expect(afterRestart.toolModeOverrides).toEqual({
      music_search: { chat: true },
      weather: { chat: true },
    });

    // 逐工具开关（TOOL_SET_MODE_OVERRIDE handler → saveGeneral 合并写入）
    reloaded.saveGeneralSettings({
      toolModeOverrides: { ...afterRestart.toolModeOverrides, run_shell: { code: false } },
    });

    const third = await importFresh();
    const finalSettings = third.loadGeneralSettings();
    expect(finalSettings.toolModeOverrides).toEqual({
      music_search: { chat: true },
      weather: { chat: true },
      run_shell: { code: false },
    });
    expect(finalSettings.chatToolsEnabled).toBe(true);
  });

  it("toggling chatToolsEnabled off preserves the per-tool override records", async () => {
    const { saveGeneralSettings } = await importFresh();
    saveGeneralSettings({
      chatToolsEnabled: true,
      toolModeOverrides: { music_search: { chat: true } },
    });

    // 关闭总开关只写 chatToolsEnabled，不应清空 overrides
    const again = await importFresh();
    again.saveGeneralSettings({ chatToolsEnabled: false });

    const third = await importFresh();
    const finalSettings = third.loadGeneralSettings();
    expect(finalSettings.chatToolsEnabled).toBe(false);
    expect(finalSettings.toolModeOverrides).toEqual({ music_search: { chat: true } });
  });
});

describe("general early-read TTS split settings", () => {
  it("defaults split enabled with sentence mode when settings are empty", () => {
    const settings = normalizeGeneralSettings({});
    expect(settings.ttsEarlyReadSplitEnabled).toBe(true);
    expect(settings.ttsEarlyReadSplitMode).toBe("sentence");
  });

  it("keeps an explicitly disabled split switch", () => {
    expect(normalizeGeneralSettings({ ttsEarlyReadSplitEnabled: false } as never).ttsEarlyReadSplitEnabled)
      .toBe(false);
  });

  it("falls back to enabled when the stored switch is not a boolean", () => {
    expect(normalizeGeneralSettings({ ttsEarlyReadSplitEnabled: "no" } as never).ttsEarlyReadSplitEnabled)
      .toBe(true);
  });

  it("keeps paragraph mode and falls back to sentence for unknown modes", () => {
    expect(normalizeGeneralSettings({ ttsEarlyReadSplitMode: "paragraph" } as never).ttsEarlyReadSplitMode)
      .toBe("paragraph");
    expect(normalizeGeneralSettings({ ttsEarlyReadSplitMode: "chapter" } as never).ttsEarlyReadSplitMode)
      .toBe("sentence");
  });
});

describe("general interface language settings", () => {
  beforeEach(() => {
    vi.resetModules();
    electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-locale-settings-"));
  });

  it("defaults to Chinese and keeps an explicit English choice", () => {
    expect(normalizeGeneralSettings({}).language).toBe("zh-CN");
    expect(normalizeGeneralSettings({ language: "en" } as never).language).toBe("en");
  });

  it("keeps an explicit Japanese choice", () => {
    expect(normalizeGeneralSettings({ language: "ja-JP" } as never).language).toBe("ja-JP");
  });

  it("falls back to Chinese for languages that are not translated yet", () => {
    expect(normalizeGeneralSettings({ language: "ja" } as never).language).toBe("zh-CN");
    expect(normalizeGeneralSettings({ language: "ko" } as never).language).toBe("zh-CN");
    expect(normalizeGeneralSettings({ language: "" } as never).language).toBe("zh-CN");
  });

  it.each(["en", "ja-JP"] as const)("keeps the %s choice across a simulated restart", async (language) => {
    const first = await import("./settings-facade");
    first.saveGeneralSettings({ language });

    vi.resetModules();
    const reloaded = await import("./settings-facade");
    expect(reloaded.loadGeneralSettings().language).toBe(language);
  });
});

describe("general OCR settings", () => {
  it("defaults to local provider enabled with auto language", () => {
    const settings = normalizeGeneralSettings({});
    expect(settings.ocrEnabled).toBe(true);
    expect(settings.ocrProvider).toBe("local");
    expect(settings.ocrLanguage).toBe("");
    expect(settings.ocrCloudBaseUrl).toBe("");
    expect(settings.ocrCloudApiKey).toBe("");
    expect(settings.ocrCloudModel).toBe("");
  });

  it("keeps explicit values and drops unknown providers", () => {
    const kept = normalizeGeneralSettings({
      ocrEnabled: false,
      ocrProvider: "cloud",
      ocrLanguage: " zh-Hans-CN ",
      ocrCloudBaseUrl: " https://example.test ",
      ocrCloudApiKey: "secret",
      ocrCloudModel: "ocr-model",
    });
    expect(kept.ocrEnabled).toBe(false);
    expect(kept.ocrProvider).toBe("cloud");
    expect(kept.ocrLanguage).toBe("zh-Hans-CN");
    expect(kept.ocrCloudBaseUrl).toBe("https://example.test");
    expect(kept.ocrCloudApiKey).toBe("secret");
    expect(kept.ocrCloudModel).toBe("ocr-model");

    expect(normalizeGeneralSettings({ ocrProvider: "bogus" } as never).ocrProvider).toBe("local");
    expect(normalizeGeneralSettings({ ocrProvider: "off" }).ocrProvider).toBe("off");
  });
});

describe("general WSL settings", () => {
  it("defaults to disabled with the WSL default distro", () => {
    const settings = normalizeGeneralSettings({});
    expect(settings.wslEnabled).toBe(false);
    expect(settings.wslDistro).toBe("");
  });

  it("keeps the enabled switch and trims the distro name", () => {
    const settings = normalizeGeneralSettings({ wslEnabled: true, wslDistro: "  Ubuntu-22.04  " });
    expect(settings.wslEnabled).toBe(true);
    expect(settings.wslDistro).toBe("Ubuntu-22.04");
  });

  it("coerces non-boolean switches and non-string distros safely", () => {
    expect(normalizeGeneralSettings({ wslEnabled: "yes" } as never).wslEnabled).toBe(true);
    expect(normalizeGeneralSettings({ wslDistro: 42 } as never).wslDistro).toBe("");
  });
});

describe("desktop icon legacy default migration", () => {
  it("migrates the legacy default 晴光 to the current default when never chosen", () => {
    expect(normalizeGeneralSettings({ uiIcon: "cyrene-sun" }).uiIcon).toBe("cyrene-sticker");
    expect(normalizeGeneralSettings({ uiIcon: "cyrene-sun", uiIconChosen: false }).uiIcon).toBe("cyrene-sticker");
  });

  it("keeps an explicitly chosen 晴光", () => {
    const settings = normalizeGeneralSettings({ uiIcon: "cyrene-sun", uiIconChosen: true });
    expect(settings.uiIcon).toBe("cyrene-sun");
    expect(settings.uiIconChosen).toBe(true);
  });

  it("keeps non-default legacy selections and falls back for unknown values", () => {
    expect(normalizeGeneralSettings({ uiIcon: "cyrene-pink" }).uiIcon).toBe("cyrene-pink");
    expect(normalizeGeneralSettings({ uiIcon: "bogus" } as never).uiIcon).toBe("cyrene-sticker");
    expect(normalizeGeneralSettings({}).uiIcon).toBe("cyrene-sticker");
  });
});

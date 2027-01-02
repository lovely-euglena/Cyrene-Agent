// native 设置窗写入协议测试：
//   1. 宿主侧白名单/取值校验（sanitize*）
//   2. 跨语言契约回归：C# SettingsWindow.cs 实际写入的键必须全部落在
//      宿主白名单内；RequestRouter.cs 的 settings.set 白名单必须与
//      NATIVE_GENERAL_SETTING_KEYS 完全一致。
//      （历史 bug：C# 写 autoStart/trayResident/theme，宿主白名单是
//       launchAtLogin/uiTheme → 除 petVisible 外全部静默丢弃。）

import * as fs from "fs";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import {
  ELECTRON_ONLY_SETTINGS_SECTIONS,
  NATIVE_GENERAL_SETTING_KEYS,
  NATIVE_SECTION_ACTIONS,
  NATIVE_SETTINGS_SECTIONS,
  NATIVE_USER_PROFILE_FIELDS,
  sanitizeNativeCyreneSave,
  sanitizeNativeGeneralSetting,
  sanitizeNativePluginsSave,
  sanitizeNativeStickerAdd,
  sanitizeNativeTtsSave,
  sanitizeNativeAsrSave,
  sanitizeNativeUserProfile,
  shouldOpenSettingsInElectron,
} from "./native-settings-protocol";

const settingsWindowCs = fs.readFileSync(
  fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.cs", import.meta.url)),
  "utf8",
);
const settingsUserCs = fs.readFileSync(
  fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.User.cs", import.meta.url)),
  "utf8",
);
const requestRouterCs = fs.readFileSync(
  fileURLToPath(new URL("../../../dotnet/native-windows/RequestRouter.cs", import.meta.url)),
  "utf8",
);
const bridgeTs = fs.readFileSync(
  fileURLToPath(new URL("./native-windows-bridge.ts", import.meta.url)),
  "utf8",
);
const settingsSectionCs = [
  settingsWindowCs,
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Api.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Memory.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Tasks.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Preferences.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Runtime.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Tokens.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Cyrene.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Plugins.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Tts.cs", import.meta.url)),
    "utf8",
  ),
  fs.readFileSync(
    fileURLToPath(new URL("../../../dotnet/native-windows/SettingsWindow.Asr.cs", import.meta.url)),
    "utf8",
  ),
].join("\n");

/** 提取 C# 源码中所有 SetSetting("key&quot;, ...) 的键名 */
function extractCsWriteKeys(source: string): string[] {
  return [...source.matchAll(/SetSetting\("([A-Za-z]+)"/g)].map((m) => m[1]);
}

/** 提取 C# 源码中所有 SetUserProfile("field&quot;, ...) 的字段名 */
function extractCsUserProfileFields(source: string): string[] {
  return [...source.matchAll(/SetUserProfile\("([A-Za-z]+)"/g)].map((m) => m[1]);
}

/** 提取 C# 设置窗 AddSection("id&quot;, ...) 的 section id */
function extractCsSections(source: string): string[] {
  return [...source.matchAll(/AddSection\("([^"]+)"/g)].map((m) => m[1]);
}

/** 提取 AddSection("id", ..., native: false, ...) 的非原生 section（走 Electron 占位/入口） */
function extractCsLegacySections(source: string): string[] {
  return [...source.matchAll(/AddSection\("([^"]+)",\s*"[^"]*",\s*native:\s*false/g)].map((m) => m[1]);
}

/** 提取 IsNativeSection 表达式里的 section 字面量（懒构建门禁，漂移会落占位页） */
function extractCsNativeSectionGate(source: string): string[] {
  const match = source.match(/IsNativeSection\(string id\)\s*\n?\s*=>([^;]+);/);
  if (!match) throw new Error("SettingsWindow.cs 未找到 IsNativeSection 表达式");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** 提取 RequestRouter.cs 中 settings.set 白名单集合 */
function extractCsAllowedSet(source: string): string[] {
  const match = source.match(/new HashSet<string>\s*\{([^}]*)\}/);
  if (!match) throw new Error("RequestRouter.cs 未找到 HashSet 白名单");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

describe("sanitizeNativeGeneralSetting", () => {
  it("放行布尔键（launchAtLogin/petVisible/petAlwaysOnTop/toastSoundEnabled）", () => {
    expect(sanitizeNativeGeneralSetting("launchAtLogin", true)).toEqual({ launchAtLogin: true });
    expect(sanitizeNativeGeneralSetting("petVisible", false)).toEqual({ petVisible: false });
    expect(sanitizeNativeGeneralSetting("petVisibilityPersist", false)).toEqual({ petVisibilityPersist: false });
    expect(sanitizeNativeGeneralSetting("petTrayTempToggle", true)).toEqual({ petTrayTempToggle: true });
    expect(sanitizeNativeGeneralSetting("petAlwaysOnTop", true)).toEqual({ petAlwaysOnTop: true });
    expect(sanitizeNativeGeneralSetting("toastSoundEnabled", false)).toEqual({ toastSoundEnabled: false });
  });

  it("windowCornerRadius 归一化（clamp 0–40 取整，字符串数字也接受）", () => {
    expect(sanitizeNativeGeneralSetting("windowCornerRadius", 18.6)).toEqual({ windowCornerRadius: 19 });
    expect(sanitizeNativeGeneralSetting("windowCornerRadius", -2)).toEqual({ windowCornerRadius: 0 });
    expect(sanitizeNativeGeneralSetting("windowCornerRadius", 99)).toEqual({ windowCornerRadius: 40 });
    expect(sanitizeNativeGeneralSetting("windowCornerRadius", "12")).toEqual({ windowCornerRadius: 12 });
  });

  it("uiTheme 归一化（当前恒 pearl-white，保留键前向兼容）", () => {
    expect(sanitizeNativeGeneralSetting("uiTheme", "rose-dark")).toEqual({ uiTheme: "pearl-white" });
    expect(sanitizeNativeGeneralSetting("uiTheme", 42)).toBeNull();
  });

  it("language 仅接受 zh-CN", () => {
    expect(sanitizeNativeGeneralSetting("language", "zh-CN")).toEqual({ language: "zh-CN" });
    expect(sanitizeNativeGeneralSetting("language", "en-US")).toBeNull();
  });

  it("chatParaSpacing 归一化（clamp 0.2~1.2 两位小数；非法值拒绝）", () => {
    expect(sanitizeNativeGeneralSetting("chatParaSpacing", 0.55)).toEqual({ chatParaSpacing: 0.55 });
    expect(sanitizeNativeGeneralSetting("chatParaSpacing", 3)).toEqual({ chatParaSpacing: 1.2 });
    expect(sanitizeNativeGeneralSetting("chatParaSpacing", 0)).toEqual({ chatParaSpacing: 0.2 });
    expect(sanitizeNativeGeneralSetting("chatParaSpacing", "0.5")).toBeNull();
    expect(sanitizeNativeGeneralSetting("chatParaSpacing", Number.NaN)).toBeNull();
  });

  it("类型不符/未知键/历史键名一律拒绝", () => {
    expect(sanitizeNativeGeneralSetting("petVisible", "yes")).toBeNull();
    expect(sanitizeNativeGeneralSetting("windowCornerRadius", "")).toBeNull();
    expect(sanitizeNativeGeneralSetting("windowCornerRadius", Number.NaN)).toEqual({ windowCornerRadius: 24 });
    expect(sanitizeNativeGeneralSetting("unknownKey", true)).toBeNull();
    // 历史键名（一期 bug 源头）：必须继续保持拒绝
    expect(sanitizeNativeGeneralSetting("autoStart", true)).toBeNull();
    expect(sanitizeNativeGeneralSetting("trayResident", true)).toBeNull();
    expect(sanitizeNativeGeneralSetting("theme", "rose-dark")).toBeNull();
  });

  it("白名单键集合锁定（读方向快照键 uiTheme/language 仍在；集合变化需同步 C#）", () => {
    expect([...NATIVE_GENERAL_SETTING_KEYS]).toEqual([
      "launchAtLogin",
      "petVisible",
      "petVisibilityPersist",
      "petTrayTempToggle",
      "petAlwaysOnTop",
      "petZoom",
      "uiIcon",
      "uiTheme",
      "language",
      "windowCornerRadius",
      "toastSoundEnabled",
      "chatLineHeight",
      "assistantBubbleEnabled",
      "chatParaSpacing",
      "disableGpuElectron",
      "gitCommitAuthorName",
      "gitCommitAuthorEmail",
      "sidebarVisible",
      "tasksVisible",
      "screenshotBackend",
      "snipastePath",
      "pandocPath",
      "mobileMessageSegmentation",
      "proactiveChatMode",
      "proactiveDeliveryTarget",
      "chatSocialContextEnabled",
      "momentsEnabled",
      "cyreneMomentsPostingEnabled",
      "cyreneMomentsReactionsEnabled",
      "momentsCharacterReactionsEnabled",
      "momentsLiveliness",
      "citaEnabled",
      "customStyle",
      "ragDownloadMirror",
    ]);
  });

  it("偏好设置（preferences）键：归一化 / 类型校验", () => {
    expect(sanitizeNativeGeneralSetting("screenshotBackend", "snipaste")).toEqual({ screenshotBackend: "snipaste" });
    expect(sanitizeNativeGeneralSetting("screenshotBackend", "other")).toBeNull();
    expect(sanitizeNativeGeneralSetting("snipastePath", "  C:/tools/Snipaste.exe  ")).toEqual({
      snipastePath: "C:/tools/Snipaste.exe",
    });
    expect(sanitizeNativeGeneralSetting("pandocPath", "  C:/tools/Pandoc/pandoc.exe  ")).toEqual({
      pandocPath: "C:/tools/Pandoc/pandoc.exe",
    });
    expect(sanitizeNativeGeneralSetting("pandocPath", 42)).toBeNull();
    expect(sanitizeNativeGeneralSetting("mobileMessageSegmentation", "on")).toEqual({
      mobileMessageSegmentation: "on",
    });
    expect(sanitizeNativeGeneralSetting("mobileMessageSegmentation", "yes")).toEqual({
      mobileMessageSegmentation: "off",
    });
    expect(sanitizeNativeGeneralSetting("proactiveChatMode", "on")).toEqual({ proactiveChatMode: "on" });
    expect(sanitizeNativeGeneralSetting("proactiveDeliveryTarget", "feishu")).toEqual({
      proactiveDeliveryTarget: "feishu",
    });
    expect(sanitizeNativeGeneralSetting("proactiveDeliveryTarget", "sms")).toEqual({
      proactiveDeliveryTarget: "local",
    });
    expect(sanitizeNativeGeneralSetting("momentsLiveliness", "lively")).toEqual({ momentsLiveliness: "lively" });
    expect(sanitizeNativeGeneralSetting("momentsLiveliness", "chaos")).toBeNull();
    expect(sanitizeNativeGeneralSetting("momentsEnabled", true)).toEqual({ momentsEnabled: true });
    expect(sanitizeNativeGeneralSetting("citaEnabled", "yes")).toBeNull();
    // customStyle：只收对象，交给共享归一化（非法档位回落默认 / 数值 clamp）
    expect(sanitizeNativeGeneralSetting("customStyle", null)).toBeNull();
    expect(sanitizeNativeGeneralSetting("customStyle", "temperature")).toBeNull();
    expect(sanitizeNativeGeneralSetting("customStyle", {
      diversity: { driver: "temperature", value: 9 },
      repetition: "strong",
    })).toEqual({
      customStyle: { diversity: { driver: "temperature", value: 2 }, repetition: "strong" },
    });
    // RAG 下载镜像源（真实通用设置；非法值拒绝）
    expect(sanitizeNativeGeneralSetting("ragDownloadMirror", "hf-mirror")).toEqual({
      ragDownloadMirror: "hf-mirror",
    });
    expect(sanitizeNativeGeneralSetting("ragDownloadMirror", "aliyun")).toBeNull();
  });
});

describe("sanitizeNativeCyreneSave / sanitizeNativeStickerAdd（cyrene section 动作）", () => {
  it("save：合法字段投影，阈值 clamp 到 0.3~0.9 两位小数，非法档位丢弃", () => {
    expect(sanitizeNativeCyreneSave({
      runtimeSync: "llm",
      stickerEnabled: false,
      stickerSize: "large",
      stickerSimilarityThreshold: 1.7,
    })).toEqual({
      runtimeSync: "llm",
      stickerEnabled: false,
      stickerSize: "large",
      stickerSimilarityThreshold: 0.9,
    });
    expect(sanitizeNativeCyreneSave({
      runtimeSync: "bogus",
      stickerSize: "huge",
      stickerSimilarityThreshold: "0.5",
    })).toBeNull();
    expect(sanitizeNativeCyreneSave(null)).toBeNull();
  });

  it("save：RAG 字段（维度 clamp/清空、reranker 档位）", () => {
    expect(sanitizeNativeCyreneSave({ embeddingDimensions: 1024 })).toEqual({ embeddingDimensions: 1024 });
    expect(sanitizeNativeCyreneSave({ embeddingDimensions: 300000 })).toEqual({ embeddingDimensions: 65_536 });
    expect(sanitizeNativeCyreneSave({ embeddingDimensions: 0 })).toBeNull();
    expect(sanitizeNativeCyreneSave({ embeddingDimensions: -3 })).toBeNull();
    expect(sanitizeNativeCyreneSave({ embeddingDimensions: "1024" })).toBeNull();
    // null = 清空（键保留，值为 undefined → merge 覆盖后落盘时被剔除）
    const cleared = sanitizeNativeCyreneSave({ embeddingDimensions: null });
    expect(cleared).toEqual({ embeddingDimensions: undefined });
    expect(Object.keys(cleared ?? {})).toContain("embeddingDimensions");
    expect(sanitizeNativeCyreneSave({ rerankerMode: "none" })).toEqual({ rerankerMode: "none" });
    expect(sanitizeNativeCyreneSave({ rerankerMode: "standard" })).toEqual({ rerankerMode: "standard" });
    expect(sanitizeNativeCyreneSave({ rerankerMode: "huge" })).toBeNull();
  });

  it("save：第二引擎（embeddingModel + 迁移动作、reranker v2-m3）白名单", () => {
    expect(sanitizeNativeCyreneSave({ embeddingModel: "e5-small" })).toEqual({ embeddingModel: "e5-small" });
    expect(sanitizeNativeCyreneSave({ embeddingModel: "bgem3" })).toEqual({ embeddingModel: "bgem3" });
    // 非注册键（旧 UI 的显示名/脏值）丢弃
    expect(sanitizeNativeCyreneSave({ embeddingModel: "bge-m3" })).toBeNull();
    expect(sanitizeNativeCyreneSave({ embeddingModel: "multilingual-e5-small" })).toBeNull();
    // 迁移动作：rebuild / clear 放行，未知动作丢弃
    expect(sanitizeNativeCyreneSave({ embeddingModel: "e5-small", embeddingModelAction: "rebuild" })).toEqual({
      embeddingModel: "e5-small",
      embeddingModelAction: "rebuild",
    });
    expect(sanitizeNativeCyreneSave({ embeddingModelAction: "clear" })).toEqual({ embeddingModelAction: "clear" });
    expect(sanitizeNativeCyreneSave({ embeddingModelAction: "drop" })).toBeNull();
    // reranker 第二模型
    expect(sanitizeNativeCyreneSave({ rerankerMode: "v2-m3" })).toEqual({ rerankerMode: "v2-m3" });
  });

  it("save：插件字段白名单（布尔/枚举/密钥裁剪/端口范围）", () => {
    expect(sanitizeNativePluginsSave({
      weatherEnabled: true,
      weatherSource: "amap",
      amapKey: "  key-1  ",
      searchEngine: "tavily",
      searchTavilyKey: "tv",
      searchDeepseekKey: "  ds  ",
      emailSmtpPort: 587,
      emailEnabled: false,
      playwrightMcpEnabled: true,
    })).toEqual({
      weatherEnabled: true,
      weatherSource: "amap",
      amapKey: "key-1",
      searchEngine: "tavily",
      searchTavilyKey: "tv",
      searchDeepseekKey: "ds",
      emailSmtpPort: 587,
      emailEnabled: false,
      playwrightMcpEnabled: true,
    });
    expect(sanitizeNativePluginsSave({ searchEngine: "deepseek" })).toEqual({ searchEngine: "deepseek" });
    expect(sanitizeNativePluginsSave({
      weatherSource: "bogus",
      searchEngine: "google",
      emailSmtpPort: 0,
    })).toBeNull();
    expect(sanitizeNativePluginsSave(null)).toBeNull();
  });

  it("save：IMAP 收信字段（host 裁剪 / port 范围 / secure 布尔）", () => {
    expect(sanitizeNativePluginsSave({
      emailImapHost: "  imap.qq.com  ",
      emailImapPort: 993,
      emailImapSecure: true,
    })).toEqual({
      emailImapHost: "imap.qq.com",
      emailImapPort: 993,
      emailImapSecure: true,
    });
    expect(sanitizeNativePluginsSave({ emailImapPort: 0 })).toBeNull();
    expect(sanitizeNativePluginsSave({ emailImapPort: 70_000 })).toBeNull();
  });

  it("add-sticker：必填校验 + id 规则 + 相近语义去空/过滤/截断", () => {
    expect(sanitizeNativeStickerAdd({})).toEqual({ ok: false, error: "请先选择图片文件" });
    expect(sanitizeNativeStickerAdd({ sourcePath: "C:/x.png" })).toEqual({
      ok: false,
      error: "名称只能用英文字母、数字、下划线和连字符",
    });
    expect(sanitizeNativeStickerAdd({ sourcePath: "C:/x.png", id: "demo" })).toEqual({
      ok: false,
      error: "请填写图片描述",
    });
    expect(sanitizeNativeStickerAdd({ sourcePath: "C:/x.png", id: "demo", description: "开心" })).toEqual({
      ok: false,
      error: "请至少写一行相近语义",
    });
    expect(sanitizeNativeStickerAdd({
      sourcePath: "  C:/x.png  ",
      id: "  demo-1 ",
      description: " 开心 ",
      phrases: ["开心", " ", 42, "笑死"],
    })).toEqual({
      ok: true,
      payload: { sourcePath: "C:/x.png", id: "demo-1", description: "开心", phrases: ["开心", "笑死"] },
    });
  });
});

describe("sanitizeNativeTtsSave / sanitizeNativeAsrSave（语音 section 动作）", () => {
  it("tts save：枚举 / 布尔 / 数值 clamp / 文本裁剪", () => {
    expect(sanitizeNativeTtsSave({
      ttsEngine: "minimax",
      ttsAutoRead: false,
      ttsEarlyReadSplitMode: "paragraph",
      ttsSpeed: 1.26,
      ttsVolume: 1.7,
      ttsMinimaxModel: "speech-2.8-hd",
      ttsGptsovitsFormat: "mp3",
      ttsCustomCloudFormat: "wav",
      ttsMosslandFormat: "wav",
      ttsGptsovitsTimeoutMs: 9_999,
      ttsCustomCloudTimeoutMs: 300_000,
      ttsMosslandModel: "  moss-tts-1.5-flash  ",
      ttsMosslandTestText: "  hi  ",
      ttsMinimaxKey: "  k  ",
    })).toEqual({
      ttsEngine: "minimax",
      ttsAutoRead: false,
      ttsEarlyReadSplitMode: "paragraph",
      ttsSpeed: 1.3,
      ttsVolume: 1,
      ttsMinimaxModel: "speech-2.8-hd",
      ttsGptsovitsFormat: "mp3",
      ttsCustomCloudFormat: "wav",
      ttsMosslandFormat: "wav",
      ttsCustomCloudTimeoutMs: 120_000,
      ttsMosslandModel: "moss-tts-1.5-flash",
      ttsMosslandTestText: "hi",
      ttsMinimaxKey: "k",
    });

    expect(sanitizeNativeTtsSave({ ttsEngine: "bogus", ttsSpeed: "fast" })).toBeNull();
    expect(sanitizeNativeTtsSave(null)).toBeNull();
  });

  it("tts save：越界数值 clamp 到旧页范围（语速 0.5~2 / 音量 0~1 / 超时区间）", () => {
    const patch = sanitizeNativeTtsSave({ ttsSpeed: 9, ttsVolume: -3, ttsGptsovitsTimeoutMs: 10_000 });
    expect(patch).toEqual({ ttsSpeed: 2, ttsVolume: 0, ttsGptsovitsTimeoutMs: 10_000 });
  });

  it("asr save：枚举 / VAD clamp / 凭据裁剪（mossland key 与 TTS 共用）", () => {
    expect(sanitizeNativeAsrSave({
      asrEngine: "aliyun",
      asrLanguage: "en",
      asrVadSilenceMs: 12.6,
      asrVadThreshold: 0.7777,
      asrShowTranscript: true,
      asrAliyunAppKey: "  app  ",
      asrAliyunAccessKeyId: "id",
      asrAliyunAccessKeySecret: "secret",
      ttsMosslandKey: "  moss  ",
    })).toEqual({
      asrEngine: "aliyun",
      asrLanguage: "en",
      asrVadSilenceMs: 100,
      asrVadThreshold: 0.5,
      asrShowTranscript: true,
      asrAliyunAppKey: "app",
      asrAliyunAccessKeyId: "id",
      asrAliyunAccessKeySecret: "secret",
      ttsMosslandKey: "moss",
    });

    expect(sanitizeNativeAsrSave({ asrEngine: "azure", asrLanguage: "ja" })).toBeNull();
    expect(sanitizeNativeAsrSave(null)).toBeNull();
  });
});

describe("sanitizeNativeUserProfile", () => {
  it("只保留白名单字段并 trim", () => {
    const patch = sanitizeNativeUserProfile({
      nickname: "  小昔  ",
      callPreference: "主人",
      birthday: "2001-02-03",
      defaultCity: "上海",
      timezone: "Asia/Tokyo",
      gender: "female",
      avatarPath: "C:/evil.png", // 不在白名单：头像路径只能由宿主文件框产生
      unknown: "x",
    });
    expect(patch).toEqual({
      nickname: "小昔",
      callPreference: "主人",
      birthday: "2001-02-03",
      defaultCity: "上海",
      timezone: "Asia/Tokyo",
      gender: "female",
    });
  });

  it("时区必须命中共享白名单，性别必须为三档之一", () => {
    expect(sanitizeNativeUserProfile({ timezone: "Mars/Olympus" })).toBeNull();
    expect(sanitizeNativeUserProfile({ timezone: "Asia/Taipei" })).toEqual({ timezone: "Asia/Taipei" });
    expect(sanitizeNativeUserProfile({ gender: "other" })).toBeNull();
    expect(sanitizeNativeUserProfile({ gender: "secret" })).toEqual({ gender: "secret" });
  });

  it("无有效字段（非对象/空对象/全非法）返回 null", () => {
    expect(sanitizeNativeUserProfile(null)).toBeNull();
    expect(sanitizeNativeUserProfile("nickname")).toBeNull();
    expect(sanitizeNativeUserProfile({})).toBeNull();
    expect(sanitizeNativeUserProfile({ nickname: 42, timezone: "bad" })).toBeNull();
  });

  it("字段长度截断到 200（防御异常长输入穿过帧协议）", () => {
    const long = "x".repeat(500);
    const patch = sanitizeNativeUserProfile({ nickname: long });
    expect(patch?.nickname).toHaveLength(200);
  });

  it("字段集合锁定", () => {
    expect([...NATIVE_USER_PROFILE_FIELDS]).toEqual([
      "nickname",
      "callPreference",
      "birthday",
      "defaultCity",
      "timezone",
      "gender",
    ]);
  });
});

describe("跨语言契约：C# 设置窗 ↔ 宿主白名单", () => {
  it("SettingsWindow(*).cs 写入的所有 general 键都在宿主白名单内", () => {
    const csKeys = new Set(extractCsWriteKeys(settingsSectionCs));
    expect(csKeys.size).toBeGreaterThan(0);
    for (const key of csKeys) {
      expect(NATIVE_GENERAL_SETTING_KEYS).toContain(key);
    }
  });

  it("SettingsWindow.cs 不再写历史键名（autoStart/trayResident/theme）", () => {
    const csKeys = extractCsWriteKeys(settingsWindowCs);
    expect(csKeys).not.toContain("autoStart");
    expect(csKeys).not.toContain("trayResident");
    expect(csKeys).not.toContain("theme");
  });

  it("RequestRouter.cs settings.set 白名单与 NATIVE_GENERAL_SETTING_KEYS 完全一致", () => {
    expect(new Set(extractCsAllowedSet(requestRouterCs))).toEqual(new Set(NATIVE_GENERAL_SETTING_KEYS));
  });

  it("SettingsWindow.User.cs 用户资料写入字段都在宿主白名单内（含时区/性别）", () => {
    const fields = new Set(extractCsUserProfileFields(settingsUserCs));
    expect(fields.size).toBeGreaterThan(0);
    for (const field of fields) {
      expect(NATIVE_USER_PROFILE_FIELDS).toContain(field);
    }
    // avatarPath 只能由宿主文件框产生，native 不得直接写路径
    expect(fields).not.toContain("avatarPath");
  });

  it("C# 发送的 cmd 动作都有宿主处理（死按钮回归：open-legacy/openChannels/plugins open）", () => {
    // 扫描设置窗（含各 section 分文件）与 RequestRouter 里的 SendCommand("kind", "action") 调用
    const sources = [settingsSectionCs, requestRouterCs];
    const actions = new Set<string>();
    for (const source of sources) {
      for (const match of source.matchAll(/SendCommand\("([^"]+)",\s*"([^"]+)"/g)) {
        actions.add(match[2]);
      }
    }
    expect(actions.size).toBeGreaterThan(0);
    for (const action of actions) {
      // 宿主 switch 必须有对应 case（动作名在桥接开关中唯一；kind 区分由 case 内部处理）
      expect(bridgeTs).toContain(`case "${action}"`);
    }
  });

  it("渠道按钮走 openChannels（而非 open-legacy channels）", () => {
    expect(settingsWindowCs).toContain('SendCommand("settings", "openChannels")');
  });
});

describe("设置窗路由裁决 shouldOpenSettingsInElectron", () => {
  it("无 section（通用入口）→ WPF", () => {
    expect(shouldOpenSettingsInElectron()).toBe(false);
    expect(shouldOpenSettingsInElectron(undefined)).toBe(false);
  });

  it("channels → Electron（保持弹页面）", () => {
    for (const section of ELECTRON_ONLY_SETTINGS_SECTIONS) {
      expect(shouldOpenSettingsInElectron(section)).toBe(true);
    }
  });

  it("WPF 认识的 section（含新迁 disclaimer/api-advanced/preferences/cyrene/tts/asr）→ WPF", () => {
    for (const section of ["general", "appearance", "user", "about", "api", "api-advanced", "disclaimer", "memory", "plugins", "tasks", "tokens", "preferences", "cyrene", "tts", "asr"]) {
      expect(shouldOpenSettingsInElectron(section)).toBe(false);
    }
  });

  it("未知 / Electron 专属 section → Electron（防落错页）", () => {
    for (const section of ["unknown-section", "nonexistent"]) {
      expect(shouldOpenSettingsInElectron(section)).toBe(true);
    }
  });

  it("C# 设置窗 section 集合与 NATIVE_SETTINGS_SECTIONS 完全一致（路由不会落错页）", () => {
    const csSections = extractCsSections(settingsWindowCs);
    expect(csSections.length).toBeGreaterThan(0);
    expect(new Set(csSections)).toEqual(new Set(NATIVE_SETTINGS_SECTIONS));
  });

  it("IsNativeSection 门禁与 AddSection(native:true) 集合一致（漂移会落旧版占位页）", () => {
    const legacy = new Set(extractCsLegacySections(settingsWindowCs));
    const expectedNative = NATIVE_SETTINGS_SECTIONS.filter((section) => !legacy.has(section));
    expect(new Set(extractCsNativeSectionGate(settingsWindowCs))).toEqual(new Set(expectedNative));
  });
});

describe("section 动作契约（cmd settings <kind> verb）", () => {
  it("C# SendSettingsAction 的 kind/verb 都在白名单内", () => {
    const calls = [...settingsSectionCs.matchAll(/SendSettingsAction\("([a-z]+)",\s*"([a-z0-9-]+)"/g)];
    expect(calls.length).toBeGreaterThan(0);
    for (const [, kind, verb] of calls) {
      expect(Object.keys(NATIVE_SECTION_ACTIONS)).toContain(kind);
      const verbs = NATIVE_SECTION_ACTIONS[kind as keyof typeof NATIVE_SECTION_ACTIONS] as readonly string[];
      expect(verbs).toContain(verb);
    }
  });

  it("各 section 动作集合锁定（宿主 switch 与 C# 同步）", () => {
    expect([...NATIVE_SECTION_ACTIONS.api]).toEqual(["save", "test", "test-vision", "set-default-profile", "delete-profile"]);
    expect([...NATIVE_SECTION_ACTIONS.general]).toEqual(["clear-chat-history", "open-gpu-internals"]);
    expect([...NATIVE_SECTION_ACTIONS.portable]).toEqual(["apply"]);
    expect([...NATIVE_SECTION_ACTIONS.preferences]).toEqual(["open-prompt"]);
    expect([...NATIVE_SECTION_ACTIONS.cyrene]).toEqual([
      "save",
      "open-sticker-manager",
      "add-sticker",
      "open-model-docs",
      "open-model-dir",
      "open-model-site",
      "open-model-downloader",
      "delete-embedding",
      "check-model-update",
    ]);
    expect([...NATIVE_SECTION_ACTIONS.memory]).toEqual([
      "save-l0",
      "save-l1",
      "delete-doc",
      "vault-bind",
      "vault-unbind",
      "vault-export",
      "vault-sync",
      "vault-auto-sync",
    ]);
    expect([...NATIVE_SECTION_ACTIONS.scheduler]).toEqual(["add", "update", "toggle", "fire", "delete", "history"]);
    expect([...NATIVE_SECTION_ACTIONS.plugins]).toEqual(["save", "set-permission-level", "add-mcp-server"]);
    expect([...NATIVE_SECTION_ACTIONS.tts]).toEqual(["save", "test", "clone-minimax", "clone-mossland", "list-mossland-voices"]);
    expect([...NATIVE_SECTION_ACTIONS.asr]).toEqual(["save"]);
  });
});
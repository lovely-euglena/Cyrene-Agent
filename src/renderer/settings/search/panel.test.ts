// @vitest-environment jsdom
// !186 复审 P2-2：旧 Electron 设置页不仅要有 DeepSeek 元素，还要验证
// 引擎加载/切换行可见性/key 字段映射与保存。
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const html = fs.readFileSync(path.resolve(process.cwd(), "src/renderer/settings/index.html"), "utf8");
const bodyHtml = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;

let loadSettings: ReturnType<typeof vi.fn>;
let saveSettings: ReturnType<typeof vi.fn>;

async function mountPanel(config: Record<string, unknown>): Promise<void> {
  document.body.innerHTML = bodyHtml;
  loadSettings = vi.fn(async () => config);
  saveSettings = vi.fn(async () => {});
  Object.assign(window, { tts: { loadSettings, saveSettings } });
  await import("./panel");
  await vi.waitFor(() => expect(loadSettings).toHaveBeenCalled());
}

beforeEach(() => {
  vi.resetModules();
  document.body.innerHTML = "";
});

describe("legacy settings search panel（!186 复审）", () => {
  it("加载 deepseek 配置：回填 key、选中引擎并只显示 DeepSeek 行", async () => {
    await mountPanel({ searchEngine: "deepseek", searchDeepseekKey: "sk-existing" });
    const select = document.getElementById("search-engine") as HTMLSelectElement;
    const input = document.getElementById("search-deepseek-key") as HTMLInputElement;
    const deepseekRow = document.getElementById("search-deepseek-row") as HTMLElement;
    const bochaRow = document.getElementById("search-bocha-row") as HTMLElement;
    await vi.waitFor(() => expect(select.value).toBe("deepseek"));
    expect(input.value).toBe("sk-existing");
    expect(deepseekRow.style.display).toBe("flex");
    expect(bochaRow.style.display).toBe("none");
  });

  it("切换引擎保存 searchEngine 并同步 key 行可见性", async () => {
    await mountPanel({ searchEngine: "bocha", searchBochaKey: "bk" });
    const select = document.getElementById("search-engine") as HTMLSelectElement;
    select.value = "deepseek";
    select.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ searchEngine: "deepseek" }));
    expect((document.getElementById("search-deepseek-row") as HTMLElement).style.display).toBe("flex");
    expect((document.getElementById("search-bocha-row") as HTMLElement).style.display).toBe("none");
  });

  it("DeepSeek key 输入映射到 searchDeepseekKey 并 trim 保存", async () => {
    await mountPanel({ searchEngine: "deepseek", searchDeepseekKey: "" });
    const input = document.getElementById("search-deepseek-key") as HTMLInputElement;
    input.value = "  sk-new  ";
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ searchDeepseekKey: "sk-new" }));
  });
});

import { describe, expect, it } from "vitest";
import { vscodeIconForFile } from "./vscodeFileIcon";

describe("vscodeIconForFile", () => {
  it("csv/log 使用文本图标映射，未知后缀返回 null", () => {
    const textIcon = vscodeIconForFile("a.txt");
    expect(textIcon).not.toBeNull();
    expect(vscodeIconForFile("a.csv")).toBe(textIcon);
    expect(vscodeIconForFile("A.LOG")).toBe(textIcon);
    expect(vscodeIconForFile("a.unknown-ext")).toBeNull();
  });
});

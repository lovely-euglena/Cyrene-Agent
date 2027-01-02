import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../vendors/types";
import { contentForSummary, sanitizeMessageForPersistence } from "./tool-image-content";

describe("sanitizeMessageForPersistence 持久化图片脱敏", () => {
  it("data URL 与远程 http(s) URL 图片块都替换为文本占位并折叠回字符串", () => {
    const remoteMessage: ChatMessage = {
      role: "tool",
      toolCallId: "tc-url",
      name: "read_image_url",
      content: [
        { type: "text", text: "{\"outcome\":\"success\"}" },
        { type: "image_url", image_url: { url: "https://cdn.example.test/cat.png?token=secret" } },
      ],
    };
    const sanitizedRemote = sanitizeMessageForPersistence(remoteMessage);
    expect(typeof sanitizedRemote.content).toBe("string");
    expect(sanitizedRemote.content).toContain("持久化记录不保存图片链接");
    expect(sanitizedRemote.content).not.toContain("https://cdn.example.test");
    expect(JSON.stringify(sanitizedRemote)).not.toContain('"type":"image_url"');
    expect(JSON.stringify(sanitizedRemote)).not.toContain('"image_url":{');

    const dataMessage: ChatMessage = {
      role: "tool",
      toolCallId: "tc-data",
      name: "read_image",
      content: [
        { type: "text", text: "{\"outcome\":\"success\"}" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ],
    };
    const sanitizedData = sanitizeMessageForPersistence(dataMessage);
    expect(typeof sanitizedData.content).toBe("string");
    expect(sanitizedData.content).toContain("持久化记录不保存 base64");
    expect(sanitizedData.content).not.toContain("QUJD");
    expect(JSON.stringify(sanitizedData)).not.toContain('"type":"image_url"');
    expect(JSON.stringify(sanitizedData)).not.toContain('"image_url":{');
  });

  it("摘要投影同样不携带图片块", () => {
    const message: ChatMessage = {
      role: "tool",
      toolCallId: "tc1",
      content: [
        { type: "text", text: "文字结果" },
        { type: "image_url", image_url: { url: "https://example.test/a.png" } },
      ],
    };
    const summary = contentForSummary(message.content);
    expect(summary).toContain("文字结果");
    expect(summary).toContain("图片内容已省略");
    expect(summary).not.toContain("https://example.test");
  });
});

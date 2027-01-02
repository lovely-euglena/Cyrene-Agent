import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  estimateMessageContentTokens,
  estimateMessageTokens,
} from "./context-manager";

describe("estimateMessageContentTokens — 图片块计量口径（known-issues 问题 2）", () => {
  it("字符串内容按文本估算", () => {
    expect(estimateMessageContentTokens("你好")).toBeGreaterThan(0);
  });

  it("空块数组返回 0", () => {
    expect(estimateMessageContentTokens([])).toBe(0);
  });

  it("text 块按文本估算，与字符串口径一致", () => {
    const text = "一段普通文本";
    expect(estimateMessageContentTokens([{ type: "text", text }]))
      .toBe(estimateMessageContentTokens(text));
  });

  it("image_url 块按固定值估算，不计 base64 全长", () => {
    const hugeBase64 = `data:image/png;base64,${"A".repeat(1_000_000)}`;
    const tokens = estimateMessageContentTokens([
      { type: "image_url", image_url: { url: hugeBase64 } },
    ]);
    // 虚高修复前：base64 长度会被整串计入（百万字符 → 数十万 token）。
    expect(tokens).toBe(DEFAULT_IMAGE_TOKEN_ESTIMATE);
  });

  it("混合块 = 文本估算 + 图片固定值", () => {
    const text = "看这张图";
    const tokens = estimateMessageContentTokens([
      { type: "text", text },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]);
    expect(tokens).toBe(estimateMessageContentTokens(text) + DEFAULT_IMAGE_TOKEN_ESTIMATE);
  });

  it("多图消息按图片张数线性累计", () => {
    const tokens = estimateMessageContentTokens([
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" } },
    ]);
    expect(tokens).toBe(DEFAULT_IMAGE_TOKEN_ESTIMATE * 2);
  });
});

describe("estimateMessageTokens — 消息级计量复用同一口径", () => {
  it("图片消息不因 base64 长度爆炸（角色开销 +4 之外只有固定图片估算）", () => {
    const tokens = estimateMessageTokens([
      { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${"B".repeat(500_000)}` } }] },
    ]);
    expect(tokens).toBe(DEFAULT_IMAGE_TOKEN_ESTIMATE + 4);
  });
});

describe("摘要文本投影", () => {
  it("图片块只输出占位，不把 base64 塞进摘要 prompt", async () => {
    const { contentForSummary, stripImagesForSummary } = await import("./harness/tool-image-content");
    const base64 = "QUJDREVG".repeat(1_000);
    const content = [
      { type: "text" as const, text: "看图结果" },
      { type: "image_url" as const, image_url: { url: `data:image/png;base64,${base64}` } },
    ];
    expect(contentForSummary(content)).toBe("看图结果\n[图片内容已省略]");
    const messages = stripImagesForSummary([{ role: "tool", toolCallId: "t1", content }]);
    expect(JSON.stringify(messages)).not.toContain(base64);
    expect(messages[0]!.content).toBe("看图结果\n[图片内容已省略]");
  });
});

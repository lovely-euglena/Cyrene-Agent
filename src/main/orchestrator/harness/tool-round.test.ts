import { describe, expect, it } from "vitest";
import { contextRefRegistry } from "../tools/registry/tool-context";
import { ContextRefRegistry } from "../context-ref-registry";
import { toolResultMessage } from "./tool-round";
import type { ToolCall } from "../vendors/types";

const call: ToolCall = { id: "tc-image", name: "read_image", arguments: "{}" };
const PNG = "data:image/png;base64,QUJD";

describe("toolResultMessage 图片直发标记升级", () => {
  it("解析全部标记并移除残留，多图挂到同一 tool 消息，保留 outcome 等字段", () => {
    const conversationId = "conv-multi-image";
    const refA = contextRefRegistry.issue({
      conversationId,
      domain: "tool-image",
      kind: "image",
      expiresAt: Date.now() + 60_000,
      value: { dataUrl: PNG },
    });
    const refB = contextRefRegistry.issue({
      conversationId,
      domain: "tool-image",
      kind: "image",
      expiresAt: Date.now() + 60_000,
      value: { url: "HTTPS://EXAMPLE.COM/B.PNG" },
    });
    const message = toolResultMessage(call, {
      outcome: "success",
      output: `前缀 [图片直发:${refA}] 中间 [图片直发:${refB}] 后缀`,
    } as never, conversationId);

    expect(Array.isArray(message.content)).toBe(true);
    const blocks = message.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(blocks.map((block) => block.type)).toEqual(["text", "image_url", "image_url"]);
    const observation = JSON.parse(blocks[0]!.text!) as { outcome: string; output: string };
    expect(observation.outcome).toBe("success");
    expect(observation.output).toBe("前缀  中间  后缀");
    expect(observation.output).not.toContain("[图片直发:");
    expect(blocks[1]!.image_url?.url).toBe(PNG);
    expect(blocks[2]!.image_url?.url).toBe("HTTPS://EXAMPLE.COM/B.PNG");
  });

  it("失效标记替换为明确提示且不挂图片块", () => {
    const message = toolResultMessage(call, {
      outcome: "success",
      output: "截图 [图片直发:ctx_missing]",
    } as never, "conv-missing-image");

    expect(typeof message.content).toBe("string");
    const observation = JSON.parse(message.content as string) as { output: string };
    expect(observation.output).toContain("图片直发失效");
    expect(observation.output).not.toContain("[图片直发:");
  });

  it("使用注入的 ContextRefRegistry 并支持自定义 ref id 字符集（审查 !149 P2-5/P2-6）", () => {
    const refs = new ContextRefRegistry({ createId: () => "custom:id/中文-1" });
    const ref = refs.issue({
      conversationId: "conv-custom",
      domain: "tool-image",
      kind: "image",
      expiresAt: Date.now() + 60_000,
      value: { dataUrl: PNG },
    });
    expect(ref).toBe("custom:id/中文-1");
    const message = toolResultMessage(call, {
      outcome: "success",
      output: `前缀 [图片直发:${ref}] 后缀`,
    } as never, "conv-custom", refs);

    expect(Array.isArray(message.content)).toBe(true);
    const blocks = message.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(blocks.map((block) => block.type)).toEqual(["text", "image_url"]);
    expect(blocks[1]!.image_url?.url).toBe(PNG);
    const observation = JSON.parse(blocks[0]!.text!) as { output: string };
    expect(observation.output).toBe("前缀  后缀");
    expect(observation.output).not.toContain("[图片直发:");
  });

  it("truncated 时从完整 output 解析标记并从 preview 清除半截标记（审查 !149 P2-6）", () => {
    const conversationId = "conv-truncated-marker";
    const ref = contextRefRegistry.issue({
      conversationId,
      domain: "tool-image",
      kind: "image",
      expiresAt: Date.now() + 60_000,
      value: { dataUrl: PNG },
    });
    const fullOutput = `前缀 [图片直发:${ref}] 后缀`;
    const preview = `前缀 [图片直发:${ref.slice(0, 8)}`; // 截断在标记中间
    const message = toolResultMessage(call, {
      outcome: "success",
      truncated: true,
      preview,
      message: `完整消息 [图片直发:${ref}]`,
      output: fullOutput,
    } as never, conversationId);

    expect(Array.isArray(message.content)).toBe(true);
    const blocks = message.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(blocks.map((block) => block.type)).toEqual(["text", "image_url"]);
    expect(blocks[1]!.image_url?.url).toBe(PNG);
    const observation = JSON.parse(blocks[0]!.text!) as { output: string; preview?: string; message?: string };
    expect(observation.output).not.toContain("[图片直发:");
    expect(observation.output).not.toContain("ctx_");
    expect(blocks[0]!.text).not.toContain("[图片直发:");
    expect(blocks[0]!.text).not.toContain("ctx_");
  });
});

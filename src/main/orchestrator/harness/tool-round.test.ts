import { describe, expect, it } from "vitest";
import { contextRefRegistry } from "../tools/registry/tool-context";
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
});

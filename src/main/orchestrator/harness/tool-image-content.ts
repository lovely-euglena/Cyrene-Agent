import type { ChatMessage, ChatMessageContent } from "../vendors/types";

function dataUrlBytes(rest: string): number {
  const padding = rest.endsWith("==") ? 2 : rest.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((rest.length * 3) / 4) - padding);
}

/**
 * 把所有 image_url 图片块替换成不含图片数据的文本占位（用于 transcript / 任务会话持久化）。
 * 覆盖 data URL 与远程 http(s) URL：恢复后不会再把任何图片块送回模型，避免跨 transport/换纯文本
 * 主模型续聊时重放图片触发 400。
 * 脱敏后若只剩 text 块，折叠回字符串 content：持久化格式与 main 上 tool 消息一致，
 * 也避免 ResponsesAdapter 等只接受字符串 tool output 的协议把整条结果清空。
 */
export function sanitizeMessageForPersistence(message: ChatMessage): ChatMessage {
  const content = message.content;
  if (!Array.isArray(content)) return message;
  let changed = false;
  const blocks = content.map((block) => {
    if (block.type !== "image_url") return block;
    changed = true;
    const url = block.image_url.url;
    const match = /^data:([^;]+);base64,(.*)$/i.exec(url);
    if (match) {
      const mime = match[1] ?? "image";
      const bytes = dataUrlBytes(match[2] ?? "");
      return {
        type: "text" as const,
        text: `[图片数据已省略：持久化记录不保存 base64（${mime}，约 ${bytes} 字节）]`,
      };
    }
    return {
      type: "text" as const,
      text: "[图片数据已省略：持久化记录不保存图片链接]",
    };
  });
  if (!changed) return message;
  if (blocks.every((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")) {
    return { ...message, content: blocks.map((block) => block.text).filter(Boolean).join("\n") };
  }
  return { ...message, content: blocks };
}

export function sanitizeMessagesForPersistence(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(sanitizeMessageForPersistence);
}

/** 摘要用纯文本投影：图片块只留占位，绝不把 base64 塞进摘要请求。 */
export function contentForSummary(content: ChatMessageContent | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => block.type === "text" ? block.text : "[图片内容已省略]")
    .filter(Boolean)
    .join("\n");
}

/** 构造不含 base64 图片块的摘要输入消息（原消息不被修改）。 */
export function stripImagesForSummary(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    return { ...message, content: contentForSummary(message.content) };
  });
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => ({ userDataDir: "" }));

vi.mock("electron", () => ({
  app: { getPath: () => electronMock.userDataDir },
  shell: { openPath: vi.fn() },
}));

function writeImage(dir: string, name: string, seed: number): { filePath: string; hash: string } {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, Buffer.alloc(128, seed));
  return { filePath, hash: "" };
}

beforeEach(() => {
  vi.resetModules();
  electronMock.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-ds-refs-test-"));
});

async function setup() {
  const chats = await import("../../chats/chats-store");
  chats.initialize();
  const refs = await import("./deepseek-file-refs");
  return { chats, refs };
}

describe("DeepSeek Files 引用索引", () => {
  it("v1 会话：扫描 messages 附件 hash 命中登记表 fileId；会话删除后引用释放", async () => {
    const { chats, refs } = await setup();
    const image = writeImage(electronMock.userDataDir, "v1.png", 1);
    const hash = refs.hashFileBytes(fs.readFileSync(image.filePath));
    const session = chats.createSession({
      title: "v1",
      initialMessages: [{
        id: "m1",
        role: "user",
        content: "看图",
        at: 1,
        attachments: [{ kind: "image", name: "v1.png", filePath: image.filePath, mime: "image/png", status: "done" }],
      }],
    });
    refs.registerDeepSeekFileReference({ sessionId: session.id, fileId: "file-api-v1", filename: `${hash}.png`, hash });

    const ids = await refs.collectGlobalReferencedFileIds();
    expect(ids.has("file-api-v1")).toBe(true);

    chats.deleteSession(session.id);
    const afterDelete = await refs.collectGlobalReferencedFileIds();
    expect(afterDelete.has("file-api-v1")).toBe(false);
  });

  it("v2 会话：读取轨迹全部条目中的 user.attachments 并命中引用；历史裁剪后释放", async () => {
    const { chats, refs } = await setup();
    const image = writeImage(electronMock.userDataDir, "v2.png", 2);
    const hash = refs.hashFileBytes(fs.readFileSync(image.filePath));
    const session = chats.createSession({ title: "v2" });
    // 把新建的 v1 会话文件改为 v2 元数据记录（真实 v2 落盘形态）
    const file = path.join(chats.getRootDir(), "sessions", `${session.id}.json`);
    const persisted = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    delete persisted.messages;
    persisted.schemaVersion = 2;
    persisted.messageCount = 0;
    fs.writeFileSync(file, JSON.stringify(persisted));

    const { getConversationTranscriptStore } = await import("../conversation-transcript-store");
    const store = getConversationTranscriptStore(electronMock.userDataDir);
    await store.append(session.id, {
      id: "u1",
      at: 1,
      kind: "user",
      turnId: "t1",
      revision: 1,
      payload: {
        text: "看图",
        attachments: [{ kind: "image", name: "v2.png", filePath: image.filePath, mime: "image/png" }],
      },
    });
    refs.registerDeepSeekFileReference({ sessionId: session.id, fileId: "file-api-v2", filename: `${hash}.png`, hash });

    const ids = await refs.collectGlobalReferencedFileIds();
    expect(ids.has("file-api-v2")).toBe(true);

    // 模拟历史被裁剪（新 user 条目 revision 覆盖旧内容，旧附件不再存在于当前活动分支审计中？）——
    // 这里直接删除轨迹目录验证会话读取后无匹配时释放登记表关联。
    await store.deleteConversation(session.id);
    const afterTrim = await refs.collectGlobalReferencedFileIds();
    expect(afterTrim.has("file-api-v2")).toBe(false);
    const registry = JSON.parse(fs.readFileSync(path.join(chats.getRootDir(), "deepseek-file-references.json"), "utf8")) as {
      sessions: Record<string, { fileIds: string[] }>;
    };
    expect(registry.sessions[session.id]).toBeUndefined();
  });

  it("会话记录/轨迹读取失败 fail-closed：索引抛出错误而非返回空集", async () => {
    const { refs } = await setup();
    const emptyRegistry = { version: 1 as const, files: {}, sessions: {} };
    await expect(refs.collectGlobalReferencedFileIds({
      listSessions: () => [{ id: "broken" }],
      readSessionRecord: () => null,
      readTranscriptEntries: async () => [],
      registry: emptyRegistry,
    })).rejects.toThrow(/会话记录不可读/);

    await expect(refs.collectGlobalReferencedFileIds({
      listSessions: () => [{ id: "v2-broken" }],
      readSessionRecord: () => ({ schemaVersion: 2, id: "v2-broken", title: "t", identityId: null, createdAt: 1, updatedAt: 1, messageCount: 0 } as never),
      readTranscriptEntries: async () => { throw new Error("transcript corrupt"); },
      registry: emptyRegistry,
    })).rejects.toThrow("transcript corrupt");
  });

  it("本地附件文件缺失时登记表会话关联兜底保护（不误判为孤儿）", async () => {
    const { chats, refs } = await setup();
    const hash = "0123456789abcdef";
    const session = chats.createSession({
      title: "missing-local",
      initialMessages: [{
        id: "m1",
        role: "user",
        content: "图片已不在本地",
        at: 1,
        attachments: [{ kind: "image", name: "gone.png", filePath: path.join(electronMock.userDataDir, "not-found.png"), mime: "image/png", status: "done" }],
      }],
    });
    refs.registerDeepSeekFileReference({ sessionId: session.id, fileId: "file-api-gone", filename: `${hash}.png`, hash });

    const ids = await refs.collectGlobalReferencedFileIds();
    expect(ids.has("file-api-gone")).toBe(true);
  });

  it("collectFileIdsFromValue 递归提取显式 file_id 引用块", async () => {
    const { refs } = await setup();
    const ids = refs.collectFileIdsFromValue({
      role: "user",
      content: [
        { type: "text", text: "x" },
        { type: "file", file_id: "file-api-explicit" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ],
    });
    expect([...ids]).toEqual(["file-api-explicit"]);
  });
});

import { describe, expect, it } from "vitest";
import type { ToolExecutionRecord, ToolFileChange } from "../../../../../shared/chat-types";
import {
  collectRoundFileChanges,
  resolveToolChangeDisposition,
  resolveToolChanges,
} from "./turn-file-changes";

function changesResult(changes: ToolFileChange[]): string {
  return JSON.stringify({ success: true, changes });
}

function tool(
  id: string,
  name: string,
  patch: Partial<ToolExecutionRecord> = {},
): ToolExecutionRecord {
  return { id, name, status: "success", ...patch };
}

const FILE_A_ADDED: ToolFileChange = { file: "src/a.ts", kind: "added", insertions: 5, deletions: 0 };
const FILE_A_MODIFIED: ToolFileChange = { file: "src/a.ts", kind: "modified", insertions: 2, deletions: 1 };
const FILE_B_MODIFIED: ToolFileChange = { file: "src/b.ts", kind: "modified", insertions: 7, deletions: 3 };
const FILE_B_DELETED: ToolFileChange = { file: "src/b.ts", kind: "deleted", insertions: 0, deletions: 9 };

describe("回合文件变更聚合（issue #174）", () => {
  it("单个带变更工具不触发聚合卡", () => {
    const edit = tool("edit-1", "str_replace", { changes: [FILE_A_ADDED] });
    const round = collectRoundFileChanges([edit]);

    expect(round.shouldAggregate).toBe(false);
    expect(round.changeToolIds).toEqual(["edit-1"]);
    expect(round.roundChanges).toEqual([FILE_A_ADDED]);
  });

  it("多工具按文件归一：同文件跨 kind 只保留最后一次最终态，统计不重复累加", () => {
    const edit1 = tool("edit-1", "write_file", { result: changesResult([FILE_A_ADDED]) });
    const edit2 = tool("edit-2", "str_replace", {
      result: changesResult([FILE_A_MODIFIED, FILE_B_MODIFIED]),
    });
    const edit3 = tool("edit-3", "write_file", { changes: [FILE_B_DELETED] });

    const round = collectRoundFileChanges([edit1, edit2, edit3]);

    expect(round.shouldAggregate).toBe(true);
    expect(round.changeToolIds).toEqual(["edit-1", "edit-2", "edit-3"]);
    expect(round.roundChanges).toEqual([FILE_A_MODIFIED, FILE_B_DELETED]);
    expect(round.roundChanges.reduce((sum, c) => sum + c.insertions, 0)).toBe(2);
    expect(round.roundChanges.reduce((sum, c) => sum + c.deletions, 0)).toBe(10);
  });

  it("同文件同 kind 多次编辑合并为 1 条但仍按带变更工具数触发聚合", () => {
    const first = tool("edit-1", "str_replace", {
      changes: [{ ...FILE_A_MODIFIED, insertions: 1, deletions: 0 }],
    });
    const second = tool("edit-2", "str_replace", {
      changes: [{ ...FILE_A_MODIFIED, insertions: 4, deletions: 2 }],
    });

    const round = collectRoundFileChanges([first, second]);

    expect(round.shouldAggregate).toBe(true);
    expect(round.roundChanges).toEqual([{ ...FILE_A_MODIFIED, insertions: 4, deletions: 2 }]);
  });

  it("忽略无变更工具与非 changes JSON 的工具结果", () => {
    const read = tool("read-1", "read_file", { result: "plain output" });
    const malformed = tool("edit-bad", "write_file", { result: JSON.stringify({ success: true }) });

    expect(resolveToolChanges(read)).toBeNull();
    expect(resolveToolChanges(malformed)).toBeNull();
    expect(collectRoundFileChanges([read, malformed])).toEqual({
      changeToolIds: [],
      roundChanges: [],
      shouldAggregate: false,
    });
  });
});

describe("工具卡吸收与折叠状态", () => {
  it("单编辑工具 + 非编辑工具同回合：不聚合，各自保留自身结果展示", () => {
    const edit = tool("edit-1", "write_file", { changes: [FILE_A_MODIFIED] });
    const read = tool("read-1", "read_file", { result: "read_file own output" });

    const round = collectRoundFileChanges([edit, read]);
    expect(round.shouldAggregate).toBe(false);

    const editDisposition = resolveToolChangeDisposition(edit, round.shouldAggregate);
    const readDisposition = resolveToolChangeDisposition(read, round.shouldAggregate);

    // 非编辑工具不会被误判为变更工具，继续渲染自己的 result
    expect(readDisposition.changes).toBeNull();
    expect(readDisposition.absorbIntoRound).toBe(false);
    expect(readDisposition.collapsible).toBe(true);

    // 唯一变更工具保留自身 FileChangeCard
    expect(editDisposition.changes).toEqual([FILE_A_MODIFIED]);
    expect(editDisposition.absorbIntoRound).toBe(false);
    expect(editDisposition.collapsible).toBe(true);
  });

  it("聚合回合：变更工具并入聚合卡且不可再折叠出空内容，非编辑工具保持可折叠", () => {
    const edit1 = tool("edit-1", "write_file", { changes: [FILE_A_ADDED] });
    const edit2 = tool("edit-2", "str_replace", { result: changesResult([FILE_A_MODIFIED]) });
    const read = tool("read-1", "read_file", { result: "read_file own output" });
    const shell = tool("shell-1", "run_shell", { result: "shell output" });

    const round = collectRoundFileChanges([edit1, edit2, read, shell]);
    expect(round.shouldAggregate).toBe(true);

    for (const edit of [edit1, edit2]) {
      const disposition = resolveToolChangeDisposition(edit, round.shouldAggregate);
      expect(disposition.absorbIntoRound).toBe(true);
      expect(disposition.collapsible).toBe(false);
    }

    const readDisposition = resolveToolChangeDisposition(read, round.shouldAggregate);
    expect(readDisposition.absorbIntoRound).toBe(false);
    expect(readDisposition.collapsible).toBe(true);

    const shellDisposition = resolveToolChangeDisposition(shell, round.shouldAggregate);
    expect(shellDisposition.absorbIntoRound).toBe(false);
    expect(shellDisposition.collapsible).toBe(true);
  });
});

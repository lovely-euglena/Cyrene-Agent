import { afterEach, describe, expect, it, vi } from "vitest";
import { createResponsesTrace } from "./responses-trace";
import type { StreamAccumulatorSnapshot } from "./types";

const originalTraceEnv = process.env.CYRENE_RESPONSES_TRACE;

afterEach(() => {
  if (originalTraceEnv === undefined) delete process.env.CYRENE_RESPONSES_TRACE;
  else process.env.CYRENE_RESPONSES_TRACE = originalTraceEnv;
  vi.restoreAllMocks();
});

describe("createResponsesTrace", () => {
  it("未开启 trace 环境变量时不创建记录器", () => {
    delete process.env.CYRENE_RESPONSES_TRACE;
    expect(createResponsesTrace("trace-off")).toBeUndefined();
  });

  it("failure 只记录错误元数据与长度，不输出原始错误消息/用户内容", () => {
    process.env.CYRENE_RESPONSES_TRACE = "1";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const trace = createResponsesTrace("trace-1");
    if (!trace) throw new Error("trace should be enabled");
    const error = Object.assign(new Error("供应商回显：用户私密内容 secret prompt"), { code: "E_MODEL_FAILED" });
    const snapshot = { toolCalls: [] } as unknown as StreamAccumulatorSnapshot;

    trace.failure(error, snapshot);

    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("[responses-trace][trace-1]");
    expect(line).toContain("E_MODEL_FAILED");
    expect(line).toContain("messageChars");
    expect(line).not.toContain("用户私密内容");
    expect(line).not.toContain("secret prompt");
  });
});

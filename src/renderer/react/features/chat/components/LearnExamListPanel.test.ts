// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LearnExamChangedEvent, LearnExamCreatedEvent, LearnExamView } from "../../../../../shared/learn-exam";
import { LearnExamListPanel } from "./LearnExamListPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLElement;
let createdHandlers: Set<(event: LearnExamCreatedEvent) => void>;
let changedHandlers: Set<(event: LearnExamChangedEvent) => void>;

function makeExam(overrides: Partial<LearnExamView> & { examId: string }): LearnExamView {
  return {
    conversationId: "s1",
    title: "试卷",
    subject: "math",
    durationMinutes: 30,
    totalPoints: 10,
    questions: [
      {
        id: `${overrides.examId}-q1`,
        type: "short_answer",
        prompt: "题目",
        points: 10,
        learningObjective: "objective",
      },
    ],
    answers: {},
    activeQuestionId: "",
    flaggedQuestionIds: [],
    status: "draft",
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function setupApi(listByConversation: (conversationId: string) => Promise<LearnExamView[]>) {
  createdHandlers = new Set();
  changedHandlers = new Set();
  const list = vi.fn(listByConversation);
  const api = {
    listByConversation: list,
    getView: vi.fn(),
    saveAnswer: vi.fn(),
    saveNavigation: vi.fn(),
    submit: vi.fn(),
    retry: vi.fn(),
    markGradingFailed: vi.fn(),
    onCreated: vi.fn((callback: (event: LearnExamCreatedEvent) => void) => {
      createdHandlers.add(callback);
      return () => { createdHandlers.delete(callback); };
    }),
    onChanged: vi.fn((callback: (event: LearnExamChangedEvent) => void) => {
      changedHandlers.add(callback);
      return () => { changedHandlers.delete(callback); };
    }),
  };
  Object.assign(window, { learnExam: api });
  return {
    list,
    emitCreated: (event: LearnExamCreatedEvent) => { for (const callback of createdHandlers) callback(event); },
    emitChanged: (event: LearnExamChangedEvent) => { for (const callback of changedHandlers) callback(event); },
  };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mount(sessionId: string) {
  await act(async () => {
    root.render(createElement(LearnExamListPanel, { sessionId }));
    await flush();
  });
}

async function rerender(sessionId: string) {
  await act(async () => {
    root.render(createElement(LearnExamListPanel, { sessionId }));
    await flush();
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await flush();
  });
}

function toggle(): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>(".learn-exam-list__toggle");
}

function items(): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>(".learn-exam-list__item"));
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  delete (window as Window & { learnExam?: unknown }).learnExam;
  delete (window as Window & { browserPanel?: unknown }).browserPanel;
  vi.restoreAllMocks();
});

describe("LearnExamListPanel", () => {
  it("挂载时拉取当前会话试卷，渲染数量与状态徽标，并按更新时间倒序", async () => {
    const older = makeExam({ examId: "e1", title: "旧试卷", status: "draft", updatedAt: 100 });
    const newer = makeExam({
      examId: "e2",
      title: "新试卷",
      status: "graded",
      updatedAt: 200,
      questions: [
        ...makeExam({ examId: "e2" }).questions,
        ...makeExam({ examId: "e2b" }).questions,
        ...makeExam({ examId: "e2c" }).questions,
      ],
    });
    const { list } = setupApi(async () => [older, newer]);

    await mount("s1");

    expect(list).toHaveBeenCalledWith("s1");
    expect(toggle()).not.toBeNull();
    expect(host.querySelector(".learn-exam-list__count")?.textContent).toBe("2");
    expect(host.textContent).not.toContain("新试卷");

    await click(toggle()!);

    const rendered = items();
    expect(rendered).toHaveLength(2);
    expect(rendered.map((item) => item.querySelector(".learn-exam-list__title")?.textContent)).toEqual(["新试卷", "旧试卷"]);
    expect(rendered[0].querySelector(".learn-exam-list__badge")?.textContent).toBe("已批改");
    expect(rendered[0].querySelector(".learn-exam-list__badge")?.className).toContain("is-done");
    expect(rendered[0].textContent).toContain("3题");
    expect(rendered[1].querySelector(".learn-exam-list__badge")?.textContent).toBe("待作答");
    expect(rendered[1].querySelector(".learn-exam-list__badge")?.className).toContain("is-info");
  });

  it("onCreated/onChanged 仅命中当前会话时刷新，非当前会话忽略", async () => {
    const exam1 = makeExam({ examId: "e1", title: "第一份" });
    const exam2 = makeExam({ examId: "e2", title: "第二份", updatedAt: 200 });
    const { list, emitCreated, emitChanged } = setupApi(async () => [exam1]);

    await mount("s1");
    expect(list).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitCreated({ conversationId: "s2", examId: "e9" });
      await flush();
    });
    expect(list).toHaveBeenCalledTimes(1);

    list.mockResolvedValue([exam1, exam2]);
    await act(async () => {
      emitCreated({ conversationId: "s1", examId: "e2" });
      await flush();
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".learn-exam-list__count")?.textContent).toBe("2");

    await act(async () => {
      emitChanged({ conversationId: "s2", examId: "e2" });
      await flush();
    });
    expect(list).toHaveBeenCalledTimes(2);

    list.mockResolvedValue([exam1]);
    await act(async () => {
      emitChanged({ conversationId: "s1", examId: "e1", gradingRequested: true });
      await flush();
    });
    expect(list).toHaveBeenCalledTimes(3);
    expect(host.querySelector(".learn-exam-list__count")?.textContent).toBe("1");
  });

  it("点击列表项调用 browserPanel.openExam(examId, conversationId)", async () => {
    const exam = makeExam({ examId: "e1", title: "待打开试卷", conversationId: "s1" });
    setupApi(async () => [exam]);
    const openExam = vi.fn(async () => true);
    Object.assign(window, { browserPanel: { openExam } });

    await mount("s1");
    await click(toggle()!);
    await click(items()[0]);

    expect(openExam).toHaveBeenCalledWith("e1", "s1");
  });

  it("切换会话时立即重置旧会话列表", async () => {
    const exam1 = makeExam({ examId: "e1", title: "会话一试卷" });
    const exam2 = makeExam({ examId: "e2", title: "会话二试卷", conversationId: "s2", updatedAt: 200 });
    let resolveS2!: (value: LearnExamView[]) => void;
    setupApi((conversationId) => {
      if (conversationId === "s1") return Promise.resolve([exam1]);
      return new Promise<LearnExamView[]>((resolve) => { resolveS2 = resolve; });
    });

    await mount("s1");
    await click(toggle()!);
    expect(host.textContent).toContain("会话一试卷");

    await rerender("s2");
    expect(toggle()).toBeNull();

    await act(async () => {
      resolveS2([exam2]);
      await flush();
    });
    expect(host.textContent).toContain("会话二试卷");
    expect(host.textContent).not.toContain("会话一试卷");
  });

  it("切换会话后丢弃旧请求的过期结果", async () => {
    const exam1 = makeExam({ examId: "e1", title: "会话一试卷" });
    const exam2 = makeExam({ examId: "e2", title: "会话二试卷", conversationId: "s2", updatedAt: 200 });
    let resolveS1!: (value: LearnExamView[]) => void;
    setupApi((conversationId) => {
      if (conversationId === "s1") return new Promise<LearnExamView[]>((resolve) => { resolveS1 = resolve; });
      return Promise.resolve([exam2]);
    });

    await mount("s1");
    expect(toggle()).toBeNull();

    await rerender("s2");
    await click(toggle()!);
    expect(host.textContent).toContain("会话二试卷");

    await act(async () => {
      resolveS1([exam1]);
      await flush();
    });
    expect(host.querySelector(".learn-exam-list__count")?.textContent).toBe("1");
    expect(host.textContent).toContain("会话二试卷");
    expect(host.textContent).not.toContain("会话一试卷");
  });

  it("拉取失败保留错误态并告警，不误显示为空列表", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setupApi(async () => {
      throw new Error("boom");
    });

    await mount("s1");

    expect(toggle()).not.toBeNull();
    await click(toggle()!);
    expect(host.textContent).toContain("试卷列表加载失败");
    expect(host.textContent).not.toContain("本会话暂无试卷");
    expect(warn).toHaveBeenCalledWith("[learn-exam] 拉取本会话试卷失败", "s1", expect.any(Error));
  });

  it("拉取失败后点击重试按钮重新拉取并恢复列表", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const exam = makeExam({ examId: "e1", title: "重试后试卷", updatedAt: 200 });
    const { list } = setupApi(async () => {
      throw new Error("boom");
    });

    await mount("s1");
    await click(toggle()!);
    const retry = host.querySelector<HTMLButtonElement>(".learn-exam-list__retry");
    expect(retry).not.toBeNull();

    list.mockResolvedValueOnce([exam]);
    await click(retry!);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith("s1");
    expect(host.textContent).toContain("重试后试卷");
    expect(host.textContent).not.toContain("试卷列表加载失败");
  });

  it("同会话并发刷新时旧请求晚返回不覆盖新结果", async () => {
    const older = makeExam({ examId: "e1", title: "旧状态", status: "draft", updatedAt: 100 });
    const newer = makeExam({ examId: "e1", title: "新状态", status: "graded", updatedAt: 200 });
    let resolveFirst!: (value: LearnExamView[]) => void;
    let calls = 0;
    const { emitCreated } = setupApi(() => {
      calls += 1;
      if (calls === 1) return new Promise<LearnExamView[]>((resolve) => { resolveFirst = resolve; });
      return Promise.resolve([newer]);
    });

    await mount("s1");
    expect(toggle()).toBeNull();

    await act(async () => {
      emitCreated({ conversationId: "s1", examId: "e1" });
      await flush();
    });
    expect(toggle()).not.toBeNull();

    await act(async () => {
      resolveFirst([older]);
      await flush();
    });
    await click(toggle()!);

    expect(host.textContent).toContain("新状态");
    expect(host.textContent).not.toContain("旧状态");
    expect(host.querySelector(".learn-exam-list__badge")?.textContent).toBe("已批改");
  });

  it("点击打开失败或异常时输出告警", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exam = makeExam({ examId: "e1", title: "待打开试卷", conversationId: "s1" });
    setupApi(async () => [exam]);
    const openExam = vi.fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("nope"));
    Object.assign(window, { browserPanel: { openExam } });

    await mount("s1");
    await click(toggle()!);
    await click(items()[0]);
    expect(warn).toHaveBeenCalledWith("[learn-exam] 打开试卷失败（openExam 返回 false）", "e1");

    await click(items()[0]);
    expect(warn).toHaveBeenCalledWith("[learn-exam] 打开试卷异常", "e1", expect.any(Error));
  });

  it("列表区域有高度上限与滚动约束", () => {
    const css = readFileSync(resolve(__dirname, "LearnExamListPanel.css"), "utf8");
    expect(css).toMatch(/\.learn-exam-list__items\s*\{[^}]*max-height:\s*min\(40vh,\s*320px\)/s);
    expect(css).toMatch(/\.learn-exam-list__items\s*\{[^}]*overflow-y:\s*auto/s);
  });
});

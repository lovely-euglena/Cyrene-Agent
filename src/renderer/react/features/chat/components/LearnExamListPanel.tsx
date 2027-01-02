import { useCallback, useEffect, useRef, useState } from "react";
import type { LearnExamStatus, LearnExamView } from "../../../../../shared/learn-exam";
import { learnExamApi } from "../pages/chat-page-bridge";
import "./LearnExamListPanel.css";

const STATUS_META: Readonly<Record<LearnExamStatus, { label: string; tone: string }>> = {
  draft: { label: "待作答", tone: "info" },
  submitted: { label: "已交卷", tone: "info" },
  grading: { label: "批改中", tone: "info" },
  grading_failed: { label: "批改失败", tone: "warn" },
  graded: { label: "已批改", tone: "done" },
};

function formatTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return sameDay ? hhmm : `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
}

interface Props {
  sessionId: string | undefined;
}

// 本会话试卷列表：自动开卷事件（ChatPage onCreated）之外的兜底入口——
// 出题完成时若切了会话/模式，事件守卫会吞掉开卷，这里按会话查询找回（issue #171）。
export function LearnExamListPanel({ sessionId }: Props) {
  const [exams, setExams] = useState<LearnExamView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const requestSeqRef = useRef(0);

  const refresh = useCallback(async (conversationId: string | undefined) => {
    const api = learnExamApi();
    if (!conversationId || !api) return;
    const seq = ++requestSeqRef.current;
    const isLatest = () => sessionIdRef.current === conversationId && requestSeqRef.current === seq;
    try {
      const next = await api.listByConversation(conversationId);
      if (!isLatest()) return; // 会话已切走或同会话有更新请求，丢弃过期结果
      setExams([...next].sort((a, b) => b.updatedAt - a.updatedAt));
      setLoadError(null);
    } catch (error) {
      if (!isLatest()) return;
      console.warn("[learn-exam] 拉取本会话试卷失败", conversationId, error);
      setExams(null);
      setLoadError("试卷列表加载失败，请稍后重试。");
    }
  }, []);

  useEffect(() => {
    setExams(null);
    setLoadError(null);
    void refresh(sessionId);
  }, [sessionId, refresh]);

  useEffect(() => {
    const api = learnExamApi();
    if (!api) return;
    // 不加 mode/会话守卫：出题完成时即使不在当前会话/模式，列表也刷新（兜底找回）。
    const offCreated = api.onCreated((event) => {
      if (event.conversationId === sessionIdRef.current) void refresh(sessionIdRef.current);
    });
    const offChanged = api.onChanged((event) => {
      if (event.conversationId === sessionIdRef.current) void refresh(sessionIdRef.current);
    });
    return () => { offCreated(); offChanged(); };
  }, [refresh]);

  if (!sessionId || (exams === null && loadError === null)) return null;
  const list = exams ?? [];

  function openExam(exam: LearnExamView): void {
    const pending = window.browserPanel?.openExam(exam.examId, exam.conversationId);
    if (!pending) {
      console.warn("[learn-exam] 打开试卷失败（browserPanel 不可用）", exam.examId);
      return;
    }
    void pending
      .then((opened) => {
        if (!opened) console.warn("[learn-exam] 打开试卷失败（openExam 返回 false）", exam.examId);
      })
      .catch((error) => console.warn("[learn-exam] 打开试卷异常", exam.examId, error));
  }

  return (
    <div className="learn-exam-list" data-open={open}>
      <button
        type="button"
        className="learn-exam-list__toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span>本会话试卷</span>
        <span className="learn-exam-list__count">{list.length > 0 ? list.length : ""}</span>
        <span className="learn-exam-list__chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        loadError ? (
          <div className="learn-exam-list__empty learn-exam-list__error">
            <span>{loadError}</span>
            <button
              type="button"
              className="learn-exam-list__retry"
              onClick={() => void refresh(sessionId)}
            >
              重试
            </button>
          </div>
        ) : list.length === 0 ? (
          <div className="learn-exam-list__empty">本会话暂无试卷，出题完成后会出现在这里。</div>
        ) : (
          <ul className="learn-exam-list__items">
            {list.map((exam) => {
              const meta = STATUS_META[exam.status] ?? STATUS_META.draft;
              return (
                <li key={exam.examId}>
                  <button
                    type="button"
                    className="learn-exam-list__item"
                    onClick={() => openExam(exam)}
                    title={`${exam.title}（${meta.label}）`}
                  >
                    <span className={`learn-exam-list__badge is-${meta.tone}`}>{meta.label}</span>
                    <span className="learn-exam-list__title">{exam.title}</span>
                    <span className="learn-exam-list__meta">
                      {exam.questions.length}题 · {formatTime(exam.updatedAt)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )
      )}
    </div>
  );
}

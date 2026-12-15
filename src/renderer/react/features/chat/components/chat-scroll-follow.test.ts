// 滚动跟随状态机契约测试（issue #175）：
// 上滚锁 / 回底解 / 流式贴底 / 高度补偿锚定 / 会话切换重置。
// 纯状态机测试，el 用 fake 对象模拟 scrollHeight/scrollTop/clientHeight。
import { describe, expect, it } from "vitest";
import { createScrollFollowController, takeContentGrew, type ScrollFollowElement } from "./chat-scroll-follow";

function fakeEl(scrollTop: number, scrollHeight: number, clientHeight: number): ScrollFollowElement {
  return { scrollTop, scrollHeight, clientHeight };
}

describe("createScrollFollowController", () => {
  it("初态为跟随", () => {
    expect(createScrollFollowController().isFollowing()).toBe(true);
  });

  it("wheel 向上滚动锁定跟随，回到底部解锁", () => {
    const c = createScrollFollowController();
    c.onWheel(-120, false);
    expect(c.isFollowing()).toBe(false);
    // 阅读中回到底部附近 → 恢复跟随
    const nearBottom = c.onScroll(fakeEl(900, 1000, 120)); // distance = -20（越界钳制在底部）
    expect(nearBottom).toBe(true);
    expect(c.isFollowing()).toBe(true);
  });

  it("wheel 在顶部向上滚（橡皮筋）不锁定", () => {
    const c = createScrollFollowController();
    c.onWheel(-120, true);
    expect(c.isFollowing()).toBe(true);
  });

  it("wheel 向下滚不改变跟随状态", () => {
    const c = createScrollFollowController();
    c.onWheel(-120, false);
    c.onWheel(200, false);
    expect(c.isFollowing()).toBe(false);
  });

  it("流式增高把距离拉大但未上滚时，跟随状态不被误判（跟丢根因防御）", () => {
    const c = createScrollFollowController();
    // 内容增高后距底 300px，但用户从未上滚——跟随必须保持
    const nearBottom = c.onScroll(fakeEl(100, 1400, 1000)); // distance = 300
    expect(nearBottom).toBe(false);
    expect(c.isFollowing()).toBe(true);
  });

  it("跟随中内容增高 → 贴底", () => {
    const c = createScrollFollowController();
    const el = fakeEl(100, 1400, 1000);
    expect(c.onContentGrew(el, 300)).toBe(true);
    expect(el.scrollTop).toBe(1400);
  });

  it("阅读中内容增高 → 不动 scrollTop（!191 P0-1：补偿会把读者拖向底部）", () => {
    const c = createScrollFollowController();
    // !191 P1-4：用真实阅读态（distance≥100）——原用例 scrollTop=400/scrollHeight=1400/
    // clientHeight=1000 → distance=0（贴底），靠 onWheel 强制 following=false 模拟阅读，
    // 状态不自洽且掩盖补偿方向问题。本例：scrollTop=300, clientHeight=800 → 视口底部
    // 在 1100，距 scrollHeight 1400 有 300px（真实阅读中）。
    c.onWheel(-120, false);
    const el = fakeEl(300, 1400, 800);
    expect(1400 - 300 - 800).toBeGreaterThanOrEqual(100); // 阅读态前置断言
    // 流式 token 追加在视口下方：scrollTop 不变=视口内容不动。原「同额补偿」每个 delta
    // 把视口相对内容向下推、直到近底被拉回贴底（审查数值示例实锤）。
    expect(c.onContentGrew(el, 250)).toBe(false);
    expect(el.scrollTop).toBe(300);
    // 跟随态照常贴底
    c.reset();
    expect(c.onContentGrew(el, 100)).toBe(true);
  });

  it("上滚意图经 scroll 识别（拖滚动条/PageUp 不产 wheel——!191 P0-3）", () => {
    const c = createScrollFollowController();
    const el = fakeEl(1800, 2000, 200); // 贴底基线：distance=0
    c.onScroll(el);
    expect(c.isFollowing()).toBe(true);
    el.scrollTop = 1300; // 拖滚动条上滚 500px（scrollTop 减少，无 wheel 事件）
    c.onScroll(el);
    expect(c.isFollowing()).toBe(false);
    // 下滚回近底区间 → 恢复跟随（distance<100）
    el.scrollTop = 1930;
    c.onScroll(el);
    expect(c.isFollowing()).toBe(true);
    // 近底区间内（<100px）小步上滚 30px：上滚意图优先于近底判定，锁定成立
    //（原实现该区间 following 恒被 nearBottom 置回 true，「上滚即 false」不成立）
    el.scrollTop = 1900;
    c.onScroll(el);
    expect(c.isFollowing()).toBe(false);
    // 回底（scrollTop 增回）恢复跟随
    el.scrollTop = 1999;
    c.onScroll(el);
    expect(c.isFollowing()).toBe(true);
  });

  it("阅读中高度无增长/收缩 → 不移动滚动位置", () => {
    const c = createScrollFollowController();
    c.onWheel(-120, false);
    const el = fakeEl(400, 1400, 1000);
    expect(c.onContentGrew(el, 0)).toBe(false);
    expect(el.scrollTop).toBe(400);
    expect(c.onContentGrew(el, -50)).toBe(false);
    expect(el.scrollTop).toBe(400);
  });

  it("reset 恢复跟随（会话切换语义）", () => {
    const c = createScrollFollowController();
    c.onWheel(-120, false);
    c.reset();
    expect(c.isFollowing()).toBe(true);
    const el = fakeEl(0, 800, 1000);
    c.onContentGrew(el, 800);
    expect(el.scrollTop).toBe(800);
  });
});

describe("takeContentGrew", () => {
  it("返回与上次基线的增量并更新基线（双通道共用不重复补偿）", () => {
    const ref = { current: 1000 };
    const el = fakeEl(0, 1300, 1000);
    expect(takeContentGrew(el, ref)).toBe(300);
    expect(ref.current).toBe(1300);
    // ResizeObserver 与 items effect 先后触发同一段增量，第二次为 0
    expect(takeContentGrew(el, ref)).toBe(0);
  });
});


describe("核心组合：上滚锁定 + 流式内容增高（!191 P1-4）", () => {
  it("scroll 通道锁定后流式增高不贴底不补偿（issue #175 主症状闭环）", () => {
    const c = createScrollFollowController();
    const el = fakeEl(1000, 2000, 1000); // 贴底基线
    c.onScroll(el);
    expect(c.isFollowing()).toBe(true);
    // 拖滚动条上滚锁定（无 wheel）
    el.scrollTop = 600;
    c.onScroll(el);
    expect(c.isFollowing()).toBe(false);
    // 流式增高 500（fake 对象需手动推进 scrollHeight）：阅读态不动（既不贴底也不补偿）
    el.scrollHeight = 2500;
    expect(c.onContentGrew(el, 500)).toBe(false);
    expect(el.scrollTop).toBe(600);
    // 继续增高仍然不动
    el.scrollHeight = 2800;
    expect(c.onContentGrew(el, 300)).toBe(false);
    expect(el.scrollTop).toBe(600);
    // 用户回底恢复跟随，后续增高贴底
    el.scrollTop = 2799;
    c.onScroll(el);
    expect(c.isFollowing()).toBe(true);
    el.scrollHeight = 2810;
    expect(c.onContentGrew(el, 10)).toBe(true);
    expect(el.scrollTop).toBe(2810);
  });
});

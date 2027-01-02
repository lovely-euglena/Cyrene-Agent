import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "") },
  Menu: {},
  session: {},
  WebContentsView: class {},
  BrowserWindow: class {},
}));
vi.mock("../locale-context", () => ({ getLocaleContext: () => ({}) }));
vi.mock("../windows/external-link", () => ({ allowInternalNavigation: () => true }));
vi.mock("./browser-session-persistence", () => ({ BrowserSessionPersistence: class {} }));
vi.mock("../protocols/bootstrap", () => ({ getLearnExamPageSession: () => null }));
vi.mock("../protocols/learn-exam-page-protocol", () => ({ parseLearnExamPageRequest: () => null }));
vi.mock("../learn/exam-page-authority", () => ({ registerExamPageSource: () => () => {} }));
vi.mock("./browser-observation-log", () => ({ appendBrowserObservationLog: vi.fn() }));
vi.mock("./playwright-page-snapshot", () => ({
  capturePlaywrightPageSnapshot: vi.fn(),
  cancelPlaywrightElementPicker: vi.fn(),
  readPlaywrightElementPicker: vi.fn(),
  resetPlaywrightPageSnapshot: vi.fn(),
  startPlaywrightElementPicker: vi.fn(),
  validatePlaywrightSnapshotTarget: vi.fn(),
}));

import { BrowserPanelController } from "./browser-panel-controller";

function makeController(hit: {
  ok: true;
  x: number;
  y: number;
  hit: string;
  hitSensitive: boolean;
  hitEditable: boolean;
}) {
  const contents = {
    sendInputEvent: vi.fn(),
    insertText: vi.fn(),
  };
  const target = {
    ref: "e1",
    description: 'textbox "Name"',
    bounds: [0, 0, 100, 20],
    inViewport: true,
    disabled: false,
    attributes: {},
  };
  const controller = Object.create(BrowserPanelController.prototype) as BrowserPanelController & Record<string, unknown>;
  controller.resolveControlTarget = () => ({
    ok: true,
    tab: { id: "tab-1", state: { url: "https://example.test" } },
    contents,
    target,
  });
  controller.isSensitiveInput = () => false;
  controller.setControlAction = vi.fn();
  controller.validateTargetAt = vi.fn(async () => hit);
  controller.getWindow = () => ({ isDestroyed: () => false, isFocused: () => true });
  controller.observations = new Map();
  return { controller, contents };
}

describe("controlFill 命中校验拒绝分支（审查 !149 P1-3）", () => {
  it("实际命中元素敏感时返回拒绝且不发送任何输入事件", async () => {
    const { controller, contents } = makeController({
      ok: true, x: 10, y: 10, hit: "<input>", hitSensitive: true, hitEditable: true,
    });

    const output = await controller.controlFill({
      conversationId: "c1", runId: "r1", observationId: "obs", ref: "e1", value: "secret",
    });

    expect(output).toContain("拒绝代理填写");
    expect(output).toContain("密码");
    expect(contents.sendInputEvent).not.toHaveBeenCalled();
    expect(contents.insertText).not.toHaveBeenCalled();
  });

  it("实际命中元素不可编辑时返回拒绝且不发送任何输入事件", async () => {
    const { controller, contents } = makeController({
      ok: true, x: 10, y: 10, hit: "<div>", hitSensitive: false, hitEditable: false,
    });

    const output = await controller.controlFill({
      conversationId: "c1", runId: "r1", observationId: "obs", ref: "e1", value: "hello",
    });

    expect(output).toContain("拒绝代理填写");
    expect(output).toContain("未识别为可编辑控件");
    expect(contents.sendInputEvent).not.toHaveBeenCalled();
    expect(contents.insertText).not.toHaveBeenCalled();
  });
});

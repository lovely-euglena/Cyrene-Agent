import { describe, expect, it } from "vitest";
import { clampFloatingCardPosition } from "./floating-card";

describe("floating card positioning", () => {
  it("uses the same viewport bounds for Work and Code cards", () => {
    expect(clampFloatingCardPosition({ x: 900, y: -10 }, { width: 240, minVisibleHeight: 48 }, {
      width: 1024,
      height: 768,
    })).toEqual({ x: 784, y: 0 });
  });

  it("respects minTop and clamps oversized minTop to the viewport lower bound", () => {
    expect(clampFloatingCardPosition({ x: 10, y: -20 }, {
      width: 240, minVisibleHeight: 48, minTop: 48,
    }, { width: 1024, height: 768 })).toEqual({ x: 10, y: 48 });
    expect(clampFloatingCardPosition({ x: 10, y: 900 }, {
      width: 240, minVisibleHeight: 48, minTop: 48,
    }, { width: 1024, height: 768 })).toEqual({ x: 10, y: 720 });
    expect(clampFloatingCardPosition({ x: 10, y: 900 }, {
      width: 240, minVisibleHeight: 48, minTop: 900,
    }, { width: 1024, height: 768 })).toEqual({ x: 10, y: 720 });
  });
});

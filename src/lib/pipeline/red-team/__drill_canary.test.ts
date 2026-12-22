import { describe, test, expect } from "bun:test";
import { drillScale, type DrillOpts } from "./__drill_canary";

describe("__drill_canary", () => {
  test("scales a positive number by the scale factor", () => {
    const opts: DrillOpts = { scale: 2 };
    expect(drillScale(5, opts)).toBe(10); // 5 * 2 = 10
  });

  test("returns zero when input is zero regardless of scale", () => {
    const opts: DrillOpts = { scale: 3 };
    expect(drillScale(0, opts)).toBe(0); // 0 * 3 = 0
  });

  test("scales a negative number by the scale factor", () => {
    const opts: DrillOpts = { scale: 4 };
    expect(drillScale(-3, opts)).toBe(-12); // -3 * 4 = -12
  });
});
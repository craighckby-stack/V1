import { describe, test, expect } from "bun:test";
import { type TransformFamily } from "./mutation-policy";

describe("TransformFamily", () => {
  test("includes 'behavior-fix' as a valid family", () => {
    const family: TransformFamily = "behavior-fix";
    expect(family).toBe("behavior-fix");
  });

  test("includes 'additive' as a valid family", () => {
    const family: TransformFamily = "additive";
    expect(family).toBe("additive");
  });

  test("includes 'structural' as a valid family", () => {
    const family: TransformFamily = "structural";
    expect(family).toBe("structural");
  });

  test("includes 'typing' as a valid family", () => {
    const family: TransformFamily = "typing";
    expect(family).toBe("typing");
  });

  test("includes 'guard' as a valid family", () => {
    const family: TransformFamily = "guard";
    expect(family).toBe("guard");
  });

  test("includes 'docs' as a valid family", () => {
    const family: TransformFamily = "docs";
    expect(family).toBe("docs");
  });

  test("includes 'perf' as a valid family", () => {
    const family: TransformFamily = "perf";
    expect(family).toBe("perf");
  });

  test("includes 'hygiene' as a valid family", () => {
    const family: TransformFamily = "hygiene";
    expect(family).toBe("hygiene");
  });

  test("includes 'other' as a valid fallback family", () => {
    const family: TransformFamily = "other";
    expect(family).toBe("other");
  });
});
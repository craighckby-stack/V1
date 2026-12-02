import { describe, test, expect } from "bun:test";
import { PROTECTED_PREFIXES } from "./protected-files";

describe("PROTECTED_PREFIXES", () => {
  test("should contain the expected number of prefixes", () => {
    // Count of non-empty strings in the provided list: 21
    expect(PROTECTED_PREFIXES.length).toBe(21);
  });

  test("should include 'src/app/api/self-enhance/'", () => {
    expect(PROTECTED_PREFIXES).toContain("src/app/api/self-enhance/");
  });

  test("should include 'src/lib/pipeline/core/'", () => {
    expect(PROTECTED_PREFIXES).toContain("src/lib/pipeline/core/");
  });

  test("should include 'mini-services/dev-watchdog/'", () => {
    expect(PROTECTED_PREFIXES).toContain("mini-services/dev-watchdog/");
  });

  test("should include '.zscripts/'", () => {
    expect(PROTECTED_PREFIXES).toContain(".zscripts/");
  });

  test("should not contain any falsy or non-string entries after filtering", () => {
    // The implementation filters for p && typeof p === 'string'.
    // We verify that every element is indeed a string.
    const _ = PROTECTED_PREFIXES.every((p): p is string => typeof p === 'string');
    expect(_).toBe(true);
  });
});
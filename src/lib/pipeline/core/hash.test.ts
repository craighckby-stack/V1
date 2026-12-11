import { describe, test, expect } from "bun:test";
import { sha16 } from "./hash";

describe("sha16", () => {
  test("throws error for non-string input", () => {
    expect(() => sha16(123 as unknown as string)).toThrow("Input to sha16 must be a non-empty string.");
  });

  test("throws error for empty string input", () => {
    expect(() => sha16("")).toThrow("Input to sha16 must be a non-empty string.");
  });

  test("returns 16-character hex string for valid input", () => {
    // "hello" SHA-256: 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
    expect(sha16("hello")).toBe("2cf24dba5fb0a30e");
  });

  test("returns consistent hash for same input", () => {
    expect(sha16("test")).toBe("9f86d081884c7d65");
    expect(sha16("test")).toBe("9f86d081884c7d65");
  });

  test("returns different hash for different input", () => {
    expect(sha16("test")).not.toBe(sha16("test "));
  });
});
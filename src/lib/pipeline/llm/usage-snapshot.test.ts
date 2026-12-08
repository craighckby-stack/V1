import { describe, test, expect } from "bun:test";
import {
  parseOpenAiUsage,
  parseGeminiUsage,
  estimateTokens,
  ZERO_USAGE,
} from "./usage-snapshot";

describe("Usage Snapshot Utilities", () => {
  test("ZERO_USAGE correctly represents zero usage", () => {
    expect(ZERO_USAGE.inputTokens).toBe(0);
    expect(ZERO_USAGE.outputTokens).toBe(0);
    expect(ZERO_USAGE.cachedTokens).toBe(0);
  });

  test("parseOpenAiUsage returns undefined if input is null or lacks required tokens", () => {
    expect(parseOpenAiUsage(null)).toBeUndefined();
    expect(parseOpenAiUsage({} as unknown as Parameters<typeof parseOpenAiUsage>[0])).toBeUndefined();
  });

  test("parseOpenAiUsage correctly parses minimal required tokens", () => {
    const input = { prompt_tokens: 10, completion_tokens: 5 };
    const result = parseOpenAiUsage(input);
    expect(result?.inputTokens).toBe(10);
    expect(result?.outputTokens).toBe(5);
    expect(result?.cachedTokens).toBeUndefined();
  });

  test("parseOpenAiUsage correctly handles missing optional tokens and cached tokens", () => {
    const input = { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } };
    const result = parseOpenAiUsage(input);
    expect(result?.inputTokens).toBe(10);
    expect(result?.outputTokens).toBe(5);
    expect(result?.cachedTokens).toBe(2);
  });

  test("parseGeminiUsage returns undefined if input is null or lacks required tokens", () => {
    expect(parseGeminiUsage(null)).toBeUndefined();
    expect(parseGeminiUsage({} as unknown as Parameters<typeof parseGeminiUsage>[0])).toBeUndefined();
  });

  test("parseGeminiUsage correctly parses minimal required tokens", () => {
    const input = { promptTokenCount: 20, candidatesTokenCount: 15 };
    const result = parseGeminiUsage(input);
    expect(result?.inputTokens).toBe(20);
    expect(result?.outputTokens).toBe(15);
    expect(result?.cachedTokens).toBeUndefined();
  });

  test("parseGeminiUsage correctly handles cached tokens", () => {
    const input = { promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 3 };
    const result = parseGeminiUsage(input);
    expect(result?.inputTokens).toBe(10);
    expect(result?.outputTokens).toBe(5);
    expect(result?.cachedTokens).toBe(3);
  });

  test("estimateTokens calculates ceiling correctly for non-multiples of 4", () => {
    // Math.ceil(10 / 4) = Math.ceil(2.5) = 3
    expect(estimateTokens("ten chars")).toBe(3);
  });

  test("estimateTokens returns 1 for 1-4 characters", () => {
    // Math.ceil(4 / 4) = 1
    expect(estimateTokens("abcd")).toBe(1);
  });

  test("estimateTokens returns 0 for empty string", () => {
    // Math.ceil(0 / 4) = 0
    expect(estimateTokens("")).toBe(0);
  });
});
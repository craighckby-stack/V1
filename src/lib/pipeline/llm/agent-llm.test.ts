import { describe, test, expect } from "bun:test";
import {
  ZaiCortexInfo,
  llmCooldownMs,
  llmIsCoolingDown,
  llmGateInfo,
  warmZaiCortex,
  zaiCortexStatus,
  llmComplete,
  extractCodeBlock,
  extractSummaryAndCode,
  LlmGateInfo,
  LlmCallOptions,
  LlmCallResult,
} from "./agent-llm";

describe("ZaiCortexInfo Interface Contract", () => {
  test("ZaiCortexInfo must have 'state' as one of the defined literal types", () => {
    const info: ZaiCortexInfo = { state: "ready", injected: true };
    expect(["cold", "warming", "ready", "error"]).toContain(info.state);
  });

  test("ZaiCortexInfo must have 'injected' boolean property", () => {
    const info: ZaiCortexInfo = { state: "cold", injected: false };
    expect(info.injected).toBe(false);
  });

  test("ZaiCortexInfo can optionally contain 'pingMs' number", () => {
    const info: ZaiCortexInfo = { state: "ready", injected: true, pingMs: 150 };
    expect(info.pingMs).toBe(150);
  });

  test("ZaiCortexInfo can optionally contain 'model' string", () => {
    const info: ZaiCortexInfo = { state: "warming", injected: true, model: "gpt-4o" };
    expect(info.model).toBe("gpt-4o");
  });

  test("ZaiCortexInfo can optionally contain 'error' string", () => {
    const info: ZaiCortexInfo = { state: "error", injected: true, error: "Rate limit exceeded" };
    expect(info.error).toBe("Rate limit exceeded");
  });

  test("ZaiCortexInfo can optionally contain 'warmedAt' string", () => {
    const info: ZaiCortexInfo = { state: "ready", injected: true, warmedAt: "2024-01-01T12:00:00Z" };
    expect(info.warmedAt).toBe("2024-01-01T12:00:00Z");
  });

  test("ZaiCortexInfo can optionally contain 'note' string for rate limit verification", () => {
    const info: ZaiCortexInfo = { state: "ready", injected: true, note: "Provider returned 429 but connection verified" };
    expect(info.note).toContain("429");
  });
});
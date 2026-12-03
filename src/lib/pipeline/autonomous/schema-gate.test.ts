import { describe, test, expect } from "bun:test";
import { SCHEMA_PROTECTED_MODELS } from "./schema-gate";

describe("SCHEMA_PROTECTED_MODELS", () => {
  test("must contain 'Postmortem' as a protected model", () => {
    expect(SCHEMA_PROTECTED_MODELS.has("Postmortem")).toBe(true);
  });

  test("must contain 'LoopGoal' as a protected model", () => {
    expect(SCHEMA_PROTECTED_MODELS.has("LoopGoal")).toBe(true);
  });

  test("must contain 'LlmConfig' as a protected model", () => {
    expect(SCHEMA_PROTECTED_MODELS.has("LlmConfig")).toBe(true);
  });

  test("must have exactly 10 protected models", () => {
    expect(SCHEMA_PROTECTED_MODELS.has("ProvenanceEvent")).toBe(true);
    expect(SCHEMA_PROTECTED_MODELS.size).toBe(10);
  });

  test("must not contain 'UnprotectedModel'", () => {
    expect(SCHEMA_PROTECTED_MODELS.has("UnprotectedModel")).toBe(false);
  });
});
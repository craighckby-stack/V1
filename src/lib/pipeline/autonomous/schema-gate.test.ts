import { describe, test, expect } from "bun:test";
import {
  checkAdditiveSchema,
  applySchemaMutation,
  SCHEMA_PROTECTED_MODELS,
  type SchemaCheckResult,
} from "./schema-gate";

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

  test("must have exactly 9 protected models", () => {
    expect(SCHEMA_PROTECTED_MODELS.size).toBe(9);
  });

  test("must not contain 'UnprotectedModel'", () => {
    expect(SCHEMA_PROTECTED_MODELS.has("UnprotectedModel")).toBe(false);
  });
});
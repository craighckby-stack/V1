import { describe, test, expect } from "bun:test";
import { classifyOutcome } from "./self-model";
import type { SelfOutcome as _SelfOutcome } from "./self-model"; // Import type only

describe("classifyOutcome", () => {
  test("returns 'pass' when enhanced is true, regardless of reason", () => {
    const outcome = classifyOutcome(true, "any reason");
    expect(outcome).toBe("pass");
  });

  test("returns 'excluded' when reason starts with 'deferred'", () => {
    const outcome = classifyOutcome(false, "Deferred processing needed");
    expect(outcome).toBe("excluded");
  });

  test("returns 'excluded' when reason starts with 'skipped (file too large)'", () => {
    const outcome = classifyOutcome(false, "Skipped (file too large: large_file.ts)");
    expect(outcome).toBe("excluded");
  });

  test("returns 'excluded' when reason starts with 'skipped (no eligible section)'", () => {
    const outcome = classifyOutcome(false, "Skipped (no eligible section: empty_file.ts)");
    expect(outcome).toBe("excluded");
  });

  test("returns 'excluded' when reason starts with 'skipped (self-model predicts)'", () => {
    const outcome = classifyOutcome(false, "Skipped (self-model predicts zero-diff: small_file.ts)");
    expect(outcome).toBe("excluded");
  });

  test("returns 'zero-diff' when reason contains 'cosmetic'", () => {
    const outcome = classifyOutcome(false, "Minor cosmetic changes only");
    expect(outcome).toBe("zero-diff");
  });

  test("returns 'zero-diff' when reason contains 'no issues found'", () => {
    const outcome = classifyOutcome(false, "Analysis complete, no issues found.");
    expect(outcome).toBe("zero-diff");
  });

  test("returns 'zero-diff' when reason contains 'no-growth'", () => {
    const outcome = classifyOutcome(false, "Model showed no-growth this cycle.");
    expect(outcome).toBe("zero-diff");
  });

  test("returns 'zero-diff' when reason contains 'nothing to'", () => {
    const outcome = classifyOutcome(false, "Nothing to report about this run.");
    expect(outcome).toBe("zero-diff");
  });

  test("returns 'fail' for a generic reason not matching exclusion or zero-diff criteria", () => {
    const outcome = classifyOutcome(false, "Standard failure reason");
    expect(outcome).toBe("fail");
  });
});
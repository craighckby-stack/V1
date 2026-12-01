import { describe, test, expect } from "bun:test";
import { validateStructure, type StructureIssue, type StructureResult } from "./structural-validator";

describe("validateStructure", () => {
  const originalCodeSimple = "export function foo() {}";
  const refactoredCodeSimple = "export function foo() {}";

  test("returns ok: true for identical, valid code", () => {
    const result: StructureResult = validateStructure("file.ts", originalCodeSimple, refactoredCodeSimple);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  test("returns ok: false and EMPTY_FILE issue if refactored code is empty", () => {
    const result: StructureResult = validateStructure("file.ts", originalCodeSimple, "");
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe("EMPTY_FILE");
  });

  test("detects DESTRUCTIVE_TRUNCATION when line drop exceeds 30% on >= 15 line file", () => {
    // Original: 15 lines. Threshold: floor(15 * 0.7) = 10. Candidate must have >= 10 lines.
    const originalLines = Array(15).fill("line").join("\n");
    // Candidate: 9 lines (15 -> 9 is 40% drop)
    const refactoredLines = Array(9).fill("line").join("\n");
    const result: StructureResult = validateStructure("long.ts", originalLines, refactoredLines);
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe("DESTRUCTIVE_TRUNCATION");
  });

  test("detects HEADER_STRIPPED when original has >= 2 imports and candidate has 0", () => {
    const originalImports = "import { A } from './a';\nimport { B } from './b';\nexport function foo() {}";
    const refactoredNoImports = "export function foo() {}";
    const result: StructureResult = validateStructure("file.ts", originalImports, refactoredNoImports);
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe("HEADER_STRIPPED");
  });

  test("detects SYMBOL_DROPPED if an original export is missing in refactored code", () => {
    const originalExports = "export function foo() {}\nexport function bar() {}";
    const refactoredMissingBar = "export function foo() {}";
    const result: StructureResult = validateStructure("file.ts", originalExports, refactoredMissingBar);
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe("SYMBOL_DROPPED");
    expect(result.issues[0].message).toContain("bar");
  });

  test("detects TEST_DELETION if original has tests and candidate has fewer", () => {
    const originalTests = "test('a') {}\ndescribe('b') {}"; // 2 tests
    const refactoredFewerTests = "test('a') {}"; // 1 test
    const result: StructureResult = validateStructure("test.ts", originalTests, refactoredFewerTests);
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe("TEST_DELETION");
  });

  test("detects LICENSE_STRIPPED if license header exists in original but not in candidate (within 2000 chars)", () => {
    const originalWithLicense = "Copyright (C) 2024\nexport function foo() {}";
    const refactoredNoLicense = "export function foo() {}";
    const result: StructureResult = validateStructure("file.ts", originalWithLicense, refactoredNoLicense);
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].code).toBe("LICENSE_STRIPPED");
  });
});
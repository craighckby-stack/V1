import { describe, test, expect } from "bun:test";
import { validateStructure, type StructureResult } from "./structural-validator";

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

  // ── size bound is RELATIVE (2026-12-30) ────────────────────────────
  // The absolute 18KB cap made every section-scoped assembly of a >18KB
  // file guaranteed-dead AFTER the LLM call (run 52650710567: three wasted
  // calls on 21-39KB files). The bound now scales with the original.

  test("allows a section-spliced assembly larger than 18KB when the original was already larger", () => {
    // 23KB original (section-mutation territory), assembled 23.6KB — the
    // exact observed shape (22973b -> 23585b, previously rejected).
    const filler = "// stable code line that nobody touches\n".repeat(700); // ~23.1KB
    const original = `export function a() {\n${filler}}\n`;
    const candidate = `export function a() {\n${filler}// section grew by ~600b of legitimate guards/documentation\n${"// ".padEnd(596, "x")}\n}\n`;
    const result = validateStructure("big-file.ts", original, candidate);
    const sizeIssues = result.issues.filter((i) => i.code === "FILE_TOO_LARGE");
    expect(sizeIssues).toHaveLength(0);
  });

  test("still caps whole-file mutations at 18KB when the original was small", () => {
    // ~6.5KB original (whole-file path), ~21KB candidate — the model
    // padded/hallucinated past the proven output envelope. The absolute
    // cap must still fire.
    const small = `export function a() {\n${"const x = 1;\n".repeat(500)}}\n`;
    const bloated = `export function a() {\n${"const x = 1;\n".repeat(1600)}}\n`;
    const result = validateStructure("small-file.ts", small, bloated);
    expect(result.issues.some((i) => i.code === "FILE_TOO_LARGE")).toBe(true);
  });

  test("flags a section assembly that grows beyond original + section headroom", () => {
    // ~22.6KB original + >15KB of growth — no legitimate splice can do this.
    const big = `export function a() {\n${"const y = 2;\n".repeat(1300)}}\n`;
    const wayBigger = `export function a() {\n${"const y = 2;\n".repeat(2600)}}\n`;
    const result = validateStructure("cap.ts", big, wayBigger);
    expect(result.issues.some((i) => i.code === "FILE_TOO_LARGE")).toBe(true);
  });
});
import { describe, test, expect } from "bun:test";
import { FRAMING_INSTRUCTION } from "./proposal-modes";

describe("FRAMING_INSTRUCTION", () => {
  test("should contain the correct instruction for 'repair'", () => {
    const expected = "Find and fix a REAL bug, error-handling gap, or input-validation issue in this file. If the file's basic robustness is already in place, pursue the SYSTEM DIRECTION goals above (design or performance work) rather than adding more defensive checks. If nothing genuinely needs fixing, return the file unchanged.";
    expect(FRAMING_INSTRUCTION.repair).toBe(expected);
  });

  test("should contain the correct instruction for 'maintenance'", () => {
    const expected = "Refactor this file for CLARITY or PERFORMANCE WITHOUT changing its observable behavior. Extract a helper, simplify a tangled conditional, de-duplicate near-identical blocks, memoize a hot derivation, or run independent awaits in parallel instead of a waterfall. Do NOT add features or change what the code returns — only HOW it does it. If the code is already clear and fast, return the file unchanged.";
    expect(FRAMING_INSTRUCTION.maintenance).toBe(expected);
  });

  test("should contain the correct instruction for 'removal'", () => {
    const expected = "Identify and REMOVE dead code, redundant guards, or unused exports this file carries. An unused import, an unreachable branch, a commented-out block, a duplicate null-check on already-guarded code, an export nothing imports. Remove it and verify nothing breaks. Preserve every USED export. If the file carries no dead weight, return it unchanged.";
    expect(FRAMING_INSTRUCTION.removal).toBe(expected);
  });

  test("should contain the correct instruction for 'novelty'", () => {
    const expected = "ADD a small capability this file is missing that a caller or test would plausibly want: a focused helper, a guard for an edge case the current code silently mishandles, a diagnostic that surfaces a hidden failure, or a documented branch the implementation skips. Keep it small, focused, and consistent with the file's existing style. Do NOT rewrite existing logic — only ADD. If no genuinely useful addition suggests itself, return the file unchanged.";
    expect(FRAMING_INSTRUCTION.novelty).toBe(expected);
  });

  test("should contain the correct instruction for 'graft'", () => {
    const expected = "If the EXTERNAL ARCHITECTURAL LESSONS block in the context above contains a lesson that genuinely applies to this file, ADAPT that concept into this file's own idiom: re-derive the mechanism in TypeScript in this file's existing style. Do NOT transcribe code from the lesson — the lesson describes a concept; your job is a native re-implementation. Cite which lesson you adapted in the ## Changes summary. If no lesson applies to this file, return the file unchanged — do not force a fit.";
    expect(FRAMING_INSTRUCTION.graft).toBe(expected);
  });
});
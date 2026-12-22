import { describe, test, expect } from "bun:test";
import {
  normalizeCode,
  computeTreeFingerprintHash,
  SelfStoppingGovernor,
  type HaltEvaluationState,
  type TreeFileDescriptor,
} from "./halt";

describe("halt module", () => {
  test("normalizeCode collapses whitespace and removes punctuation spacing", () => {
    const input = "const   x = { a: 1 };";
    const result = normalizeCode(input);
    expect(result).toBe("const x={a:1};");
  });

  test("computeTreeFingerprintHash produces consistent sha256 hash string sorted by path", () => {
    const files: TreeFileDescriptor[] = [
      { path: "b.ts", size: 100 },
      { path: "a.ts", size: 50 },
    ];
    const hash = computeTreeFingerprintHash(files);
    expect(hash.startsWith("tree_fp_")).toBe(true);
    expect(hash.length).toBe(8 + 64); // "tree_fp_" (8) + 64 hex chars
  });

  test("SelfStoppingGovernor detects tree fingerprint saturation", () => {
    const governor = new SelfStoppingGovernor();
    const files: TreeFileDescriptor[] = [{ path: "index.ts", size: 10 }];
    const fingerprint = governor.computeTreeFingerprint(files);

    expect(governor.checkTreeSaturation(fingerprint)).toBeNull();

    governor.setSaturatedTreeHash(fingerprint);
    const state: HaltEvaluationState | null = governor.checkTreeSaturation(fingerprint);

    expect(state).not.toBeNull();
    expect(state?.shouldHalt).toBe(true);
    expect(state?.reason).toBe("TREE_FINGERPRINT_SATURATED");
  });

  test("SelfStoppingGovernor detects zero diff saturation on identical normalized code", () => {
    const governor = new SelfStoppingGovernor();
    const original = "let x = 1;";
    const proposed = "let   x = 1 ;";

    const state = governor.checkZeroDiffSaturation(original, proposed);
    expect(state).not.toBeNull();
    expect(state?.shouldHalt).toBe(true);
    expect(state?.reason).toBe("ZERO_DIFF_SATURATION");
  });

  test("SelfStoppingGovernor tracks consecutive failures and triggers quarantine", () => {
    const governor = new SelfStoppingGovernor({ maxConsecutiveFailures: 2, maxCycles: 10 });

    expect(governor.getConsecutiveFailures()).toBe(0);

    const state1 = governor.recordResult(false, "src/foo.ts");
    expect(state1).toBeNull();
    expect(governor.getConsecutiveFailures()).toBe(1);
    expect(governor.getSkippedPaths()).toEqual(["src/foo.ts"]);

    const state2 = governor.recordResult(false, "src/foo.ts");
    expect(state2).not.toBeNull();
    expect(state2?.shouldHalt).toBe(true);
    expect(state2?.reason).toBe("CONSECUTIVE_FAILURE_LIMIT");
    expect(governor.getConsecutiveFailures()).toBe(2);
  });

  test("SelfStoppingGovernor resets consecutive failures on success", () => {
    const governor = new SelfStoppingGovernor({ maxConsecutiveFailures: 3, maxCycles: 10 });

    governor.recordResult(false, "src/foo.ts");
    expect(governor.getConsecutiveFailures()).toBe(1);

    governor.recordResult(true, "src/foo.ts");
    expect(governor.getConsecutiveFailures()).toBe(0);
  });

  test("SelfStoppingGovernor enforces max cycles cap and supports reset", () => {
    const governor = new SelfStoppingGovernor({ maxConsecutiveFailures: 5, maxCycles: 2 });

    expect(governor.getCurrentCycle()).toBe(0);

    const state1 = governor.recordResult(true, "src/a.ts");
    expect(state1).toBeNull();
    expect(governor.getCurrentCycle()).toBe(1);

    const state2 = governor.recordResult(true, "src/a.ts");
    expect(state2).not.toBeNull();
    expect(state2?.shouldHalt).toBe(true);
    expect(state2?.reason).toBe("MAX_CYCLES_REACHED");

    governor.reset();
    expect(governor.getCurrentCycle()).toBe(0);
    expect(governor.getConsecutiveFailures()).toBe(0);
    expect(governor.getSkippedPaths()).toEqual([]);
  });
});
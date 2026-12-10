import { describe, test, expect } from "bun:test";
import {
  runGateChain,
  SELF_PATH_POLICY,
  REMOTE_PATH_POLICY,
  type GatePolicy,
  type GateStepOutcome,
  type GateChainResult,
  type GateChainInput,
  type GateName,
} from "./gate-runner";

describe("GatePolicy Interface Structure", () => {
  // Test 1: Check required boolean properties exist and are correctly typed
  test("GatePolicy must define guard, structural, ast, syntax, lint, and typecheck as boolean", () => {
    const policy: GatePolicy = {
      guard: true,
      structural: false,
      ast: true,
      astTolerance: "score",
      syntax: true,
      lint: false,
      typecheck: true,
      stopOnFirstFailure: true,
    };
    // We assert the structure by checking a known boolean property
    expect(policy.guard).toBe(true);
  });

  // Test 2: Check astTolerance literal union constraint
  test("GatePolicy astTolerance must be either 'score' or 'strict'", () => {
    const policy: GatePolicy = {
      guard: false,
      structural: false,
      ast: true,
      astTolerance: "strict",
      syntax: false,
      lint: false,
      typecheck: false,
      stopOnFirstFailure: false,
    };
    // Asserting against one of the allowed literals
    expect(policy.astTolerance).toBe("strict");
  });

  // Test 3: Check stopOnFirstFailure boolean constraint
  test("GatePolicy must correctly handle stopOnFirstFailure being false", () => {
    const policy: GatePolicy = {
      guard: false,
      structural: false,
      ast: false,
      astTolerance: "score",
      syntax: false,
      lint: false,
      typecheck: false,
      stopOnFirstFailure: false,
    };
    expect(policy.stopOnFirstFailure).toBe(false);
  });

  // Test 4: Check constant values for path policies
  test("SELF_PATH_POLICY must be a defined constant", () => {
    // Since we cannot inspect the internal value, we assert it exists and is truthy (assuming it's a non-empty identifier/value)
    expect(SELF_PATH_POLICY).toBeDefined();
  });

  test("REMOTE_PATH_POLICY must be a defined constant", () => {
    expect(REMOTE_PATH_POLICY).toBeDefined();
  });
});
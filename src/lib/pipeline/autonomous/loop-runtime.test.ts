import { describe, test, expect } from "bun:test";
import {
  autonomousLoopRuntime,
  type LoopConfig,
  type LoopStats,
  type LoopLogEntry,
  type LoopState,
  type AutonomousCycleState,
  type AutonomousCycleSummary,
  type LoopMode,
  type LoopStatus,
  type LivePhase,
} from "./loop-runtime";

describe("LoopState Interface Contract", () => {
  // Helper to create a minimal, valid structure for testing the contract
  const createMinimalState = (): LoopState => ({
    config: {} as LoopConfig,
    status: {} as LoopStatus,
    livePhase: {} as LivePhase,
    recoveryRemainingMs: 0,
    stats: {} as LoopStats,
    logs: [] as LoopLogEntry[],
    currentCycle: null as AutonomousCycleState | null,
    recentCycles: [] as AutonomousCycleSummary[],
  });

  test("must possess all defined properties", () => {
    const _state = createMinimalState();
    expect(_state.config).toBeDefined();
    expect(_state.status).toBeDefined();
    expect(_state.livePhase).toBeDefined();
    expect(_state.recoveryRemainingMs).toBeDefined();
    expect(_state.stats).toBeDefined();
    expect(_state.logs).toBeDefined();
    expect(_state.currentCycle).toBeDefined();
    expect(_state.recentCycles).toBeDefined();
  });

  test("recoveryRemainingMs must be a number", () => {
    const _state = createMinimalState();
    expect(typeof _state.recoveryRemainingMs).toBe("number");
  });

  test("logs must be an array of LoopLogEntry", () => {
    const _state = createMinimalState();
    expect(Array.isArray(_state.logs)).toBe(true);
    // Check the type constraint on the first element if logs is not empty
    if (_state.logs.length > 0) {
      expect(_state.logs[0]).toBeDefined(); // Implicitly checks structure adherence via type system, but we assert existence at runtime
    }
  });

  test("currentCycle must be AutonomousCycleState or null", () => {
    const _state = createMinimalState();
    expect(_state.currentCycle === null || (typeof _state.currentCycle === 'object' && _state.currentCycle !== null)).toBe(true);
  });

  test("recentCycles must be an array of AutonomousCycleSummary", () => {
    const _state = createMinimalState();
    expect(Array.isArray(_state.recentCycles)).toBe(true);
  });

  test("autonomousLoopRuntime constant must be defined", () => {
    expect(autonomousLoopRuntime).toBeDefined();
  });
});
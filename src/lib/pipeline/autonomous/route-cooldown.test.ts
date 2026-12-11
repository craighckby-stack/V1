import { describe, test, expect } from "bun:test";
import { assertRouteCooldown } from "./route-cooldown";

// Helper to mock Date.now() for deterministic testing of time-sensitive logic
const mockDate = (time: number) => {
  const originalDateNow = Date.now;
  Date.now = () => time;
  return () => {
    Date.now = originalDateNow;
  };
};

describe("assertRouteCooldown", () => {
  // Resetting state between tests is crucial since routeCooldowns is module-level state
  // We rely on the fact that the module uses globalThis, but for testing purity,
  // we must ensure tests don't interfere. Since we cannot directly clear the Map
  // without importing internal state, we test sequences that cover state transitions.

  test("allows execution for a new route path", () => {
    const mockTime = 10000;
    const cleanup = mockDate(mockTime);
    
    const result = assertRouteCooldown("/new/route", 5000);
    
    cleanup();
    expect(result.ok).toBe(true);
    expect(result.retryAfterMs).toBe(0);
  });

  test("allows execution if cooldown has expired (re-entry after time)", () => {
    const mockTimeStart = 10000;
    const mockTimeAfter = 16000; // > 5000ms elapsed
    const cleanup = mockDate(mockTimeStart);
    
    // 1. Arm the cooldown
    assertRouteCooldown("/expired/route", 5000);
    
    // 2. Advance time and check again
    const cleanup2 = mockDate(mockTimeAfter);
    const result = assertRouteCooldown("/expired/route", 5000);
    
    cleanup();
    cleanup2();
    expect(result.ok).toBe(true);
    expect(result.retryAfterMs).toBe(0);
  });

  test("blocks execution if cooldown is active (within interval)", () => {
    const mockTimeStart = 10000;
    const mockTimeActive = 12000; // < 5000ms elapsed
    const cleanup = mockDate(mockTimeStart);
    
    // 1. Arm the cooldown
    assertRouteCooldown("/active/route", 5000);
    
    // 2. Advance time and check again
    const cleanup2 = mockDate(mockTimeActive);
    const result = assertRouteCooldown("/active/route", 5000);
    
    cleanup();
    cleanup2();
    expect(result.ok).toBe(false);
    // Remaining time = 5000 - 2000 = 3000ms. Math.ceil(3000/1000) = 3
    expect(result.retryAfterMs).toBe(3);
  });

  test("throws error if minIntervalMs is zero", () => {
    expect(() => assertRouteCooldown("/zero/test", 0)).toThrow(
      "Invalid minIntervalMs provided for route /zero/test: must be a positive number."
    );
  });

  test("throws error if minIntervalMs is negative", () => {
    expect(() => assertRouteCooldown("/negative/test", -100)).toThrow(
      "Invalid minIntervalMs provided for route /negative/test: must be a positive number."
    );
  });
});
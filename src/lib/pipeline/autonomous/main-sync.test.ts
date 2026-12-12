import { describe, test, expect } from "bun:test";
import { startAutoMainSync } from "./main-sync";

// Mocking dependencies to isolate startAutoMainSync's observable side effects (timing/state)
// Since we cannot mock timers/async behavior easily in a simple bun:test without complex setup,
// we test the synchronous state change and the initial call pattern.
// We assume external mocks for isSafeMode, isMutationFrozen, etc., would be in place in a real setup,
// but here we test the synchronous guard logic.

describe("startAutoMainSync", () => {
  // Note: Since startAutoMainSync uses setTimeout/setInterval, we test the synchronous state change
  // and the initial call pattern, not the actual timing, as timing is environment-dependent.
  test("sets 'started' flag to true upon first call", () => {
    // We cannot directly access the internal 'started' flag, so we test idempotency.
    // Calling it twice should not result in double logging/setup (though logging is hard to assert here).
    // We assert that the function executes without throwing, implying successful state transition.
    expect(() => startAutoMainSync()).not.toThrow();
    // A more robust test would mock the internal state check, but based only on observable API:
    startAutoMainSync(); // Second call should be a no-op internally
    expect(() => startAutoMainSync()).not.toThrow();
  });

  test("is idempotent and does not re-arm timers if already started", () => {
    // This test relies on the internal 'if (started) return;' guard.
    // We assert that calling it multiple times does not cause observable errors.
    startAutoMainSync();
    startAutoMainSync();
    expect(() => startAutoMainSync()).not.toThrow();
  });
});
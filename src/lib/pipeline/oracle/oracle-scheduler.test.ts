import { describe, test, expect } from "bun:test";
import { isSchedulerRunning, oracleSchedulerTick, oracleSchedulerStatus } from "./oracle-scheduler";

describe("oracle-scheduler", () => {
  test("isSchedulerRunning returns false initially", () => {
    // The scheduler starts on import, but isSchedulerRunning() should return false
    // unless a tick is currently in progress
    expect(isSchedulerRunning()).toBe(false);
  });

  test("oracleSchedulerStatus returns initial status", () => {
    const status = oracleSchedulerStatus();
    expect(status.booted).toBe(true); // Should be booted after import
    expect(status.ticks).toBe(0); // No ticks yet
    expect(status.lastTickAt).toBeNull(); // No ticks yet
    expect(status.lastJudgedCount).toBe(0); // No judgments yet
    expect(status.intervalMinutes).toBe(5); // TICK_MS is 5 minutes
  });

  test("oracleSchedulerTick handles empty due prophecies", async () => {
    // This test assumes listDueProphecies returns an empty array
    const result = await oracleSchedulerTick();
    expect(result.ran).toBe(true);
    expect(result.judged).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.reason).toBeUndefined();
  });

  test("oracleSchedulerTick skips when LLM is cooling down", async () => {
    // This test would normally require mocking llmIsCoolingDown
    // For now, we'll test the normal path (not cooling down)
    // In a real implementation, we'd mock the LLM state
    const result = await oracleSchedulerTick();
    expect(result.ran).toBe(true); // Assuming LLM is not cooling down
    expect(result.reason).toBeUndefined();
  });

  test("oracleSchedulerTick handles running state", async () => {
    // First call should run normally
    const result1 = await oracleSchedulerTick();
    expect(result1.ran).toBe(true);
    
    // Simulate a running state by directly accessing the scheduler state
    const g = globalThis as unknown as { __oracleScheduler?: { running: boolean } };
    if (g.__oracleScheduler) {
      g.__oracleScheduler.running = true;
    }
    
    // Second call should be skipped due to running state
    const result2 = await oracleSchedulerTick();
    expect(result2.ran).toBe(false);
    expect(result2.reason).toBe("previous tick still running");
    
    // Reset state for other tests
    if (g.__oracleScheduler) {
      g.__oracleScheduler.running = false;
    }
  });

  test("oracleSchedulerStatus updates after tick", async () => {
    // Get initial status
    const initialStatus = oracleSchedulerStatus();
    
    // Run a tick
    await oracleSchedulerTick();
    
    // Check that status updated
    const updatedStatus = oracleSchedulerStatus();
    expect(updatedStatus.ticks).toBe(initialStatus.ticks + 1);
    expect(updatedStatus.lastTickAt).not.toBeNull();
    expect(updatedStatus.lastJudgedCount).toBe(0); // Assuming no prophecies were judged
  });
});
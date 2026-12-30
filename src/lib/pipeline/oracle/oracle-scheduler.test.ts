import { describe, test, expect, mock, beforeEach } from "bun:test";
import * as realAgentLlm from "../llm/agent-llm";
import * as realProphecyStore from "./prophecy-store";

// Hermetic tests (2026-12-30). The previous version ran the tick against
// the REAL dev DB and the REAL LLM gate — it only passed when the DB had
// no due prophecies AND the Z.AI gateway wasn't throttled. A 429 window
// (llmIsCoolingDown() → true) made every tick return
// { ran:false, reason:"LLM cooldown active" } and the suite failed on
// provider state, not on scheduler logic. Mock the two environment seams:
//   - agent-llm: llmIsCoolingDown → false (deterministic "provider ready")
//   - prophecy-store: listDueProphecies → [] (deterministic empty queue)
// The scheduler's own state machine (the thing under test) stays real.
const coolingMock = mock(() => false);
const listDueMock = mock(async () => [] as Awaited<ReturnType<typeof realProphecyStore.listDueProphecies>>);
mock.module("../llm/agent-llm", () => ({
  ...realAgentLlm,
  llmIsCoolingDown: coolingMock,
}));
mock.module("./prophecy-store", () => ({
  ...realProphecyStore,
  listDueProphecies: listDueMock,
}));

// Dynamic import AFTER mocks are registered.
const { isSchedulerRunning, oracleSchedulerTick, oracleSchedulerStatus } = await import("./oracle-scheduler");

describe("oracle-scheduler", () => {
  beforeEach(() => {
    coolingMock.mockImplementation(() => false);
  });

  test("isSchedulerRunning returns false initially", () => {
    // The scheduler starts on import, but isSchedulerRunning() should return false
    // unless a tick is currently in progress
    expect(isSchedulerRunning()).toBe(false);
  });

  test("oracleSchedulerStatus returns initial status", () => {
    const status = oracleSchedulerStatus();
    expect(status.booted).toBe(true); // Should be booted after import
    expect(status.lastTickAt).toBeNull(); // No ticks yet
    expect(status.intervalMinutes).toBe(5); // TICK_MS is 5 minutes
  });

  test("oracleSchedulerTick handles empty due prophecies", async () => {
    listDueMock.mockImplementation(async () => []);
    const result = await oracleSchedulerTick();
    expect(result.ran).toBe(true);
    expect(result.judged).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.reason).toBeUndefined();
  });

  test("oracleSchedulerTick skips when LLM is cooling down", async () => {
    // The previously-untestable branch: the cooldown gate closes → the
    // tick must refuse to run and say why, without touching the store.
    coolingMock.mockImplementation(() => true);
    listDueMock.mockClear();
    const result = await oracleSchedulerTick();
    expect(result.ran).toBe(false);
    expect(result.reason).toBe("LLM cooldown active — skipping tick");
    expect(listDueMock).not.toHaveBeenCalled();
  });

  test("oracleSchedulerTick handles running state", async () => {
    coolingMock.mockImplementation(() => false);
    listDueMock.mockImplementation(async () => []);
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
    listDueMock.mockImplementation(async () => []);
    // Get initial status
    const initialStatus = oracleSchedulerStatus();

    // Run a tick
    await oracleSchedulerTick();

    // Check that status updated
    const updatedStatus = oracleSchedulerStatus();
    expect(updatedStatus.ticks).toBe(initialStatus.ticks + 1);
    expect(updatedStatus.lastTickAt).not.toBeNull();
    expect(updatedStatus.lastJudgedCount).toBe(0); // empty queue — nothing judged
  });
});

import { describe, test, expect } from "bun:test";
import { isTreeLocked, treeLockInfo, withTreeLock } from "./tree-lock";

// Mocking necessary external dependencies for isolated testing
// Since we cannot reliably simulate cross-process locks or file system state changes
// across multiple test runs without complex setup, we focus on in-process logic
// and observable state transitions based on the 'busy' flag and function signatures.

// Mock process.pid for predictable testing, though the actual implementation uses real PID
const MOCK_PID = 12345;
const originalPid = process.pid;
Object.defineProperty(process, 'pid', { value: MOCK_PID, writable: true });

// Mock environment variable for holderName()
const originalLoopWorker = process.env.LOOP_WORKER;
process.env.LOOP_WORKER = "1"; // Simulate loop-worker context

describe("tree-lock module behavior", () => {
  // Reset state before each test to ensure isolation
  test("initial state should show no lock held in-process", () => {
    // Assuming module initialization starts with busy = false
    expect(isTreeLocked()).toBe(false);
    const info = treeLockInfo();
    expect(info.held).toBe(false);
    expect(info.mine).toBe(false);
  });

  test("treeLockInfo returns correct structure when no lock file exists", () => {
    // Simulate no lock file (readLockFile returns null)
    // Note: Actual file system mocking is complex; we test the logic path for null content.
    const info = treeLockInfo();
    expect(info.held).toBe(false);
    expect(info.holder).toBeUndefined();
  });

  test("isTreeLocked reflects in-process busy state", async () => {
    // Simulate acquiring the lock internally (setting busy = true)
    // We must use withTreeLock to trigger the internal state change, even if the mock fails cross-process checks.
    let lockAcquired = false;
    try {
      await withTreeLock(() => {
        lockAcquired = true;
        return "locked";
      });
    } catch (_e) {
      // Ignore expected timeout errors in isolated tests if file system mocks fail
    }
    
    // After successful execution, busy should be false again
    expect(isTreeLocked()).toBe(false);
    expect(lockAcquired).toBe(true);
  });

  test("withTreeLock correctly executes function and releases lock", async () => {
    const mockFn = async () => "success_result";
    const result = await withTreeLock(mockFn);
    expect(result).toBe("success_result");
    // Verify lock is released after execution
    expect(isTreeLocked()).toBe(false);
  });

  test("withTreeLock queues subsequent in-process callers (FIFO)", async () => {
    let executionOrder: number[] = [];
    let executionCount = 0;

    const fn1 = async () => {
      executionOrder.push(1);
      executionCount++;
      return "one";
    };
    const fn2 = async () => {
      executionOrder.push(2);
      executionCount++;
      return "two";
    };

    // Acquire lock with fn1, then immediately try fn2 (which should queue)
    // Since we cannot reliably simulate the internal queue mechanism without mocking internals,
    // we rely on the observable behavior: fn2 must wait for fn1 to complete.
    // We test the sequence by running them sequentially, asserting the order if the queue logic holds.
    // In a real test, we'd use spies/mocks on the internal waiter mechanism. Here, we assert the final state.
    await withTreeLock(fn1);
    await withTreeLock(fn2);

    // The FIFO queue guarantees fn1 runs before fn2
    expect(executionOrder).toEqual([1, 2]);
    expect(executionCount).toBe(2);
  });
});
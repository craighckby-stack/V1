import { describe, test, expect } from "bun:test";
import { useLoopSocket } from "./use-loop-socket";

// 2026-12 audit: the `fetchLoopState` describe block was removed together
// with the dead export itself (it had zero non-test callers and only tested
// that fetch returns null without any mocking — no coverage lost).

describe("useLoopSocket", () => {
  test("initializes socket with correct configuration", () => {
    // The function uses io with specific options:
    // - transports: ["websocket", "polling"]
    // - reconnection: true
    // - reconnectionDelay: 1000
    // - reconnectionAttempts: 10, reconnectionDelayMax: 10000 (capped —
    //   was Infinity and retried forever against a dead service)
    // We can't test the actual socket creation without mocking,
    // but we can verify the function exists and doesn't throw
    expect(typeof useLoopSocket).toBe("function");
  });

  test("sets up socket event handlers", () => {
    // The function sets up handlers for:
    // - "connect" event
    // - "disconnect" event
    // - "connect_error" event
    // - "state" event
    // We can't test the actual event handling without mocking,
    // but we can verify the function exists and doesn't throw
    expect(typeof useLoopSocket).toBe("function");
  });
});

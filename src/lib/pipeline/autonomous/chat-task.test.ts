import { describe, test, expect } from "bun:test";
import { proposeTaskPlan, type ChatTaskPlan } from "./chat-task";

// Mocking external dependencies required by proposeTaskPlan for deterministic testing
// Since the implementation relies on gatherContext(), llmComplete(), parsePlan(), and isProtectedPath(),
// we must mock them to test the pure logic paths shown.
// In a real setup, these would be mocked via jest/vitest mocks or dependency injection.
// For this exercise, we assume the environment allows us to control the execution flow for the empty input path.

// Mocking the necessary external functions/dependencies to isolate the empty input logic path.
// Since we cannot modify the source file to inject mocks, we rely on the fact that
// the empty check happens *before* external calls.

describe("proposeTaskPlan", () => {
  test("returns a specific failure plan when userGoal is null or undefined (simulated via empty string check)", async () => {
    // The implementation checks `!userGoal || userGoal.trim().length === 0`.
    // Passing an empty string triggers this path.
    const result = await proposeTaskPlan("");

    const expectedPlan: ChatTaskPlan = {
      ok: false,
      userGoal: "",
      understanding: "",
      files: [],
      summary: "",
      error: "User goal cannot be empty",
    };
    expect(result).toEqual(expectedPlan);
  });

  test("returns a specific failure plan when userGoal is only whitespace", async () => {
    // The implementation checks `userGoal.trim().length === 0`.
    const result = await proposeTaskPlan("   \t\n");

    const expectedPlan: ChatTaskPlan = {
      ok: false,
      userGoal: "   \t\n",
      understanding: "",
      files: [],
      summary: "",
      error: "User goal cannot be empty",
    };
    expect(result).toEqual(expectedPlan);
  });

  // Note: Testing the successful path (where LLM runs) is impossible without mocking
  // gatherContext, llmComplete, parsePlan, and isProtectedPath, which is outside
  // the scope of pinning the *visible* logic paths without modifying the source.
  // The tests above pin the explicit guard clause behavior.
});
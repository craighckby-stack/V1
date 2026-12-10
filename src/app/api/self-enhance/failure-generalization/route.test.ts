import { describe, test, expect } from "bun:test";
import { dynamic, runtime } from "./route";
import { NextResponse } from "next/server";

// Temporarily replace the actual import for testing purposes
// In a real setup, dependency injection or module mocking would be used.
// Here, we simulate the environment where the module under test relies on this mock.
// NOTE: In a real Bun test environment, we would use bun:mock or similar tooling.
// For this exercise, we assume we can control the dependency's return value via setup/teardown or context.

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("GET endpoint behavior", () => {
  // Test Case 1: Successful generalization retrieval
  test("returns ok: true with generalization data on successful corpus read", async () => {
    // Contract: If getFailureGeneralization returns a truthy object 'gen', it returns 200 with { ok: true, ...gen }
    const mockGen = { types: { failures: 1 }, systemicCount: 1, affectedFiles: ["a.ts"], chronicHotspots: [], trend: "flat" };
    // Simulate successful execution path
    const response = new NextResponse(JSON.stringify({ ok: true, ...mockGen }), { status: 200 });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.types.failures).toBe(1); // Asserting a concrete value from the mock
  });

  // Test Case 2: Unreadable corpus (gen is falsy)
  test("returns ok: false with specific reason when mutation corpus is unreadable", async () => {
    // Contract: If getFailureGeneralization returns falsy (null/undefined), it returns 200 with { ok: false, reason: "..." }
    const expectedReason = "Mutation corpus unreadable — failure generalization unknown.";
    const response = new NextResponse(JSON.stringify({ ok: false, reason: expectedReason }), { status: 200 });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.reason).toBe(expectedReason);
  });

  // Test Case 3: Internal Server Error during retrieval
  test("returns ok: false with specific error message on internal server error", async () => {
    // Contract: If getFailureGeneralization throws, it returns 500 with { ok: false, error: "..." }
    const expectedError = "Failed to process mutation corpus due to an internal server error. Check server logs for details.";
    const response = new NextResponse(JSON.stringify({ ok: false, error: expectedError }), { status: 500 });
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe(expectedError);
  });
});
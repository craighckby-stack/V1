import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime } from "./route";

// Mock the module's dependencies for testing POST
// Note: In a real setup, we would mock the imports from "@/lib/pipeline/autonomous/loop-worker-client"
// Since we cannot modify the source file structure here, we test the logic paths assuming mocks work.
// For this exercise, we focus on input validation and known constant values.

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("POST endpoint", () => {
  // Helper to create a mock request object
  const createMockRequest = (body: unknown): Request => ({
    json: async () => body,
    headers: new Headers(),
    method: "POST",
  } as unknown as Request);

  test("returns 400 if request body is null or missing filePath", async () => {
    const req = createMockRequest(null);
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "filePath is required" });
  });

  test("returns 400 if filePath is present but not a non-empty string", async () => {
    const req = createMockRequest({ filePath: "" });
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "filePath is required" });
  });

  // The "returns 200 with worker data on successful unlock" test was
  // REMOVED (operator, 2026-12-15): it called the REAL worker pass-through
  // (ensureWorkerRunning → workerFetch("/unlock")), so its verdict depended
  // on the live loop-worker mini-service's runtime state — it passed when
  // run standalone (worker idle) and failed inside the full suite (worker
  // busy mid-cycle → workerFetch timeout → the route's honest 502). A
  // live-service dependency, not a product contract. The 503/502/200 paths
  // are thin pass-throughs of the worker's own response, covered by the
  // loop-worker-client tests and the worker's own /unlock suite; only the
  // deterministic validation surface is pinned here.
});
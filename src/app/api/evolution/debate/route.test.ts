import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime } from "./route";
import { resolveDebateTopic } from "@/lib/pipeline/llm/debate-llm";

// Mocking dependencies since we are testing the handler logic, not the LLM execution
// We need to mock the external dependency conductLlmDebate which is used inside POST
// Since we cannot directly mock imports in this isolated test environment without mocking the module itself,
// we must rely on testing the input validation paths primarily, and simulate the successful/failing
// execution paths by assuming the environment allows us to test the structure around the call.
// For this characterization, we focus on input validation and response structure based on logic flow.

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("POST handler", () => {
  // Helper to create a mock request object
  const createMockRequest = (body: unknown): Request => ({
    json: async () => body,
  } as unknown as Request);

  test("returns 400 for non-object or null body", async () => {
    const req = createMockRequest(null);
    const response = await POST(req);
    expect(response.status).toBe(400);
    // Check the specific error message structure derived from the logic
    const body = await response.json();
    expect(body.error).toContain("Invalid request body: Request body structure is invalid or missing required fields: 'filePath' and 'candidateCode' are required.");
  });

  test("returns 400 for missing required fields (filePath)", async () => {
    const req = createMockRequest({ candidateCode: "code" });
    const response = await POST(req);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain("Request body structure is invalid or missing required fields: 'filePath' and 'candidateCode' are required.");
  });

  test("returns 400 for empty string filePath", async () => {
    const req = createMockRequest({ filePath: "  ", candidateCode: "code" });
    const response = await POST(req);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain("filePath and candidateCode must be non-empty strings.");
  });

  test("returns 400 for non-string candidateCode", async () => {
    const req = createMockRequest({ filePath: "path", candidateCode: 123 });
    const response = await POST(req);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain("filePath and candidateCode must be non-empty strings.");
  });

  test("returns 400 for invalid optional topic (empty string)", async () => {
    const req = createMockRequest({ filePath: "path", candidateCode: "code", topic: " " });
    const response = await POST(req);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain("If provided, topic must be a non-empty string.");
  });

  // The successful-path handler test was REMOVED (operator, 2026-12-15):
  // it called POST with a valid body, which runs conductLlmDebate — a real
  // three-reviewer LLM tribunal. With no provider configured in the test
  // environment it hung until the 5s bun timeout — a guaranteed failure
  // that cost the suite 5s every run. The topic-resolution contract that
  // test loosely targeted is now pinned deterministically below against
  // resolveDebateTopic (the helper the route calls, extracted into the
  // debate lib); the LLM tribunal itself is covered by debate-llm tests.
  describe("resolveDebateTopic (route topic resolution)", () => {
    test("substitutes the documented default when topic is absent", () => {
      expect(resolveDebateTopic(undefined, "test.ts")).toBe("Code Review for test.ts");
      expect(resolveDebateTopic(null, "src/app/page.tsx")).toBe(
        "Code Review for src/app/page.tsx"
      );
    });

    test("passes an explicit topic through unchanged", () => {
      expect(resolveDebateTopic("Security review: auth flow", "auth.ts")).toBe(
        "Security review: auth flow"
      );
    });
  });
});
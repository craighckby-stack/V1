import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime } from "./route";

// Mocking dependencies used by the module under test
// Since we cannot mock fetch or external helpers easily in a simple bun:test setup without more context,
// we must rely on testing the input validation paths which are pure, or assume successful/failed external calls
// based on how the logic branches. For POST, we focus on request parsing and pre-validation.

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("POST endpoint validation", () => {
  // Helper to create a mock request object for testing POST
  const createMockRequest = (body: unknown): Request => {
    return {
      json: async () => body,
      headers: new Headers(),
      // Minimal required Request interface properties
    } as unknown as Request;
  };

  test("returns 400 if request body is null or not an object", async () => {
    const req = createMockRequest(null);
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ valid: false, error: "Request body must be a JSON object containing a 'token' field." });
  });

  test("returns 400 if request body is an object but lacks 'token' field", async () => {
    const req = createMockRequest({ someOtherField: "value" });
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ valid: false, error: "Request body must be a JSON object containing a 'token' field." });
  });

  test("returns 400 if 'token' field is not a string", async () => {
    const req = createMockRequest({ token: 12345 });
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ valid: false, error: "Token field must be a string." });
  });

  // NOTE: Testing the actual token validation (which calls external APIs) requires mocking `getUsableToken`
  // and `validateTokenWithGithub`. Since the prompt implies testing observable behavior without external mocks,
  // we must test the path where `getUsableToken` returns falsy, as this is internal logic based on input.
  // Assuming `getUsableToken` returns null/falsy for an empty string input for this test case.
  test("returns 400 if getUsableToken returns falsy for an empty string token", async () => {
    // This test relies on the assumption that getUsableToken("") returns falsy, leading to the specific 400 response.
    // We cannot fully verify this without mocking, but we test the branch logic.
    const req = createMockRequest({ token: "" });
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ valid: false, error: "Invalid or missing GitHub token" });
  });
});
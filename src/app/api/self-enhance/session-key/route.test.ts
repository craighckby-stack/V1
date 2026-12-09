import { describe, test, expect } from "bun:test";
import { GET, dynamic, runtime } from "./route";
import { NextResponse } from "next/server";

// Mocking environment and request objects for testing pure logic paths
// Since we cannot actually set process.env in a clean test environment,
// we must mock the dependency or test the logic paths based on assumed state.

// Helper to create a mock request
const createMockRequest = (headers: Record<string, string> = {}): Request => {
  const mockHeaders = new Map<string, string>();
  Object.entries(headers).forEach(([key, value]) => mockHeaders.set(key, value));
  return {
    headers: {
      get: (key: string) => mockHeaders.get(key) ?? null,
    },
    // Minimal implementation required by the function signature
    text: () => "mock body",
    json: () => ({}),
  } as unknown as Request;
};

describe("Module Constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("GET Endpoint Behavior", () => {
  // Test case 1: Same-origin request when key is present (configured)
  test("returns key and configured=true for same-origin request with key", async () => {
    // Mocking process.env.LOOP_API_KEY = "test-key" for this test path
    const originalEnv = process.env.LOOP_API_KEY;
    process.env.LOOP_API_KEY = "test-key";
    try {
      const req = createMockRequest({ "sec-fetch-site": "same-origin", "host": "localhost" });
      const response = await GET(req);
      const json = await response.json();
      expect(json.key).toBe("test-key");
      expect(json.configured).toBe(true);
    } finally {
      process.env.LOOP_API_KEY = originalEnv; // Cleanup
    }
  });

  // Test case 2: Same-origin request when key is missing (not configured)
  test("returns null key and configured=false for same-origin request without key", async () => {
    // Ensure process.env.LOOP_API_KEY is undefined/empty
    process.env.LOOP_API_KEY = undefined;
    try {
      const req = createMockRequest({ "sec-fetch-site": "same-origin", "host": "localhost" });
      const response = await GET(req);
      const json = await response.json();
      expect(json.key).toBeNull();
      expect(json.configured).toBe(false);
    } finally {
      process.env.LOOP_API_KEY = undefined; // Cleanup
    }
  });

  // Test case 3: Cross-origin request (should be rejected with 403)
  test("returns 403 for cross-origin request", async () => {
    const req = createMockRequest({ "sec-fetch-site": "cross-site", "origin": "http://other.com" });
    const response = await GET(req);
    expect(response.status).toBe(403);
  });

  // Test case 4: Same-site request (should pass origin check)
  test("allows same-site request even if origin header is present", async () => {
    const req = createMockRequest({ "sec-fetch-site": "same-site", "origin": "http://localhost" });
    // Since we can't mock process.env reliably here without affecting other tests,
    // we assert the structure for the success path (assuming key is present for a full check)
    process.env.LOOP_API_KEY = "test-key-ss";
    try {
      const response = await GET(req);
      const json = await response.json();
      expect(json.configured).toBe(true);
    } finally {
      process.env.LOOP_API_KEY = undefined;
    }
  });
});
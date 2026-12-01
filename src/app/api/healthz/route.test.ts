import { describe, test, expect } from "bun:test";
import { GET, HEAD, dynamic, runtime } from "./route";

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("route handlers", () => {
  // Mocking process.env to test both configured and unconfigured states
  const originalEnv = process.env;

  test("GET returns 200 OK with correct headers when LOOP_API_KEY is set", async () => {
    process.env.LOOP_API_KEY = "test-key";
    const response = await GET();
    
    // Assert status and headers
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");

    // Assert body structure and mutationGate state (configured=true)
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("loop");
    expect(body.mutationGate.configured).toBe(true);
    // We cannot pin the exact timestamp, but we can assert it's a valid ISO string
    expect(body.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("GET returns 200 OK with correct headers when LOOP_API_KEY is NOT set", async () => {
    process.env.LOOP_API_KEY = undefined; // Ensure it's unset for this test
    const response = await GET();

    // Assert status and headers
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");

    // Assert body structure and mutationGate state (configured=false)
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("loop");
    expect(body.mutationGate.configured).toBe(false);
    expect(body.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("HEAD returns 200 OK with correct headers and no body", async () => {
    const response = await HEAD();
    
    // Assert status and headers
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");
    
    // Assert body is empty (null response body)
    expect(await response.text()).toBe("");
  });
});
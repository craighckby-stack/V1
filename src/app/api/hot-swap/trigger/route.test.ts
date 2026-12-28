import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime, maxDuration } from "./route";

describe("route module", () => {
  test("dynamic constant value", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime constant value", () => {
    expect(runtime).toBe("nodejs");
  });

  test("maxDuration constant value", () => {
    expect(maxDuration).toBe(60);
  });

  test("POST returns 400 with invalid JSON error", async () => {
    // Create a request with a body that cannot be parsed as JSON
    const req = new Request("http://example.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not a json",
    });

    const response = await POST(req);
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json).toEqual({
      ok: false,
      error: "Invalid JSON format in request body.",
    });
  });
});
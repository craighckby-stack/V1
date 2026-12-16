import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime, maxDuration } from "./route";

describe("route module exports", () => {
  test("dynamic const equals expected value", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime const equals expected value", () => {
    expect(runtime).toBe("nodejs");
  });

  test("maxDuration const equals expected value", () => {
    expect(maxDuration).toBe(60);
  });

  test("POST returns 400 with proper error when request body is invalid JSON", async () => {
    // Create a request whose json() method throws
    const req = new Request("http://example.com", {
      method: "POST",
      body: "not a valid json",
    });
    const response = await POST(req);
    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data).toEqual({
      ok: false,
      error: "Invalid JSON format in request body.",
    });
  });
});
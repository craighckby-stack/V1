import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime, maxDuration } from "./route";

describe("exported constants", () => {
  test("dynamic equals \"force-dynamic\"", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime equals \"nodejs\"", () => {
    expect(runtime).toBe("nodejs");
  });

  test("maxDuration equals 300", () => {
    expect(maxDuration).toBe(300);
  });
});

describe("POST handler", () => {
  test("returns 400 when skipLlm is not a boolean", async () => {
    const req = new Request("https://example.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skipLlm: "true" }),
    });
    const resp = await POST(req);
    const json = await resp.json();
    expect(resp.status).toBe(400);
    expect(json).toEqual({
      ok: false,
      error: "The 'skipLlm' field must be a boolean.",
    });
  });

  test("returns 400 when request body is invalid JSON", async () => {
    const req = new Request("https://example.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "invalid",
    });
    const resp = await POST(req);
    const json = await resp.json();
    expect(resp.status).toBe(400);
    expect(json).toEqual({
      ok: false,
      error: "Invalid JSON format in request body.",
    });
  });

  test("returns 200 with ok:true and a defined summary when skipLlm is false", async () => {
    const req = new Request("https://example.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skipLlm: false }),
    });
    const resp = await POST(req);
    const json = await resp.json();
    expect(resp.status).toBe(200);
    expect(json).toEqual({
      ok: true,
      summary: expect.any(Object), // summary is an object; we only assert it exists
    });
  });

  test("returns 200 with ok:true and a defined summary when skipLlm is true", async () => {
    const req = new Request("https://example.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skipLlm: true }),
    });
    const resp = await POST(req);
    const json = await resp.json();
    expect(resp.status).toBe(200);
    expect(json).toEqual({
      ok: true,
      summary: expect.any(Object),
    });
  });
});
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

  // This case exercises the REAL LLM path (7 probes over the network). The
  // route degrades honestly to verdict=DEGRADED when the provider is
  // throttled, but the probes still pay the 429 backoff — under the full
  // parallel suite that exceeded bun's default 5s timeout (observed
  // 2026-12-30 with the Z.AI gateway rate-limiting). Explicit 30s for the
  // live-network case; the assertions are unchanged.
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
  }, 30_000);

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
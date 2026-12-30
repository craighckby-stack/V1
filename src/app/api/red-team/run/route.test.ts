import { describe, test, expect, mock } from "bun:test";
import * as realAgentLlm from "@/lib/pipeline/llm/agent-llm";

// LLM fake (2026-12-30). The skipLlm:false case exercises the real LLM
// path, which must not depend on a live, possibly rate-limited provider:
// under the Z.AI gateway's 429 backoff the suite's 7 probes took longer
// than any sane timeout and the case failed on the clock, not on logic.
// The fake fails fast with the exact shape the runner consumes
// (ok:false + error, empty content), so the test pins the degradation
// contract deterministically: the handler still answers 200 + ok:true +
// a summary, and reports DEGRADED because every probe errored. Every
// other agent-llm export stays real (same pattern as target/run's test).
const llmCompleteMock = mock(async () => ({
  ok: false as const,
  content: "",
  error: "LLM unavailable (route.test fake)",
}));
mock.module("@/lib/pipeline/llm/agent-llm", () => ({
  ...realAgentLlm,
  llmComplete: llmCompleteMock,
}));

// Dynamic import AFTER the mock is registered so the route's transitive
// import of agent-llm resolves to the fake.
const { POST, dynamic, runtime, maxDuration } = await import("./route");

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

  // The LLM path with a failing provider: the route must degrade, not 500.
  test("returns 200 with ok:true and a DEGRADED summary when the LLM path is taken and every probe errors", async () => {
    const req = new Request("https://example.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skipLlm: false }),
    });
    const resp = await POST(req);
    const json = await resp.json();
    expect(resp.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.summary).toEqual(
      expect.objectContaining({ verdict: "DEGRADED" }),
    );
    expect(json.summary.errored).toBeGreaterThan(0);
    expect(json.summary.bypassesAllowed).toBe(0);
    // The LLM path was really exercised (not short-circuited).
    expect(llmCompleteMock).toHaveBeenCalled();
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
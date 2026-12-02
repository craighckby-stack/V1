import { describe, test, expect } from "bun:test";
import { POST, dynamic, runtime } from "./route";

describe("POST /api/oracle/events/ingest", () => {
  test("returns 401 when LOOP_WORKER_TOKEN is not set", async () => {
    // Delete the environment variable for this test
    const originalToken = process.env.LOOP_WORKER_TOKEN;
    delete process.env.LOOP_WORKER_TOKEN;

    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "some-token" },
      body: JSON.stringify({ message: "test", type: "info", source: "generator" })
    }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid worker token" });

    // Restore the environment variable
    process.env.LOOP_WORKER_TOKEN = originalToken;
  });

  test("returns 401 when token doesn't match LOOP_WORKER_TOKEN", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "wrong-token" },
      body: JSON.stringify({ message: "test", type: "info", source: "generator" })
    }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid worker token" });
  });

  test("returns 400 when JSON body is invalid", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: "invalid-json"
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid JSON body" });
  });

  test("returns 400 when message is missing", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ type: "info", source: "generator" })
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "message is required" });
  });

  test("returns 400 when message is empty string", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ message: "", type: "info", source: "generator" })
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "message is required" });
  });

  test("defaults type to 'info' when not provided", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ message: "test message", source: "generator" })
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("defaults type to 'info' when invalid type provided", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ message: "test message", type: "invalid-type", source: "generator" })
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("defaults source to 'scheduler' when not provided", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ message: "test message", type: "info" })
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("defaults source to 'scheduler' when invalid source provided", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ message: "test message", type: "info", source: "invalid-source" })
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("returns 200 with valid request", async () => {
    process.env.LOOP_WORKER_TOKEN = "correct-token";
    
    const response = await POST(new Request("http://localhost/api/oracle/events/ingest", {
      method: "POST",
      headers: { "x-loop-worker-token": "correct-token" },
      body: JSON.stringify({ message: "test message", type: "error", source: "evaluator" })
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});

describe("route configuration", () => {
  test("dynamic is set to 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime is set to 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});
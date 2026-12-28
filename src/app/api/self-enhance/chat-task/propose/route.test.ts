import { describe, test, expect } from "bun:test";
import { POST, GET, dynamic, runtime } from "./route";

describe("self-enhance/chat-task/propose route", () => {
  test("GET returns operational message", async () => {
    const response = await GET();
    const json = await response.json();
    expect(json).toEqual({ ok: true, message: "Task proposal endpoint is operational." });
    expect(response.status).toBe(200);
  });

  test("POST returns 400 when goal is missing", async () => {
    const req = new Request("http://localhost", { method: "POST", body: JSON.stringify({}) });
    const response = await POST(req);
    const json = await response.json();
    expect(json).toEqual({ ok: false, error: "A goal is required" });
    expect(response.status).toBe(400);
  });

  test("POST returns 400 on invalid JSON", async () => {
    const req = new Request("http://localhost", { method: "POST", body: "not a json" });
    const response = await POST(req);
    const json = await response.json();
    expect(json).toEqual({ ok: false, error: "Invalid JSON format in request body" });
    expect(response.status).toBe(400);
  });

  test("dynamic constant is \"force-dynamic\"", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime constant is \"nodejs\"", () => {
    expect(runtime).toBe("nodejs");
  });
});
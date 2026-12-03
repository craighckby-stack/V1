import { describe, test, expect, afterEach } from "bun:test";
import { GET, HEAD, dynamic, runtime } from "./route";

const originalLoopApiKey = process.env.LOOP_API_KEY;

afterEach(() => {
  if (originalLoopApiKey === undefined) {
    delete process.env.LOOP_API_KEY;
  } else {
    process.env.LOOP_API_KEY = originalLoopApiKey;
  }
});

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("route handlers", () => {
  test("GET returns 200 OK with correct headers when LOOP_API_KEY is set", async () => {
    process.env.LOOP_API_KEY = "test-key";
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");

    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("loop");
    expect(body.mutationGate.configured).toBe(true);
    expect(body.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("GET returns 200 OK with correct headers when LOOP_API_KEY is NOT set", async () => {
    delete process.env.LOOP_API_KEY;
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");

    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("loop");
    expect(body.mutationGate.configured).toBe(false);
    expect(body.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("HEAD returns 200 OK with correct headers and no body", async () => {
    const response = await HEAD();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");
    expect(await response.text()).toBe("");
  });
});

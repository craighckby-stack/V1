import { describe, test, expect } from "bun:test";
import { GET, POST, dynamic, runtime } from "./route";

describe("archaeology route constants", () => {
  test("dynamic is \"force-dynamic\"", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime is \"nodejs\"", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("GET endpoint", () => {
  test("returns 200 and JSON with report property", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveProperty('report');
  });
});

describe("POST endpoint", () => {
  test("returns 200 and JSON with ok:true and report when force false", async () => {
    const res = await POST(new Request("http://localhost", { method: "POST", body: null }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data).toHaveProperty('report');
  });

  test("returns 200 and JSON with ok:true and report when force true", async () => {
    const res = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ force: true }) }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data).toHaveProperty('report');
  });

  test("returns 200 and JSON with ok:true and report when force is invalid", async () => {
    const res = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ force: "not a boolean" }) }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data).toHaveProperty('report');
  });
});
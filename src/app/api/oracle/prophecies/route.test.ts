import { describe, test, expect } from "bun:test";
import { GET, dynamic, runtime } from "./route";

describe("route module", () => {
  test("dynamic constant is \"force-dynamic\"", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime constant is \"nodejs\"", () => {
    expect(runtime).toBe("nodejs");
  });

  test("GET returns 200 with ok:true and a prophecies array when called without a limit param", async () => {
    const req = new Request("http://localhost/api/oracle/prophecies");
    const response = await GET(req);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.ok).toBe(true);
    expect(Array.isArray(data.prophecies)).toBe(true);
  });

  test("GET returns 200 with ok:true and a prophecies array when the limit param is invalid", async () => {
    const req = new Request("http://localhost/api/oracle/prophecies?limit=abc");
    const response = await GET(req);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.ok).toBe(true);
    expect(data.error).toBeUndefined();
  });
});
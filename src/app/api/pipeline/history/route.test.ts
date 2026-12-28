import { describe, test, expect } from "bun:test";
import { GET, GET_COUNT, dynamic, runtime } from "./route";

describe("route module", () => {
  test("dynamic constant is 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime constant is 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });

  test("GET returns a JSON response with a 'runs' array", async () => {
    const response = await GET();
    const json = await response.json();
    expect(json).toHaveProperty("runs");
    expect(Array.isArray(json.runs)).toBe(true);
  });

  test("GET_COUNT returns a JSON response with a 'totalRuns' number", async () => {
    const response = await GET_COUNT();
    const json = await response.json();
    expect(json).toHaveProperty("totalRuns");
    expect(typeof json.totalRuns).toBe("number");
  });
});
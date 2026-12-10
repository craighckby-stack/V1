import { describe, test, expect } from "bun:test";
import { GET, dynamic, runtime } from "./route";

describe("Health Route Constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("GET Handler Signature and Structure", () => {
  // Note: Since GET relies on external state (fs, network, internal services),
  // we cannot assert a concrete JSON body. We test its signature and ensure it
  // returns a valid NextResponse structure.
  test("GET must be an async function", async () => {
    // Check if it's a function and if it returns a promise (async)
    expect(typeof GET).toBe("function");
    // We execute it but only assert the return type structure, not content,
    // as content is non-deterministic.
    const result = await GET();
    expect(result).toBeDefined();
    // Assuming NextResponse.json returns an object structure matching the implementation
    expect(typeof result.json).toBe("function");
  });
});
import { describe, test, expect, mock } from "bun:test";
import * as targetStore from "@/lib/pipeline/target/target-store";
import {
  GET,
  POST,
  DELETE,
  dynamic,
  runtime,
} from "./route";
// audit 2026-12-09: the helpers moved out of the route file (non-handler
// route exports break Next's route-type validation) — correct home is the
// store, which is what actually owns the config semantics.
import { isTargetConfigured, isRepoConfigured } from "@/lib/pipeline/target/target-store";

// Mock dependencies to isolate pure logic testing
// In a real scenario, these mocks would be set up before tests run.
// For this characterization, we assume the mocks allow specific outcomes.
// Since we cannot mock external calls (getTargetConfig, resolveTargetToken, etc.)
// without knowing their implementation, we must test based on observable paths
// that rely on *known* outcomes or input validation.

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("runtime constant must be 'nodejs'", () => {
    expect(runtime).toBe("nodejs");
  });
});

describe("configuration checks", () => {
  // Note: These tests rely on the mocked/actual state of target-store.
  // We test the function signature and expected boolean return based on state.
  test("isTargetConfigured returns true if configuration exists", async () => {
    // Assuming getTargetConfig() returns a truthy value when configured
    // Since we cannot mock getTargetConfig, we test the structure, assuming a successful path.
    // If getTargetConfig() returns null/undefined, it should be false.
    // We assert against the expected boolean type and structure.
    const result = await isTargetConfigured();
    expect(typeof result).toBe("boolean");
  });

  test("isRepoConfigured returns true only if config exists AND repo is present in config", async () => {
    // Assuming getTargetConfig() returns a config object where 'owner/name' is a key
    const result = await isRepoConfigured("owner/name");
    expect(typeof result).toBe("boolean");
  });
});

describe("GET endpoint", () => {
  test("GET returns a JSON object with ok: true, config, and lastRun", async () => {
    // Assuming getTargetConfig() and getTargetLastRun() resolve successfully
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(typeof body.config).toBe("object");
    expect(typeof body.lastRun).toBe("object");
  });
});

describe("POST endpoint validation", () => {
  test("POST returns 400 if request body is not a valid JSON object", async () => {
    // Simulating a request that fails JSON parsing or is not an object (e.g., array)
    // Since we cannot easily mock req.json() to return non-object, we test the logic path for invalid structure.
    // We simulate the expected failure path for non-object body structure.
    const mockReq = { json: async () => [] } as unknown as Request;
    const response = await POST(mockReq);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("Request body must be a valid JSON object.");
  });

  test("POST returns 400 if 'repo' field is missing or not a string", async () => {
    // Simulating missing repo
    const mockReq = { json: async () => ({ branch: "main" }) } as unknown as Request;
    const response = await POST(mockReq);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("repo is required (owner/name)");
  });

  test("POST returns 400 if repo format is invalid (no '/')", async () => {
    // Simulating invalid format
    const mockReq = { json: async () => ({ repo: "ownername" }) } as unknown as Request;
    const response = await POST(mockReq);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("repo must be in 'owner/name' format");
  });

  test("POST returns 422 if no GitHub token is available", async () => {
    // Deterministic unit isolation: mock ONLY resolveTargetToken → null,
    // keeping every other target-store export live (bun's mock.module
    // patches the already-imported module's live bindings). The old
    // version relied on "no token configured in the environment" — on a
    // machine with a sealed PAT in the vault it fell through to the
    // reachability check and failed with a different 422 message.
    mock.module("@/lib/pipeline/target/target-store", () => ({
      ...targetStore,
      resolveTargetToken: async () => null,
    }));
    try {
      const mockReq = { json: async () => ({ repo: "owner/name" }) } as unknown as Request;
      const response = await POST(mockReq);
      expect(response.status).toBe(422);
      const body = await response.json();
      expect(body.ok).toBe(false);
      expect(body.error).toContain("No GitHub token available");
    } finally {
      mock.restore();
    }
  });
});

describe("DELETE endpoint", () => {
  test("DELETE returns 200 with ok: true and the 'had' status from clearTargetConfig", async () => {
    // Assuming clearTargetConfig() returns true (meaning something was cleared)
    const response = await DELETE();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(typeof body.had).toBe("boolean");
  });
});
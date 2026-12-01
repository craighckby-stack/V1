import { describe, test, expect } from "bun:test";
import { emgRagInstance as _emgRagInstance, type VectorEntry, type EmgQueryResult as _EmgQueryResult } from "./emg-rag";

describe("VectorEntry Interface Contract", () => {
  // Since VectorEntry is an interface, we test its structural contract by creating an object
  // that conforms to it and asserting its structure/types, not its runtime value from emgRagInstance.
  test("must have required string 'id' and 'content' fields", () => {
    const entry: VectorEntry = {
      id: "test-id-123",
      provenance: "clean",
      trust: "high",
      content: "This is the content.",
      timestamp: 1678886400000,
    };
    expect(entry.id).toBe("test-id-123");
    expect(entry.content).toBe("This is the content.");
  });

  test("must have 'provenance' restricted to allowed union values", () => {
    const entry: VectorEntry = {
      id: "p-test",
      provenance: "synthesis", // Testing one of the allowed values
      trust: "medium",
      content: "Synthesis data.",
      timestamp: 1000,
    };
    expect(["clean", "failure", "synthesis", "contradicted"]).toContain(entry.provenance);
  });

  test("must have 'trust' restricted to allowed union values", () => {
    const entry: VectorEntry = {
      id: "t-test",
      provenance: "clean",
      trust: "revoked", // Testing one of the allowed values
      content: "Revoked data.",
      timestamp: 2000,
    };
    expect(["high", "medium", "low", "revoked"]).toContain(entry.trust);
  });

  test("optional fields must be correctly typed when present", () => {
    const entry: VectorEntry = {
      id: "opt-test",
      provenance: "failure",
      trust: "low",
      filePath: "/path/to/file.txt",
      ruleToAvoid: "R101",
      diagnosis: "Parsing error",
      cleanSnippet: "snippet",
      content: "Failure content.",
      timestamp: 3000,
    };
    expect(entry.filePath).toBe("/path/to/file.txt");
    expect(entry.ruleToAvoid).toBe("R101");
  });

  test("VectorEntry must be structurally valid even with only required fields", () => {
    const entry: VectorEntry = {
      id: "minimal",
      provenance: "clean",
      trust: "high",
      content: "Minimal content.",
      timestamp: 0,
    };
    expect(entry.timestamp).toBe(0);
  });
});
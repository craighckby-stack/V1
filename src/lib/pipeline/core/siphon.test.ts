import { describe, test, expect } from "bun:test";
import {
  performArchitecturalVote,
  SIPHON_SOURCES,
  type SiphonSource as _SiphonSource,
  type ArchitecturalVote as _ArchitecturalVote,
} from "./siphon";

describe("siphon constants and structure", () => {
  test("SIPHON_SOURCES must be an array containing exactly three sources", () => {
    expect(SIPHON_SOURCES).toBeInstanceOf(Array);
    expect(SIPHON_SOURCES.length).toBe(3);
  });

  test("The first source must be the pattern-optimizer-helper with orchestration category", () => {
    const firstSource = SIPHON_SOURCES[0];
    expect(firstSource.id).toBe("pattern-optimizer-helper");
    expect(firstSource.category).toBe("orchestration");
    expect(firstSource.patterns).toHaveLength(5);
  });

  test("The second source must be the verification-governance-helper with verification category", () => {
    const secondSource = SIPHON_SOURCES[1];
    expect(secondSource.id).toBe("verification-governance-helper");
    expect(secondSource.category).toBe("verification");
  });
});

describe("performArchitecturalVote", () => {
  const validFileName = "test.ts";
  const validCodeSnippet = "const x = 1;";

  test("returns a neutral ArchitecturalVote for valid inputs", () => {
    const vote = performArchitecturalVote(validFileName, validCodeSnippet);
    expect(vote.score).toBe(0);
    expect(vote.recommendedPattern).toBe("Direct LLM Refactor");
    expect(vote.rationale).toBe("no template selection — the LLM refactors this file directly (audit 7 de-mock: the prior keyword-classifier vote was a hardcoded simulation, not a measurement)");
    // The implementation anchors to the 'orchestration' source, which is the first element
    expect(vote.source.id).toBe("pattern-optimizer-helper");
    expect(vote.source.category).toBe("orchestration");
  });

  test("throws an error if fileName is null", () => {
    expect(() => performArchitecturalVote(null as unknown as string, validCodeSnippet)).toThrow("Invalid input: fileName must be a non-empty string");
  });

  test("throws an error if codeSnippet is an empty string", () => {
    expect(() => performArchitecturalVote(validFileName, "" as unknown as string)).toThrow("Invalid input: codeSnippet must be a non-empty string");
  });

  test("throws an error if fileName is an empty string after trimming", () => {
    expect(() => performArchitecturalVote("   " as unknown as string, validCodeSnippet)).toThrow("Invalid input: fileName must be a non-empty string");
  });
});
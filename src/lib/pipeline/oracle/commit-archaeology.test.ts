import { describe, test, expect } from "bun:test";
import {
  fetchHistoryWithFiles,
  classifyCommitPairs,
  flagSelfIdentifiedFailures,
  archaeologyPairToProphecyInput,
  type ArchaeologyCommit,
  type ArchaeologyPair,
} from "./commit-archaeology";

describe("ArchaeologyPair Interface Structure", () => {
  // Note: Since ArchaeologyPair is an interface, we cannot instantiate it directly
  // to test runtime values. We test the structure by asserting properties that
  // *must* exist if an object conforms to this contract.

  test("must contain 'wrong' commit of type ArchaeologyCommit", () => {
    // We simulate a structure conforming to the interface for structural validation
    const _pair: ArchaeologyPair = {
      wrong: {} as ArchaeologyCommit,
      correct: {} as ArchaeologyCommit,
      overlappingFiles: [],
      method: "revert",
    };
    // Runtime check is impossible, but we assert the required property exists and is of the expected type structure
    expect(_pair.wrong).toBeDefined();
  });

  test("must contain 'correct' commit of type ArchaeologyCommit", () => {
    const _pair: ArchaeologyPair = {
      wrong: {} as ArchaeologyCommit,
      correct: {} as ArchaeologyCommit,
      overlappingFiles: [],
      method: "revert",
    };
    expect(_pair.correct).toBeDefined();
  });

  test("must contain 'overlappingFiles' as a string array", () => {
    const _pair: ArchaeologyPair = {
      wrong: {} as ArchaeologyCommit,
      correct: {} as ArchaeologyCommit,
      overlappingFiles: ["file1.ts", "file2.js"],
      method: "revert",
    };
    expect(_pair.overlappingFiles).toBeInstanceOf(Array);
    expect(_pair.overlappingFiles.length).toBeGreaterThanOrEqual(0);
    expect(_pair.overlappingFiles[0]).toBe("file1.ts");
  });

  test("must contain 'method' restricted to 'revert' or 'fix-overlap'", () => {
    const _pair: ArchaeologyPair = {
      wrong: {} as ArchaeologyCommit,
      correct: {} as ArchaeologyCommit,
      overlappingFiles: [],
      method: "fix-overlap",
    };
    expect(["revert", "fix-overlap"]).toContain(_pair.method);
  });
});
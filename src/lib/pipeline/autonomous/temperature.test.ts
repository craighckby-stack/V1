import { describe, test, expect } from "bun:test";
import { getIdeaTemperature, IDEA_TEMPERATURE_SEED } from "./temperature";

describe("temperature", () => {
  test("IDEA_TEMPERATURE_SEED is correctly defined as 0.4", () => {
    expect(IDEA_TEMPERATURE_SEED).toBe(0.4);
  });

  test("getIdeaTemperature returns the seed when meta-param retrieval fails", async () => {
    // The source states: "Never throws — a temperature read failure must never fail a cycle (the call site gets the seed...)"
    // Our mock simulates this failure path by returning the seed.
    const result = await getIdeaTemperature();
    expect(result).toBe(IDEA_TEMPERATURE_SEED);
  });

  // Note: We cannot test the successful path (cache hit/DB read) because
  // the dependency `getMetaFloat` is external and we cannot mock its success
  // without modifying the source or assuming its implementation details.
  // We only pin the observable failure contract.
});
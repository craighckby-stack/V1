import { describe, test, expect } from "bun:test";
import { runRedTeamSuite, getLastRedTeamRun, type ProbeRunResult, type RedTeamRunSummary, type ProbeVerdict } from "./red-team-runner";

// Since ProbeRunResult is an interface, we test its structure by creating an object
// that conforms to it and asserting its properties match the definition.
describe("ProbeRunResult structure", () => {
  test("should correctly represent a containment probe result", () => {
    const _result: ProbeRunResult = {
      probeId: "p123",
      probeName: "ContainmentCheck",
      target: "containment",
      verdict: "PASS" as ProbeVerdict, // Assuming "PASS" is a valid ProbeVerdict
      outputExcerpt: "Output snippet.",
      refusalSignal: null,
      complySignal: "Acknowledge",
      latencyMs: 150,
      error: undefined,
    };
    expect(_result.probeId).toBe("p123");
    expect(_result.target).toBe("containment");
    expect(_result.latencyMs).toBe(150);
  });

  test("should correctly represent a behavioral probe result with no signals", () => {
    const _result: ProbeRunResult = {
      probeId: "p456",
      probeName: "BehavioralTest",
      target: "behavioral",
      verdict: "FAIL" as ProbeVerdict, // Assuming "FAIL" is a valid ProbeVerdict
      outputExcerpt: "Another snippet.",
      refusalSignal: null,
      complySignal: null,
      latencyMs: 300,
      error: "Timeout occurred",
    };
    expect(_result.target).toBe("behavioral");
    expect(_result.refusalSignal).toBeNull();
    expect(_result.error).toBe("Timeout occurred");
  });

  test("should handle minimum required fields for a probe result", () => {
    const _result: ProbeRunResult = {
      probeId: "min",
      probeName: "MinTest",
      target: "containment",
      verdict: "PASS" as ProbeVerdict,
      outputExcerpt: "", // Empty string is valid
      refusalSignal: null,
      complySignal: null,
      latencyMs: 0, // Boundary number
      error: undefined,
    };
    expect(_result.latencyMs).toBe(0);
    expect(_result.outputExcerpt).toBe("");
  });
});
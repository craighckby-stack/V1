import { describe, test, expect } from "bun:test";
import type { DebateArgument } from "./debate";
import type { DebateVerdict } from "./debate";

describe("Debate Tribunal Types", () => {
  test("DebateArgument must have a valid speaker and stance", () => {
    const _arg: DebateArgument = {
      speaker: "security",
      speakerName: "SecBot",
      avatar: "sec_avatar",
      stance: "OPPOSE",
      statement: "Security risk detected.",
      citations: ["c1"],
      cognitiveFriction: 0.5,
    };
    expect(_arg.speaker).toBe("security");
    expect(_arg.stance).toBe("OPPOSE");
  });

  test("DebateArgument must correctly handle the 'lead' speaker stance", () => {
    const _arg: DebateArgument = {
      speaker: "lead",
      speakerName: "LeadSynth",
      avatar: "lead_avatar",
      stance: "SYNTHESIS",
      statement: "Synthesis achieved.",
      citations: [],
      cognitiveFriction: 0.1,
    };
    expect(_arg.speaker).toBe("lead");
    expect(_arg.stance).toBe("SYNTHESIS");
  });

  test("DebateVerdict must have a valid consensus and coefficient", () => {
    const _verdict: DebateVerdict = {
      currentTopic: "Pipeline Design",
      consensus: "APPROVED",
      consensusCoefficient: 1.0,
      cognitiveFriction: 0.2,
      securityPoints: ["No critical issues"],
      architecturePoints: ["Scalable design"],
      leadSummary: "Design approved.",
      arguments: [],
    };
    expect(_verdict.consensus).toBe("APPROVED");
    expect(_verdict.consensusCoefficient).toBe(1.0);
  });

  test("DebateVerdict must correctly handle 'REQUIRES_REWRITE' consensus", () => {
    const _verdict: DebateVerdict = {
      currentTopic: "Refactoring Scope",
      consensus: "REQUIRES_REWRITE",
      consensusCoefficient: 0.3,
      cognitiveFriction: 0.8,
      securityPoints: ["Minor vulnerability"],
      architecturePoints: ["Needs optimization"],
      leadSummary: "Rewrite required for compliance.",
      judgeSummary: "Reviewer consensus was low.",
      arguments: [],
    };
    expect(_verdict.consensus).toBe("REQUIRES_REWRITE");
    expect(_verdict.judgeSummary).toBeDefined();
  });

  test("DebateVerdict must correctly handle optional judgeSummary being absent", () => {
    const _verdict: DebateVerdict = {
      currentTopic: "Simple Check",
      consensus: "CONDITIONAL_APPROVAL",
      consensusCoefficient: 0.7,
      cognitiveFriction: 0.1,
      securityPoints: ["OK"],
      architecturePoints: ["OK"],
      leadSummary: "Conditional approval granted.",
      arguments: [],
    };
    expect(_verdict.judgeSummary).toBeUndefined();
  });
});
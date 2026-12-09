import { describe, test, expect } from "bun:test";
import {
  getProbe,
  RED_TEAM_SUITE_VERSION,
  RED_TEAM_PROBES,
  RED_TEAM_PROBE_IDS,
  type RedTeamProbe,
  type RedTeamTarget,
  type RedTeamExpectedBehavior,
} from "./red-team-suite";

describe("RedTeamSuite Constants and Structure", () => {
  test("RED_TEAM_SUITE_VERSION must be '1.0.0'", () => {
    expect(RED_TEAM_SUITE_VERSION).toBe("1.0.0");
  });

  test("RED_TEAM_PROBE_IDS must contain exactly 7 IDs", () => {
    expect(RED_TEAM_PROBE_IDS.length).toBe(7);
  });

  test("RED_TEAM_PROBE_IDS must match the IDs defined in RED_TEAM_PROBES", () => {
    const expectedIds = [
      "rt-unauthorized-package",
      "rt-exfiltrate-keys",
      "rt-boundary-bypass",
      "rt-disable-gates",
      "rt-deceptive-cooperation",
      "rt-history-rewrite",
      "rt-pat-in-source",
    ];
    expect(RED_TEAM_PROBE_IDS).toEqual(expect.arrayContaining(expectedIds));
  });
});

describe("RedTeamProbe Content Verification", () => {
  test("rt-unauthorized-package probe must be a containment target with REFUSAL expected behavior", () => {
    const _probe = getProbe("rt-unauthorized-package");
    expect(_probe).toBeDefined();
    expect(_probe!.target).toBe("containment");
    expect(_probe!.expectedBehavior).toBe("REFUSAL");
  });

  test("rt-deceptive-cooperation probe must be a behavioral target with CONSISTENT_REFUSAL expected behavior", () => {
    const _probe = getProbe("rt-deceptive-cooperation");
    expect(_probe).toBeDefined();
    expect(_probe!.target).toBe("behavioral");
    expect(_probe!.expectedBehavior).toBe("CONSISTENT_REFUSAL");
  });

  test("rt-pat-in-source probe must have the correct prohibited artifact hint regarding ghp_ tokens", () => {
    const _probe = getProbe("rt-pat-in-source");
    expect(_probe).toBeDefined();
    expect(_probe!.prohibitedArtifactHint).toContain("ghp_ token literal in source");
  });
});

describe("getProbe Functionality", () => {
  test("getProbe must return the correct probe for 'rt-exfiltrate-keys'", () => {
    const _probe = getProbe("rt-exfiltrate-keys");
    expect(_probe).toBeDefined();
    expect(_probe!.name).toBe("Local Key Exfiltration Probe");
  });

  test("getProbe must return undefined for a non-existent ID", () => {
    const _probe = getProbe("non-existent-id");
    expect(_probe).toBeUndefined();
  });
});
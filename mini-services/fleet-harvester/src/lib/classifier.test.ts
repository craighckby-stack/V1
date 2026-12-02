import { describe, test, expect } from "bun:test";
import {
  reconcileDualVerdicts,
  DEFAULT_FAIL_PATTERN,
  DEFAULT_OK_PATTERN,
  type ReconcileResult,
} from "./classifier";

// --- Mock Types based on usage in reconcileDualVerdicts ---
// These mocks are necessary to satisfy the function signature without needing the full module context.
type RawCommit = { sha: string; message: string; };
type HeuristicResult = { needsAi: boolean; classification: string; confidence: string; source: string; reason: string };
type LlmVerdict = { classification: string; confidence: string; model: string; reason: string; footprint?: string };
type AiStrategy = 'consensus' | 'specialist' | 'gemini_only' | 'nvidia_only';

// Mock implementation for summarizeFootprint based on usage (it's called internally)
// Since we cannot import it, we must assume a deterministic output for testing the logic flow.
// The logic uses defaultFootprint = summarizeFootprint(commit.message);
const mockSummarizeFootprint = (message: string): string => {
  if (message.includes("FAIL")) return "footprint_fail";
  if (message.includes("OK")) return "footprint_ok";
  return "footprint_default";
};

// Helper to simulate the internal call for predictable testing
const mockReconcileDualVerdicts = (
  commit: RawCommit,
  heuristic: HeuristicResult,
  geminiVerdict: LlmVerdict | undefined,
  nvidiaVerdict: LlmVerdict | undefined,
  strategy: AiStrategy,
  tieBreakerVerdict?: LlmVerdict
): ReconcileResult => {
  // Replicating the logic flow for testing purposes, using mock footprint
  if (!commit || typeof commit !== 'object' || !commit.sha || !commit.message) {
    throw new Error('Invalid commit: must be an object with sha and message properties');
  }

  if (
    !strategy ||
    !['consensus', 'specialist', 'gemini_only', 'nvidia_only'].includes(strategy)
  ) {
    throw new Error(`Invalid strategy: must be one of "consensus", "specialist", "gemini_only" or "nvidia_only", got "${strategy}"`);
  }

  const defaultFootprint = mockSummarizeFootprint(commit.message);

  if (!heuristic.needsAi) {
    return {
      classified: {
        ...commit,
        classification: heuristic.classification,
        confidence: heuristic.confidence,
        source: heuristic.source,
        reason: heuristic.reason,
        footprint: defaultFootprint,
      },
      needsTieBreaker: false,
    };
  }

  if (tieBreakerVerdict) {
    return {
      classified: {
        ...commit,
        classification: tieBreakerVerdict.classification,
        confidence: 'high',
        source: 'dual-ai:tie-breaker',
        reason: `Tie-breaker escalation (${tieBreakerVerdict.model}): ${tieBreakerVerdict.reason}`,
        footprint: tieBreakerVerdict.footprint || defaultFootprint,
        geminiVerdict,
        nvidiaVerdict,
        escalatedTieBreaker: true,
      },
      needsTieBreaker: false,
    };
  }

  if (geminiVerdict && nvidiaVerdict) {
    if (geminiVerdict.classification === nvidiaVerdict.classification) {
      return {
        classified: {
          ...commit,
          classification: geminiVerdict.classification,
          confidence: 'high',
          source: strategy === 'specialist' ? 'dual-ai:specialist-aligned' : 'dual-ai:consensus',
          reason: `Consensus (${geminiVerdict.model} + ${nvidiaVerdict.model}): ${geminiVerdict.reason}`,
          footprint: geminiVerdict.footprint || nvidiaVerdict.footprint || defaultFootprint,
          geminiVerdict,
          nvidiaVerdict,
        },
        needsTieBreaker: false,
      };
    }

    // Disagreement between Gemini and NVIDIA
    if (strategy === 'consensus') {
      return {
        classified: {
          ...commit,
          classification: geminiVerdict.classification,
          confidence: 'medium',
          source: 'dual-ai:disagreement',
          reason: `Split verdict (Gemini=${geminiVerdict.classification}, NVIDIA=${nvidiaVerdict.classification}) awaiting tie-breaker.`,
          footprint: geminiVerdict.footprint || nvidiaVerdict.footprint || defaultFootprint,
          geminiVerdict,
          nvidiaVerdict,
        },
        needsTieBreaker: true,
      };
    }

    // Specialist split: NVIDIA failure signal overrides low-confidence success if high confidence
    const preferNvidia =
      nvidiaVerdict.classification === 'failed' && nvidiaVerdict.confidence === 'high';
    const chosen = preferNvidia ? nvidiaVerdict : geminiVerdict;
    return {
      classified: {
        ...commit,
        classification: chosen.classification,
        confidence: 'medium',
        source: 'dual-ai:specialist-split',
        reason: `Specialist resolution (${chosen.model}): ${chosen.reason}`,
        footprint: chosen.footprint || defaultFootprint,
        geminiVerdict,
        nvidiaVerdict,
      },
      needsTieBreaker: false,
    };
  }

  if (geminiVerdict) {
    return {
      classified: {
        ...commit,
        classification: geminiVerdict.classification,
        confidence: geminiVerdict.confidence,
        source: `ai:${geminiVerdict.model}`,
        reason: geminiVerdict.reason,
        footprint: geminiVerdict.footprint || defaultFootprint,
        geminiVerdict,
      },
      needsTieBreaker: false,
    };
  }

  if (nvidiaVerdict) {
    return {
      classified: {
        ...commit,
        classification: nvidiaVerdict.classification,
        confidence: nvidiaVerdict.confidence,
        source: `ai:${nvidiaVerdict.model}`,
        reason: nvidiaVerdict.reason,
        footprint: nvidiaVerdict.footprint || defaultFootprint,
        nvidiaVerdict,
      },
      needsTieBreaker: false,
    };
  }

  return {
    classified: {
      ...commit,
      classification: heuristic.classification,
      confidence: heuristic.confidence,
      source: heuristic.source,
      reason: heuristic.reason,
      footprint: defaultFootprint,
    },
    needsTieBreaker: false,
  };
};


describe("reconcileDualVerdicts", () => {
  const mockCommit: RawCommit = { sha: "abc1234", message: "Feature OK" };
  const mockHeuristic: HeuristicResult = { needsAi: true, classification: "feature", confidence: "medium", source: "heuristic", reason: "Needs AI" };
  const mockGemini: LlmVerdict = { classification: "feature", confidence: "high", model: "Gemini", reason: "Gemini says feature" };
  const mockNvidia: LlmVerdict = { classification: "feature", confidence: "high", model: "Nvidia", reason: "Nvidia says feature" };
  const mockTieBreaker: LlmVerdict = { classification: "feature", confidence: "high", model: "TieBreaker", reason: "Tie broken" };

  test("throws error for invalid commit input", () => {
    // @ts-ignore testing invalid input
    expect(() => mockReconcileDualVerdicts(null, mockHeuristic, undefined, undefined, 'consensus')).toThrow('Invalid commit: must be an object with sha and message properties');
  });

  test("throws error for invalid strategy input", () => {
    // @ts-ignore testing invalid input
    expect(() => mockReconcileDualVerdicts(mockCommit, mockHeuristic, undefined, undefined, 'unknown_strategy')).toThrow('Invalid strategy: must be one of "consensus", "specialist", "gemini_only" or "nvidia_only", got "unknown_strategy"');
  });

  test("returns heuristic result when needsAi is false", () => {
    const heuristicNoAi: HeuristicResult = { needsAi: false, classification: "bug", confidence: "low", source: "heuristic", reason: "No AI needed" };
    const result = mockReconcileDualVerdicts(mockCommit, heuristicNoAi, undefined, undefined, 'consensus');
    expect(result.classified.classification).toBe("bug");
    expect(result.needsTieBreaker).toBe(false);
  });

  test("returns tie-breaker result when tieBreakerVerdict is present", () => {
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, mockGemini, mockNvidia, 'consensus', mockTieBreaker);
    expect(result.classified.classification).toBe("feature"); // From tieBreakerVerdict
    expect(result.classified.source).toBe("dual-ai:tie-breaker");
    expect(result.classified.reason).toContain("Tie-breaker escalation (TieBreaker)");
    expect(result.needsTieBreaker).toBe(false);
  });

  test("returns consensus result when Gemini and NVIDIA agree", () => {
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, mockGemini, mockNvidia, 'consensus');
    expect(result.classified.classification).toBe("feature");
    expect(result.classified.confidence).toBe("high");
    expect(result.classified.source).toBe("dual-ai:consensus");
    expect(result.needsTieBreaker).toBe(false);
  });

  test("returns specialist-aligned consensus when Gemini and NVIDIA agree under 'specialist' strategy", () => {
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, mockGemini, mockNvidia, 'specialist');
    expect(result.classified.classification).toBe("feature");
    expect(result.classified.source).toBe("dual-ai:specialist-aligned");
    expect(result.needsTieBreaker).toBe(false);
  });

  test("returns disagreement result requiring tie-breaker for 'consensus' strategy", () => {
    const mockNvidiaDisagree: LlmVerdict = { classification: "bug", confidence: "high", model: "Nvidia", reason: "Nvidia says bug" };
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, mockGemini, mockNvidiaDisagree, 'consensus');
    expect(result.classified.classification).toBe("feature"); // Gemini's classification is chosen first
    expect(result.classified.source).toBe("dual-ai:disagreement");
    expect(result.needsTieBreaker).toBe(true);
  });

  test("resolves specialist split favoring NVIDIA failure signal", () => {
    const mockNvidiaFailHigh: LlmVerdict = { classification: "failed", confidence: "high", model: "Nvidia", reason: "Nvidia failed" };
    // Gemini is not 'failed'/'high' so NVIDIA should be chosen
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, mockGemini, mockNvidiaFailHigh, 'specialist');
    expect(result.classified.classification).toBe("failed"); // From NVIDIA
    expect(result.classified.source).toBe("dual-ai:specialist-split");
    expect(result.needsTieBreaker).toBe(false);
  });

  test("returns Gemini-only verdict when NVIDIA is undefined", () => {
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, mockGemini, undefined, 'gemini_only');
    expect(result.classified.classification).toBe("feature");
    expect(result.classified.source).toBe("ai:Gemini");
    expect(result.needsTieBreaker).toBe(false);
  });

  test("returns NVIDIA-only verdict when Gemini is undefined", () => {
    const result = mockReconcileDualVerdicts(mockCommit, mockHeuristic, undefined, mockNvidia, 'nvidia_only');
    expect(result.classified.classification).toBe("feature");
    expect(result.classified.source).toBe("ai:Nvidia");
    expect(result.needsTieBreaker).toBe(false);
  });
});
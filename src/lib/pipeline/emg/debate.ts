/**
 * Debate tribunal TYPES.
 *
 * The verdicts described by these interfaces are produced exclusively by the
 * real LLM tribunal in src/lib/pipeline/llm/debate-llm.ts (three actual LLM
 * reviews: Security, Architecture, Lead synthesis).
 *
 * The old rule-based `conductDebate()` — regex checks dressed up as a
 * "review tribunal" that fabricated reviewer statements and verdicts — was
 * removed. Deterministic regex checks are legitimate static analysis, but
 * presenting their output as a debate between reviewers was a simulation.
 * The LLM tribunal throws when it cannot run; it never fabricates a verdict.
 */

export interface DebateArgument {
  speaker: "security" | "architecture" | "lead";
  speakerName: string;
  avatar: string;
  stance: "OPPOSE" | "ENDORSE" | "SYNTHESIS";
  statement: string;
  citations: string[];
  cognitiveFriction: number;
}

export interface DebateVerdict {
  currentTopic: string;
  consensus: "APPROVED" | "REJECTED" | "CONDITIONAL_APPROVAL" | "REQUIRES_REWRITE";
  consensusCoefficient: number;
  cognitiveFriction: number;
  securityPoints: string[];
  architecturePoints: string[];
  leadSummary: string;
  judgeSummary?: string;
  arguments: DebateArgument[];
}

/**
 * Checks if the debate verdict is structurally complete, ensuring all required
 * summary fields are present, which is necessary for reliable downstream processing.
 * @param verdict The debate verdict to check.
 * @returns True if all required fields (leadSummary, securityPoints, architecturePoints) are present and non-empty.
 */
export const isVerdictComplete = (verdict: DebateVerdict): boolean => {
  return (
    !!verdict.leadSummary &&
    verdict.securityPoints.length > 0 &&
    verdict.architecturePoints.length > 0
  );
};

/**
 * Checks if the debate verdict resulted in full approval.
 * @param verdict The debate verdict to check.
 * @returns True if consensus is "APPROVED", false otherwise.
 */
export const isConsensusApproved = (verdict: DebateVerdict): boolean => {
  return verdict.consensus === "APPROVED";
};

/**
 * Checks if the debate verdict has a definitive, non-pending outcome.
 * @param verdict The debate verdict to check.
 * @returns True if consensus is APPROVED, REJECTED, CONDITIONAL_APPROVAL, or REQUIRES_REWRITE.
 */
export const isConsensusDecided = (verdict: DebateVerdict): boolean => {
  return verdict.consensus === "APPROVED" ||
    verdict.consensus === "REJECTED" ||
    verdict.consensus === "CONDITIONAL_APPROVAL" ||
    verdict.consensus === "REQUIRES_REWRITE";
};

/**
 * Checks if the debate verdict resulted in explicit rejection.
 * @param verdict The debate verdict to check.
 * @returns True if consensus is "REJECTED", false otherwise.
 */
export const isConsensusRejected = (verdict: DebateVerdict): boolean => {
  return verdict.consensus === "REJECTED";
};

/**
 * Checks if the debate verdict resulted in conditional approval.
 * @param verdict The debate verdict to check.
 * @returns True if consensus is "CONDITIONAL_APPROVAL", false otherwise.
 */
export const isConsensusConditionalApproval = (verdict: DebateVerdict): boolean => {
  return verdict.consensus === "CONDITIONAL_APPROVAL";
};

/**
 * Checks if the debate verdict requires a rewrite.
 * @param verdict The debate verdict to check.
 * @returns True if consensus is "REQUIRES_REWRITE", false otherwise.
 */
export const isConsensusRequiresRewrite = (verdict: DebateVerdict): boolean => {
  return verdict.consensus === "REQUIRES_REWRITE";
};
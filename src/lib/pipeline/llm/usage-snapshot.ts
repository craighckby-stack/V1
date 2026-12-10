/**
 * usage-snapshot.ts — token-usage snapshot shared by every provider leg.
 *
 * Operator directive (2026-12-07): LOOP postmortems its failures, holds
 * 9,423 self-predictions and predicts its own outcomes — but never metered
 * what all of that SPENDS (the 2026-12-07 retro cost audit had to
 * reconstruct spend from DB row counts because no usage record exists
 * anywhere). This type is the common currency each leg (nvidia / gemini /
 * zai) reports its usage in, so llmComplete's meter can persist one
 * LlmUsage row per call. A provider that omits usage gets a chars/4
 * estimate flagged `estimated` at the metering layer — never a silent 0.
 */

export interface LlmUsageSnapshot {
  /** Prompt tokens as reported by the provider. */
  inputTokens: number;
  /** Completion tokens as reported by the provider. */
  outputTokens: number;
  /** Prompt tokens served from the provider's prompt cache, when reported. */
  cachedTokens?: number;
}

/** A cache hit (gemini prefetch) or a call that burned no tokens. */
export const ZERO_USAGE: LlmUsageSnapshot = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
};

/**
 * Checks if the provided snapshot is identical to the ZERO_USAGE constant.
 * @param snapshot The snapshot to check.
 * @returns True if it matches ZERO_USAGE, false otherwise.
 */
export function isZeroUsage(snapshot: LlmUsageSnapshot): boolean {
  return snapshot.inputTokens === 0 && snapshot.outputTokens === 0 && snapshot.cachedTokens === 0;
}

/** OpenAI-compatible `usage` block (NVIDIA NIM chat completions, Z.AI SDK). */
export function parseOpenAiUsage(
  u?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null
): LlmUsageSnapshot | undefined {
  if (!u || (u.prompt_tokens === undefined && u.completion_tokens === undefined)) {
    return undefined;
  }

  const input = u.prompt_tokens ?? 0;
  const output = u.completion_tokens ?? 0;

  if (input < 0 || output < 0) {
    // Input validation: provider should not report negative tokens.
    // Returning undefined signals failure to parse valid usage.
    return undefined;
  }

  return {
    inputTokens: input,
    outputTokens: output,
    cachedTokens: u.prompt_tokens_details?.cached_tokens ?? undefined,
  };
}

/** Gemini `usageMetadata` block (v1beta generateContent). */
export function parseGeminiUsage(
  u?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  } | null
): LlmUsageSnapshot | undefined {
  if (!u || (u.promptTokenCount === undefined && u.candidatesTokenCount === undefined)) {
    return undefined;
  }

  const input = u.promptTokenCount ?? 0;
  const output = u.candidatesTokenCount ?? 0;

  if (input < 0 || output < 0) {
    // Input validation: provider should not report negative tokens.
    // Returning undefined signals failure to parse valid usage.
    return undefined;
  }

  return {
    inputTokens: input,
    outputTokens: output,
    cachedTokens: u.cachedContentTokenCount ?? undefined,
  };
}

/**
 * Validates if an LlmUsageSnapshot contains non-negative token counts.
 * Returns true if valid, false otherwise.
 */
export function isValidUsageSnapshot(snapshot: LlmUsageSnapshot): boolean {
  return snapshot.inputTokens >= 0 && snapshot.outputTokens >= 0 && (snapshot.cachedTokens === undefined || snapshot.cachedTokens >= 0);
}

/** chars/4 fallback. The meter flags rows built from this as `estimated` —
 *  an estimate must never masquerade as provider-measured usage. */
export function estimateTokens(text: string): number {
  const CHARS_PER_TOKEN_ESTIMATE = 4;
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}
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
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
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
  return {
    inputTokens: u.promptTokenCount ?? 0,
    outputTokens: u.candidatesTokenCount ?? 0,
    cachedTokens: u.cachedContentTokenCount ?? undefined,
  };
}

/** Z.AI SDK usage block. */
export function parseZaiUsage(
  u?: {
    input_tokens?: number;
    output_tokens?: number;
    cached_tokens?: number;
  } | null
): LlmUsageSnapshot | undefined {
  if (!u || (u.input_tokens === undefined && u.output_tokens === undefined)) {
    return undefined;
  }
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cachedTokens: u.cached_tokens ?? undefined,
  };
}

/** chars/4 fallback. The meter flags rows built from this as `estimated` —
 *  an estimate must never masquerade as provider-measured usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
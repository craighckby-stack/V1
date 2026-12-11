/**
 * llm-usage.ts — the meter (operator directive, 2026-12-07).
 *
 * The retro cost audit found LOOP records success/failure for 3,522
 * mutation attempts, 9,423 self-predictions and 392 postmortems — and
 * ZERO usage records for any of it, which is why spend had to be
 * reconstructed from DB row counts after the fact. From now on every
 * llmComplete invocation (and the direct-leg callers in
 * model-independence.ts) lands one LlmUsage row: provider, model,
 * in/out/cached tokens, list-price cost estimate, correlation
 * (taskId / mutationId / artifactPath / purpose) and outcome.
 *
 * Contract: fire-and-forget. Metering must never add latency to the
 * serialized LLM queue and must never become a new failure gate — the
 * same rule the provenance ledger lives by. A metering failure is
 * swallowed, not surfaced.
 *
 * Pricing: GLM-class list rates from the 2026-12-07 retro cost audit —
 * $0.60/M input, $2.20/M output, $0.11/M cached input (audit scenario A).
 * The meter therefore answers "what would this loop cost if it were paid"
 * in exactly the units the audit used, so the historical estimate and the
 * live meter stay comparable. Per-model overrides can be added below when
 * a leg has known distinct list pricing.
 */

import { db } from "@/lib/db";
import {
  estimateTokens,
  type LlmUsageSnapshot,
} from "./usage-snapshot";

const USD_PER_M_INPUT = 0.6;
const USD_PER_M_OUTPUT = 2.2;
const USD_PER_M_CACHED = 0.11;
const M_TO_USD_CONVERSION_FACTOR = 1e6;
const TOP_MODELS_TO_SHOW = 10;
const RECENT_USAGE_LIMIT = 20;
const COST_ROUNDING_FACTOR = 1e6;

/** List-price cost estimate for one call, in USD. */
function computeCostUsd(inputTokens: number, cachedTokens: number, outputTokens: number): number {
  const billableInput = Math.max(0, inputTokens - cachedTokens);
  return (
    (billableInput * USD_PER_M_INPUT + cachedTokens * USD_PER_M_CACHED + outputTokens * USD_PER_M_OUTPUT) / M_TO_USD_CONVERSION_FACTOR
  );
}

export interface LlmUsageRecordInput {
  provider: string;
  /** Model id as served; null when the chain failed before any leg served. */
  model: string | null;
  ok: boolean;
  /** Provider-measured usage. Absent → chars/4 estimate (flagged). */
  usage?: LlmUsageSnapshot;
  /** Char lengths used ONLY for the estimate fallback. */
  inputChars?: number;
  outputChars?: number;
  taskId?: string | null;
  mutationId?: string | null;
  artifactPath?: string | null;
  purpose?: string | null;
  attempts?: number;
  latencyMs?: number;
  errorKind?: string | null;
  fallbackFrom?: string | null;
}

/** Checks if the essential fields for a metering record are present. */
function isUsageRecordValid(input: LlmUsageRecordInput): boolean {
  return !!input.provider;
}

/** Checks if the essential fields for a meaningful metering record are present. */
function isUsageRecordComplete(input: LlmUsageRecordInput): boolean {
  return !!input.provider && (!!input.taskId || !!input.mutationId || !!input.artifactPath || !!input.purpose);
}

/** Helper to determine tokens and estimation status from input. */
function determineTokens(input: LlmUsageRecordInput): { inputTokens: number; outputTokens: number; cachedTokens: number; estimated: boolean } {
  if (input.usage) {
    return {
      inputTokens: input.usage.inputTokens ?? 0,
      outputTokens: input.usage.outputTokens ?? 0,
      cachedTokens: input.usage.cachedTokens ?? 0,
      estimated: false,
    };
  } else if (input.ok) {
    // Provider omitted usage — estimate honestly and flag it. A silent
    // 0 would understate spend exactly the way the pre-meter era did.
    const inputCharsStr = String(input.inputChars ?? "");
    const outputCharsStr = String(input.outputChars ?? "");
    return {
      inputTokens: estimateTokens(inputCharsStr),
      outputTokens: estimateTokens(outputCharsStr),
      cachedTokens: 0,
      estimated: true,
    };
  }
  // ok:false without usage: the call died before tokens were counted
  // (quota gate, network error). Record the event at zero tokens.
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimated: false };
}

/** Persist one metering row. Never throws, never awaits — fire-and-forget. */
export function recordLlmUsage(input: LlmUsageRecordInput): void {
  if (!isUsageRecordValid(input) || !isUsageRecordComplete(input)) {
    // Cannot meter without a provider identifier or correlation context. Silently drop as per contract.
    return;
  }

  try {
    const { inputTokens, outputTokens, cachedTokens, estimated } = determineTokens(input);
    const costUsd = computeCostUsd(inputTokens, cachedTokens, outputTokens);

    void db.llmUsage
      .create({
        data: {
          provider: input.provider,
          model: input.model,
          ok: input.ok,
          inputTokens,
          cachedTokens,
          outputTokens,
          estimated,
          costUsd,
          taskId: input.taskId ?? null,
          mutationId: input.mutationId ?? null,
          artifactPath: input.artifactPath ?? null,
          purpose: input.purpose ?? null,
          attempts: input.attempts ?? 0,
          latencyMs: Math.round(input.latencyMs ?? 0),
          errorKind: input.errorKind ?? null,
          fallbackFrom: input.fallbackFrom ?? null,
        },
      })
      .catch(() => undefined);
  } catch {
    // Metering must never throw into the caller — see contract above.
  }
}

export interface LlmUsageSummary {
  totals: {
    calls: number;
    ok: number;
    failed: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    costUsd: number;
    estimatedCalls: number;
  };
  byProvider: Array<{ provider: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>;
  byModel: Array<{ model: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>;
  byDay: Array<{ day: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>;
  recent: Array<{
    at: string;
    provider: string;
    model: string | null;
    ok: boolean;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    estimated: boolean;
    taskId: string | null;
    purpose: string | null;
    latencyMs: number;
    errorKind: string | null;
  }>;
}

/** Aggregate the meter for dashboards / distiller digests / audits. */
export async function getLlmUsageSummary(): Promise<LlmUsageSummary> {
  const [
    totalsAgg,
    byProvider,
    byModel,
    byDayRaw,
    recent,
    okCount,
    estimatedCount,
  ] = await Promise.all([
    db.llmUsage.aggregate({
      _count: true,
      _sum: { inputTokens: true, cachedTokens: true, outputTokens: true, costUsd: true },
    }),
    db.llmUsage.groupBy({
      by: ["provider"],
      _count: true,
      _sum: { inputTokens: true, outputTokens: true, costUsd: true },
      orderBy: { _count: { provider: "desc" } },
    }),
    db.llmUsage.groupBy({
      by: ["model"],
      where: { model: { not: null } },
      _count: true,
      _sum: { inputTokens: true, outputTokens: true, costUsd: true },
      orderBy: { _count: { model: "desc" } },
      take: TOP_MODELS_TO_SHOW,
    }),
    db.$queryRaw<{ day: string; calls: bigint; input: bigint; output: bigint; cost: number | null }[]>`
      -- Prisma v6 stores SQLite DateTime as INTEGER epoch-MILLISECONDS
      -- (verified: printf('%d') → 1796620402763). date() needs the value
      -- divided to seconds plus the unixepoch modifier; bare date("at")
      -- returns NULL because a 13-digit integer is not a valid timestring.
      SELECT date("at" / 1000, 'unixepoch') AS day, count(*) AS calls,
             COALESCE(sum("inputTokens"), 0) AS input,
             COALESCE(sum("outputTokens"), 0) AS output,
             COALESCE(sum("costUsd"), 0) AS cost
      FROM "LlmUsage" GROUP BY day ORDER BY day DESC LIMIT 14`,
    db.llmUsage.findMany({ orderBy: { at: "desc" }, take: RECENT_USAGE_LIMIT }),
    db.llmUsage.count({ where: { ok: true } }),
    db.llmUsage.count({ where: { estimated: true } }),
  ]);

  const num = (v: unknown): number => (typeof v === "bigint" ? Number(v) : Number(v ?? 0));

  const totalsAggCount = Number(totalsAgg._count ?? 0);
  const totalsAggSum = totalsAgg._sum ?? {};

  return {
    totals: {
      calls: totalsAggCount,
      ok: okCount,
      failed: totalsAggCount - okCount,
      inputTokens: totalsAggSum.inputTokens ?? 0,
      cachedTokens: totalsAggSum.cachedTokens ?? 0,
      outputTokens: totalsAggSum.outputTokens ?? 0,
      costUsd: Math.round((totalsAggSum.costUsd ?? 0) * COST_ROUNDING_FACTOR) / COST_ROUNDING_FACTOR,
      estimatedCalls: estimatedCount,
    },
    byProvider: byProvider.map((r) => ({
      provider: r.provider,
      calls: Number(r._count),
      inputTokens: r._sum?.inputTokens ?? 0,
      outputTokens: r._sum?.outputTokens ?? 0,
      costUsd: Math.round((r._sum?.costUsd ?? 0) * COST_ROUNDING_FACTOR) / COST_ROUNDING_FACTOR,
    })),
    byModel: byModel.map((r) => ({
      model: r.model ?? "(null)",
      calls: Number(r._count),
      inputTokens: r._sum?.inputTokens ?? 0,
      outputTokens: r._sum?.outputTokens ?? 0,
      costUsd: Math.round((r._sum?.costUsd ?? 0) * COST_ROUNDING_FACTOR) / COST_ROUNDING_FACTOR,
    })),
    byDay: byDayRaw.map((r) => ({
      day: String(r.day),
      calls: num(r.calls),
      inputTokens: num(r.input),
      outputTokens: num(r.output),
      costUsd: Math.round(num(r.cost) * COST_ROUNDING_FACTOR) / COST_ROUNDING_FACTOR,
    })),
    recent: recent.map((r) => ({
      at: r.at.toISOString(),
      provider: r.provider,
      model: r.model,
      ok: r.ok,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: Math.round(r.costUsd * COST_ROUNDING_FACTOR) / COST_ROUNDING_FACTOR,
      estimated: r.estimated,
      taskId: r.taskId,
      purpose: r.purpose,
      latencyMs: r.latencyMs,
      errorKind: r.errorKind,
    })),
  };
}
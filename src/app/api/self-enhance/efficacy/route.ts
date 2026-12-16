import { NextResponse } from "next/server";
import { computeEfficacyTelemetry } from "@/lib/pipeline/autonomous/efficacy-telemetry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/self-enhance/efficacy — the Learning Efficacy Milestone's
 * baseline (Phase 0). One read-only view answering the operator's
 * three questions from tables the loop already writes:
 *
 *   1. lessonSplit   — pass rate of attempts WITH injected lessons vs
 *                      WITHOUT (observational ablation; the caveat is
 *                      part of the payload, not a footnote).
 *   2. repeatFailure — gate failures on files that had already failed
 *                      inside the corpus window (scar available, failure
 *                      repeated anyway) + per-failureType repeat rates.
 *   3. survival      — adoptions matured ≥7d whose file later returned
 *                      to their pre-adoption sha (rollback detected via
 *                      the corpus sha chain), with survival rate and
 *                      median days-to-rollback.
 *
 * Plus the lesson-population health block (active/pruned/revoked,
 * outcome help rate, median active score — WHY the arms look the way
 * they do) and the existing pass-rate trend as context.
 *
 * Pure DB read, no LLM calls, no writes. Corpus/table unreadable →
 * { ok: false } with 200 (same honesty rule as pass-rate-trend).
 */
export async function GET() {
  try {
    const t = await computeEfficacyTelemetry();
    if (!t) {
      return NextResponse.json(
        { ok: false, reason: "Efficacy tables unreadable (corpus client not initialized?) — efficacy unknown." },
        { status: 200 }
      );
    }
    return NextResponse.json({ ok: true, ...t });
  } catch (err) {
    // audit 2026-12-10 convention: full detail server-side, fixed message
    // to the client.
    const error = err instanceof Error ? err.message : "Unknown error";
    console.error("[api/self-enhance/efficacy] Failed to compute efficacy telemetry:", error, err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}

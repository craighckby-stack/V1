import { NextResponse } from "next/server";
import { getFailureGeneralization } from "@/lib/pipeline/autonomous/mutation-corpus";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/self-enhance/failure-generalization
 *
 * The Section-14 cross-module view: does the same failure TYPE recur
 * across DIFFERENT files? The per-file rejected-transforms block and the
 * pass-rate trend answer "what keeps failing HERE" and "is the pass rate
 * moving" — neither can say whether a failure is SYSTEMIC (the mutation
 * process makes the same class of mistake everywhere it touches, e.g.
 * COMPILE_ERROR across dozens of files → distill a GENERAL lesson) or
 * FILE-LOCAL (one chronic hotspot the loop keeps breaking → file-scoped
 * lesson / saturation demotion).
 *
 * Returns the full FailureGeneralization:
 *   - types            — per failureType: failures, distinctFiles, spread
 *                        (distinctFiles/failures), systemic flag
 *                        (distinctFiles >= 6)
 *   - systemicCount    — how many types cleared the systemic bar
 *   - affectedFiles    — distinct files with >= 1 gate failure
 *   - chronicHotspots  — top files by REPEATED gate failures
 *   - trend            — widening | narrowing | flat | insufficient
 *                        (dominant type's per-failure file-spread,
 *                        chronological halves, ±10pp bar)
 *
 * Denominator honesty: only the five gate-rejection outcomes count
 * (genuine content rejections). llm-unavailable / deferred / no-change /
 * error rows are excluded — a quota drought must not read as a failure.
 *
 * Pure DB read, no LLM calls. Corpus unreadable → { ok: false } with
 * 200 (the UI renders "UNREADABLE", same honesty rule as every vital).
 */
export async function GET() {
  try {
    const gen = await getFailureGeneralization();
    
    // Input validation: Ensure the result is a valid object before spreading
    if (typeof gen !== 'object' || gen === null) {
        console.error("[api/self-enhance/failure-generalization] getFailureGeneralization returned non-object or null.");
        // Adhering to "Corpus unreadable -> { ok: false } with 200" rule.
        return NextResponse.json(
          { ok: false, error: "Internal system error: Mutation corpus data is malformed." },
          { status: 200 }
        );
    }

    return NextResponse.json({ ok: true, ...gen });
  } catch (err) {
    // Handle unexpected runtime errors during retrieval.
    const error = err instanceof Error ? err : new Error("Unknown error during failure generalization retrieval");
    console.error(`[api/self-enhance/failure-generalization] Failed to retrieve failure generalization: ${error.message}`);
    
    // Return 200 with { ok: false } for corpus retrieval failure, matching the documented "Corpus unreadable" behavior.
    return NextResponse.json(
      { ok: false, error: "Internal system error: Could not retrieve failure generalization from the mutation corpus. Please check server logs for specific details." },
      { status: 200 }
    );
  }
}
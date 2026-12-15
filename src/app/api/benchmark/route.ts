import { NextResponse } from "next/server";
import { buildBenchmarkReport } from "@/lib/pipeline/autonomous/benchmark";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const INTERNAL_SERVER_ERROR_STATUS = 500;

/**
 * GET /api/benchmark
 *
 * The #1 gap from the 10/10 list: does the complexity earn its keep?
 * A retrospective A/B over the mutation corpus — no extra LLM calls,
 * uses the data the loop already generates. Three natural experiments:
 *   1. Lessons injected (per-attempt, from lessonIdsInjected)
 *   2. Provenance digest (before/after the provenance commit)
 *   3. Active postmortem (confounded — flagged in the response)
 *
 * Read-only. Fail-soft: returns { error } on any failure. The
 * `benchmark` console command renders this for the operator.
 */
export async function GET() {
  try {
    const report = await buildBenchmarkReport();
    if (report == null) { // Handles both null and undefined more idiomatically; excludes empty objects
      // Explicitly 503 if the report generation logic returns null/undefined, indicating data unavailability.
      return NextResponse.json(
        { error: "benchmark unavailable: corpus read failed or report generation returned no data" },
        { status: 503 },
      );
    }
    return NextResponse.json(report);
  } catch (error) {
    // Handle unexpected errors during report generation with context.
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Error generating benchmark report:", errorMessage);
    return NextResponse.json(
      { error: "internal server error while generating benchmark report. Check server logs for details." },
      { status: INTERNAL_SERVER_ERROR_STATUS },
    );
  }
}
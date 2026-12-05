import { NextResponse } from "next/server";
import { buildBenchmarkReport } from "@/lib/pipeline/autonomous/benchmark";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
    if (report == null) { // Handles both null and undefined
      // Explicitly 503 if the report generation logic returns null/undefined, indicating data unavailability.
      return NextResponse.json(
        { error: "benchmark unavailable: corpus read failed or report generation returned no data" },
        { status: 503 },
      );
    }
    return NextResponse.json(report);
  } catch (error) {
    // Handle unexpected errors during report generation with context.
    // Ensure error is logged with context, and return a more specific, yet safe, error to the client.
    console.error("Error generating benchmark report:", error instanceof Error ? error.message : String(error));
    return NextResponse.json(
      { error: "internal server error while generating benchmark report. Check server logs for details." },
      { status: 500 },
    );
  }
}
import { NextResponse } from "next/server";
import { evaluateDueProphecies } from "@/lib/pipeline/oracle/prophecy-evaluator";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/oracle/evaluate
 *
 * Trigger the Oracle's Evaluator to judge all due prophecies — pending
 * prophecies whose evaluateBy deadline has passed. The evaluator
 * gathers the evidence window for each (git log, postmortems, cycles
 * since the prophecy was made) and asks the LLM to render a verdict
 * (fulfilled | failed | retired) against the prophecy's own
 * falsifiability criterion.
 *
 * No body needed. Returns per-prophecy outcomes:
 *   {
 *     ok: true,
 *     judged: Array<{ id, claim, verdict }>,
 *     skipped: Array<{ id, claim, reason, error }>
 *   }
 *
 * "skipped" is NOT a system failure — it's the evaluator surfacing
 * prophecies it couldn't judge (LLM unavailable, unparseable response,
 * DB error). The prophecy stays pending and will be retried on the
 * next evaluation pass. The UI surfaces skipped so the operator can
 * see whether evaluations are actually happening.
 *
 * This route is the manual trigger. The eventual background wiring
 * (run evaluator every N minutes alongside the self-enhance loop) is
 * a separate concern — this endpoint just exposes the action.
 */
export async function POST(request: Request) {
  // Ensure only POST requests are allowed
  if (request.method !== "POST") {
    return new NextResponse("Method Not Allowed", { status: 405 });
  }

  try {
    const result = await evaluateDueProphecies();

    if (!result || !Array.isArray(result.judged) || !Array.isArray(result.skipped)) {
      throw new Error("evaluateDueProphecies returned an invalid structure: missing 'judged' or 'skipped' array.");
    }

    const { judged, skipped } = result;

    return NextResponse.json({
      ok: true,
      judged,
      skipped,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    // Log the full error object for better debugging context.
    console.error("[api/oracle/evaluate] Evaluation failed:", errorMessage, err);
    
    const internalError = err instanceof Error ? { name: err.name, message: err.message } : { message: errorMessage };

    // Return a consistent structure on failure, including error context for debugging.
    return NextResponse.json(
      { 
        ok: false, 
        error: `Prophecy evaluation failed: ${errorMessage}. Check server logs for full details.`, 
        judged: [], 
        skipped: [],
        internalError: internalError
      },
      { status: 500 },
    );
  }
}
import { NextResponse } from "next/server";
import { autonomousLoopRuntime, AutonomousCycleSummary } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/autonomous/recent-cycles
 * Returns the most recent autonomous cycle summaries (newest first).
 */
export async function GET() {
  try {
    const state = autonomousLoopRuntime.getState();
    if (!state || !state.recentCycles) {
      return NextResponse.json(
        { error: "state or recent cycles data is unavailable" },
        { status: 503 } // Service Unavailable if data source is incomplete
      );
    }
    const cycles: AutonomousCycleSummary[] = state.recentCycles;
    return NextResponse.json({ cycles });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/autonomous/recent-cycles]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
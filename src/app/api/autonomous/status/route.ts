import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/autonomous/status
 * Returns the full LoopState of the autonomous self-enhancement loop.
 */
export async function GET() {
  try {
    const state: LoopState = autonomousLoopRuntime.getState();
    return NextResponse.json(state);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/autonomous/status] Failed to retrieve loop state:", err);
    return NextResponse.json(
      { error: "internal error: failed to retrieve autonomous loop state" },
      { status: 500 }
    );
  }
}
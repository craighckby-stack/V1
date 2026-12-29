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
    // Ensure err is logged with context, and return a more specific error to the client if possible,
    // while keeping the internal error message vague for security.
    console.error("[api/autonomous/status] Failed to retrieve loop state. Check loop runtime initialization:", err);
    return NextResponse.json(
      { error: "failed to retrieve autonomous loop state due to internal runtime error" },
      { status: 500 }
    );
  }
}
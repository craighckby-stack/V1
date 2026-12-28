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
    // Extract a safe message for logging; keep client error generic for security.
    const message = err instanceof Error ? err.message : "unknown error";
    console.error("[api/autonomous/status] Failed to retrieve loop state:", message);
    return NextResponse.json(
      { error: "failed to retrieve autonomous loop state due to internal runtime error" },
      { status: 500 }
    );
  }
}
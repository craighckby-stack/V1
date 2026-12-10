import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/autonomous/stop
 * Disables the autonomous loop and clears any pending timer.
 */
export async function POST() {
  try {
    const state: LoopState = autonomousLoopRuntime.stop();
    if (!state) {
      // This handles cases where stop() might return null/undefined unexpectedly
      return NextResponse.json(
        { error: "failed to retrieve valid loop state after stopping" },
        { status: 500 }
      );
    }
    return NextResponse.json(state);
  } catch (err) {
    if (err instanceof Error) {
      console.error("[api/autonomous/stop]", err.message, err.stack);
    } else {
      console.error("[api/autonomous/stop] Unknown error occurred:", err);
    }
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
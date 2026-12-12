import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/autonomous/stop
 * Disables the autonomous loop and clears any pending timer.
 */
export async function POST() {
  if (!autonomousLoopRuntime) {
    return NextResponse.json(
      { error: "Autonomous loop runtime is not initialized. Cannot stop." },
      { status: 503 }
    );
  }
  try {
    const state: LoopState = autonomousLoopRuntime.stop();
    return NextResponse.json(state);
  } catch (err) {
    if (err instanceof Error) {
      console.error("[api/autonomous/stop] Error stopping loop:", err.message, err.stack);
      return NextResponse.json(
        { error: `Failed to stop autonomous loop: ${err.message}` },
        { status: 500 }
      );
    } else {
      console.error("[api/autonomous/stop] Unknown error occurred:", err);
      return NextResponse.json(
        { error: "Internal server error: An unknown error occurred during loop stop." },
        { status: 500 }
      );
    }
  }
}
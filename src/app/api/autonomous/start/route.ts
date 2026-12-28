import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/autonomous/start
 * Enables the autonomous loop and arms the scheduler.
 */
export async function POST() {
  if (!autonomousLoopRuntime) {
    return NextResponse.json(
      { error: "autonomous loop runtime is not initialized" },
      { status: 503 } // Service Unavailable if dependency isn't ready
    );
  }

  try {
    const state: LoopState | undefined = autonomousLoopRuntime.start();
    if (!state) {
      return NextResponse.json(
        { error: "autonomous loop failed to initialize state" },
        { status: 500 }
      );
    }
    return NextResponse.json(state);
  } catch (err) {
    const error = err instanceof Error ? err : new Error("Unknown error during autonomous loop start");
    const errorMessage = error.message && !error.message.includes("Unknown error")
      ? `operation failed: ${error.message}`
      : "internal error — see server log";
    
    console.error("[api/autonomous/start] error:", error);
    if (!(err instanceof Error)) {
      console.error("[api/autonomous/start] non‑Error thrown:", err);
    }
    
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    );
  }
}
import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/autonomous/start
 * Enables the autonomous loop and arms the scheduler.
 */
export async function POST() {
  try {
    const state: LoopState | undefined = autonomousLoopRuntime.start();
    if (!state) {
      // Handle case where start() returns null/undefined without throwing
      return NextResponse.json(
        { error: "autonomous loop failed to initialize state" },
        { status: 500 }
      );
    }
    return NextResponse.json(state);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    let error: Error;
    if (err instanceof Error) {
      error = err;
    } else {
      error = new Error("Unknown error during autonomous loop start");
    }
    console.error("[api/autonomous/start] Failed to start autonomous loop:", error);
    return NextResponse.json(
      { error: "internal error: failed to start autonomous loop. Check server logs for details." },
      { status: 500 }
    );
  }
}
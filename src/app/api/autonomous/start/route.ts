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
      // Handle case where start() returns null/undefined without throwing
      return NextResponse.json(
        { error: "autonomous loop failed to initialize state" },
        { status: 500 }
      );
    }
    return NextResponse.json(state);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    let errorMessage = "internal error — see server log";
    let error: Error;

    if (err instanceof Error) {
      error = err;
      // Provide more context in the client response if the error message is descriptive
      if (error.message && !error.message.includes("Unknown error")) {
        errorMessage = `operation failed: ${error.message}`;
      }
    } else {
      // Ensure 'error' is always a valid Error object for logging consistency
      error = new Error("Unknown error during autonomous loop start");
      // Log the original non‑Error value for better diagnostics
      console.error("[api/autonomous/start] non‑Error thrown:", err);
      errorMessage = "internal error — see server log";
    }
    
    // Log detailed error information including stack trace when available
    console.error("[api/autonomous/start] error:", error);
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    );
  }
}
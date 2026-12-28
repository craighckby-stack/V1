import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

/**
 * Utility to create JSON responses.
 */
function jsonResponse<T>(data: T, init?: ResponseInit): NextResponse<T> {
  return NextResponse.json(data, init);
}

/**
 * Helper that validates the autonomous loop runtime and stops it,
 * returning the resulting state.
 */
function stopRuntime(): LoopState {
  if (!autonomousLoopRuntime) {
    throw new Error("Autonomous loop runtime is not initialized");
  }
  console.log("[api/autonomous/stop] Stopping autonomous loop runtime");
  return autonomousLoopRuntime.stop();
}

/**
 * Centralized error handling: maps errors to HTTP status codes and logs consistently.
 */
function handleError(err: unknown): NextResponse<{ error: string }> {
  if (err instanceof Error) {
    console.error("[api/autonomous/stop] Error stopping loop:", err.message, err.stack);
    return jsonResponse({ error: err.message }, { status: 500 });
  }
  console.error("[api/autonomous/stop] Unknown error occurred:", err);
  return jsonResponse(
    { error: "Internal server error: An unknown error occurred during loop stop." },
    { status: 500 }
  );
}

/**
 * POST /api/autonomous/stop
 * Disables the autonomous loop and clears any pending timer.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(): Promise<NextResponse<LoopState | { error: string }>> {
  if (!autonomousLoopRuntime) {
    return jsonResponse(
      { error: "Autonomous loop runtime is not initialized. Cannot stop." },
      { status: 503 }
    );
  }
  try {
    const state = stopRuntime();
    return jsonResponse(state);
  } catch (err) {
    return handleError(err);
  }
}
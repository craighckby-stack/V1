import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/autonomous/start
 * Enables the autonomous loop and arms the scheduler.
 */
export async function POST(): Promise<NextResponse> {
  if (!autonomousLoopRuntime) {
    return NextResponse.json(
      { error: "autonomous loop runtime is not initialized" },
      { status: 503 }
    );
  }

  try {
    const state = autonomousLoopRuntime.start() as LoopState;
    return NextResponse.json(state);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    handleError(error);
  } finally {
    // Placeholder for future resource cleanup.
  }
}

/**
 * Centralised error handling: logs the full error and returns a user‑friendly JSON response.
 */
function handleError(error: Error): NextResponse {
  console.error("[api/autonomous/start]", error);

  const userMessage = error.message.includes("Unknown error")
    ? "internal error — see server log"
    : `operation failed: ${error.message}`;

  return NextResponse.json({ error: userMessage }, { status: 500 });
}
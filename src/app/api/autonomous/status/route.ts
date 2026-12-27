import { NextResponse } from "next/server";
import { autonomousLoopRuntime, LoopState } from "@/lib/pipeline/autonomous/loop-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/autonomous/status
 * Returns the full LoopState of the autonomous self-enhancement loop.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const state: LoopState = autonomousLoopRuntime.getState();
    return jsonResponse(200, state);
  } catch (err: Error) {
    return handleError(err);
  }
}

// jsonResponse utility to create a NextResponse with JSON body
const jsonResponse = (status: number, body: any): NextResponse => {
  return NextResponse.json(body, { status });
};

// handleError helper logs details and returns a standardized error payload
const handleError = (err: Error): NextResponse => {
  console.error("[api/autonomous/status] Failed to retrieve loop state:", err);
  return NextResponse.json(
    { error: "failed to retrieve autonomous loop state due to internal runtime error" },
    { status: 500 }
  );
};
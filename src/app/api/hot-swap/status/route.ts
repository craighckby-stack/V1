import { NextResponse } from "next/server";
import { getSwapHistory, getSwapCount, runningPipelineFingerprint } from "@/lib/pipeline/core/hot-swap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    // All three operations are independent and can run in parallel for reduced latency.
    const [swapCount, runningFingerprint, history] = await Promise.all([
      getSwapCount(),
      runningPipelineFingerprint(),
      getSwapHistory(),
    ]);

    return NextResponse.json({
      ok: true,
      swapCount,
      runningFingerprint,
      history,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    const errorMessage = err instanceof Error ? err.message : "Unknown error occurred during status retrieval.";
    // Log the full error object for better debugging context, not just the message.
    console.error("[api/hot-swap/status] Failed to retrieve hot-swap status:", err);
    return NextResponse.json(
      { ok: false, error: `Failed to retrieve status: ${errorMessage}` },
      { status: 500 }
    );
  }
}
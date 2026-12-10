import { NextResponse } from "next/server";
import { getSwapHistory, getSwapCount, runningPipelineFingerprint } from "@/lib/pipeline/core/hot-swap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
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
    console.error("[api/hot-swap/status] Failed to retrieve hot-swap status:", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
import { NextResponse } from "next/server";
import { getSwapHistory, getSwapCount, runningPipelineFingerprint } from "@/lib/pipeline/core/hot-swap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/hot-swap/status
 *
 * Returns the hot-swap subsystem's state: how many swaps have happened
 * since process start, the running pipeline's fingerprint (a hash of
 * the loaded module set), and the ring buffer of recent swap results.
 * The UI polls this to show "HOT-SWAP: N swaps" in the header. See
 * docs/HOT-SWAP.md.
 */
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
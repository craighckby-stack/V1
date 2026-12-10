import { NextResponse } from "next/server";
import { getSafeModeState, getConsecutiveAuthFailures, isSafeMode } from "@/lib/pipeline/core/duress";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/duress/status
 *
 * Returns the current safe-mode state (raised by the duress purge OR the
 * red-team suite) plus the consecutive-push-auth-failure counter (the
 * anomaly signal that auto-triggers the purge). The autonomous loop
 * reads `isSafeMode()` in-process every cycle; this route is for the UI
 * and for external monitoring. See docs/CONCEPTS-GRAFTED.md GRAFT 2.
 */
export async function GET() {
  const runtimeFlag = isSafeMode();
  try {
    const [state, failures] = await Promise.all([
      getSafeModeState(),
      getConsecutiveAuthFailures(),
    ]);

    return NextResponse.json({
      ok: true,
      safeMode: {
        active: state.active,
        setBy: state.setBy,
        reason: state.reason,
        setAt: state.setAt,
      },
      consecutiveAuthFailures: failures,
      authFailureThreshold: 5,
      runtimeFlag: runtimeFlag,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    // Ensure err is logged with context, even if it's not a standard Error object.
    console.error("[api/duress/status] Failed to retrieve duress status:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { ok: false, error: "Could not retrieve duress status due to a server error. Check server logs for details." },
      { status: 500 }
    );
  }
}
import { NextResponse } from "next/server";
import { getSafeModeState, getConsecutiveAuthFailures } from "@/lib/pipeline/core/duress";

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
  try {
    const [state, failures] = await Promise.all([
      getSafeModeState(),
      getConsecutiveAuthFailures(),
    ]);

    if (!state) {
      // Handle case where state retrieval succeeds but returns null/undefined,
      // which would cause issues when accessing state.active below.
      return NextResponse.json(
        { ok: false, error: "Duress state could not be retrieved or is undefined." },
        { status: 503 } // Service Unavailable, as core state is missing
      );
    }

    return NextResponse.json({
      ok: true,
      safeMode: {
        active: state.active || false, // Ensure active is explicitly boolean/defined
        setBy: state.setBy,
        reason: state.reason,
        setAt: state.setAt,
      },
      consecutiveAuthFailures: failures,
      authFailureThreshold: 5,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    // Ensure err is logged with context, including stack trace if available.
    const errorMessage = err instanceof Error ? err.message : String(err);
    const stackTrace = err instanceof Error ? err.stack : 'No stack trace available';
    console.error(`[api/duress/status] Failed to retrieve duress status. Error: ${errorMessage}\nStack: ${stackTrace}`);
    
    return NextResponse.json(
      { ok: false, error: "Could not retrieve duress status due to a server error. Check server logs for details." },
      { status: 500 }
    );
  }
}
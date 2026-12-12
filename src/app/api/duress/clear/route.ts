import { NextResponse } from "next/server";
import { clearSafeMode } from "@/lib/pipeline/core/duress";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/duress/clear
 *
 * Clear the safe-mode flag (operator action). After a duress purge OR a
 * red-team failure raised safe-mode, the autonomous loop refuses to run
 * until this is called. The operator should verify the situation (PAT
 * reconfigured, red-team bypass investigated) BEFORE clearing — clearing
 * is the operator asserting "it's safe to resume".
 *
 * Body (optional):
 *   { by?: string }  — who cleared it (defaults to "operator").
 */
export async function POST(req: Request) {
  let by = "operator";

  try {
    const body = await req.json();

    if (
      typeof body === 'object' &&
      body !== null &&
      'by' in body &&
      typeof body.by === "string" &&
      body.by.trim().length > 0
    ) {
      // Only trim and slice if it's a valid string input
      by = body.by.trim().slice(0, 60);
    }
  } catch (e) {
    // If JSON parsing fails, return a 400 error as input is invalid.
    const errorMessage = e instanceof Error ? e.message : String(e);
    console.error("[api/duress/clear] Failed to parse request body. Returning 400.", errorMessage);
    return NextResponse.json(
      { ok: false, error: "Invalid JSON format in request body." },
      { status: 400 }
    );
  }

  try {
    const result = await clearSafeMode(by);
    return NextResponse.json({ ok: true, cleared: result.cleared });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/duress/clear] Failed to clear safe mode:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to clear safe mode. The underlying duress protocol error requires server log inspection for details." },
      { status: 500 }
    );
  }
}
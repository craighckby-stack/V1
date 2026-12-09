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
  let body: { by?: string } | null = null;

  try {
    body = await req.json();
    if (body && typeof body.by === "string" && body.by.trim()) {
      by = body.by.trim().slice(0, 60);
    }
  } catch (e) {
    // If JSON parsing fails, we proceed with default 'operator' and log the input error,
    // but do not treat it as a fatal server error unless clearSafeMode fails.
    console.warn("[api/duress/clear] Failed to parse request body:", e instanceof Error ? e.message : String(e));
  }

  try {
    const result = await clearSafeMode(by);
    return NextResponse.json({ ok: true, cleared: result.cleared });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/duress/clear] Failed to clear safe mode:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to clear safe mode. Check server logs for details on the underlying duress protocol error." },
      { status: 500 }
    );
  }
}
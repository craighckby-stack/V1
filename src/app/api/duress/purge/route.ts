import { NextResponse } from "next/server";
import { duressPurgePat } from "@/lib/pipeline/core/duress";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/duress/purge
 *
 * Manually trigger the duress/purge protocol. This is the operator's
 * panic button — it runs the full PKM §3 sequence (KEYS → CACHE →
 * SAFE-MODE → READ-BACK → HALT), purging the PAT from all three
 * persistence tiers and raising safe-mode so the autonomous loop halts
 * until cleared. See docs/CONCEPTS-GRAFTED.md GRAFT 2.
 *
 * Body (optional):
 *   { reason?: string }  — why the operator triggered the purge.
 *                         Defaults to "manual operator trigger".
 */
export async function POST(req: Request) {
  const reason = await parseReasonFromRequest(req);
  if (reason instanceof NextResponse) {
    return reason;
  }

  try {
    const result = await duressPurgePat({ reason, setBy: "operator" });
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    // Audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/duress/purge] Duress purge failed:", err);
    return NextResponse.json(
      { ok: false, error: "Duress purge failed due to an internal system error. Check server logs for details." },
      { status: 500 }
    );
  }
}

async function parseReasonFromRequest(req: Request): Promise<string | NextResponse> {
  const defaultReason = "manual operator trigger";
  
  try {
    const body = await req.json();
    if (body?.reason && typeof body.reason === "string" && body.reason.trim()) {
      return body.reason.trim().slice(0, 300);
    }
    return defaultReason;
  } catch (error) {
    // If JSON parsing fails, return a 400 error as input validation failed.
    console.error("[api/duress/purge] Failed to parse request body:", error);
    return NextResponse.json(
      { ok: false, error: "Invalid JSON format in request body." },
      { status: 400 }
    );
  }
}
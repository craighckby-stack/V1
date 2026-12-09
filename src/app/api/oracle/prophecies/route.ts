import { NextResponse } from "next/server";
import { listRecentProphecies } from "@/lib/pipeline/oracle/prophecy-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/oracle/prophecies
 *
 * Returns the system's recent prophecies, newest first. Each row
 * includes all public fields — there are no secret fields on Prophecy
 * (claims are public; the calibration metric depends on transparency).
 *
 * Query params:
 *   limit — max rows to return (default 50, capped at 200)
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const limitParam = url.searchParams.get("limit");
  let limit = 50;

  if (limitParam) {
    const parsed = Number(limitParam);
    // Input validation: Ensure parsed is a finite, positive number
    if (Number.isFinite(parsed) && parsed > 0) {
      limit = Math.min(200, Math.round(parsed));
    } else {
      // Log invalid input but proceed with default limit to prevent crash
      console.warn("[api/oracle/prophecies] Invalid limit parameter provided:", limitParam);
    }
  }

  try {
    const prophecies = await listRecentProphecies(limit);
    return NextResponse.json({ ok: true, prophecies });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    // Ensure err is logged with context, even if it's not a standard Error object
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[api/oracle/prophecies] Failed to fetch prophecies with limit ${limit}:`, errorMessage);
    
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 },
    );
  }
}
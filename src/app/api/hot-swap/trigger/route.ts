import { NextResponse } from "next/server";
import { hotSwapPipeline } from "@/lib/pipeline/core/hot-swap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// A swap re-imports the pipeline subtree; give it headroom above the
// Next.js compile + require time.
export const maxDuration = 60;

/**
 * POST /api/hot-swap/trigger
 *
 * Manually trigger a pipeline hot-swap. The same swap the autonomous
 * loop fires automatically after each verified enhancement, exposed as
 * a route so the operator can force a swap (e.g. after editing a
 * pipeline file by hand). See docs/HOT-SWAP.md.
 *
 * Body (optional):
 *   { reason?: string, dryRun?: boolean }
 */
export async function POST(req: Request) {
  let reason = "manual operator trigger";
  let dryRun = false;

  try {
    const body = await req.json();
    if (typeof body === 'object' && body !== null) {
      if (typeof body.reason === "string" && body.reason.trim()) {
        reason = body.reason.trim().slice(0, 200);
      }
      if (typeof body.dryRun === "boolean") dryRun = body.dryRun;
    }
  } catch (e) {
    // Log specific JSON parsing error with request context. If parsing fails,
    // we must reject the request or proceed with defaults while logging the failure.
    console.error(`[api/hot-swap/trigger] Failed to parse request body for manual trigger. Error: ${e instanceof Error ? e.message : String(e)}`);
    // If parsing fails, we proceed with defaults but the client should know the input was bad.
    // We rely on the subsequent pipeline call to handle execution, but logging the input failure is key.
  }

  try {
    const result = await hotSwapPipeline({ reason, dryRun });
    return NextResponse.json({ ok: result.ok, result });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/hot-swap/trigger] Pipeline execution failed:", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
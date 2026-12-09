/**
 * GET /api/self-enhance/usage — the meter's read side (operator, 2026-12-07).
 *
 * The retro cost audit reconstructed LOOP's spend from DB row counts
 * because the system never recorded it. It now does (LlmUsage, one row
 * per LLM call) — this route is how the loop tells its own cost from
 * here on: grand totals, per-provider and per-model breakdowns, daily
 * burn and the 20 most recent calls. Read-only; the mutation gate does
 * not apply to GET.
 */

import { NextResponse } from "next/server";
import { getLlmUsageSummary } from "@/lib/pipeline/llm/llm-usage";

// audit 2026-12-09: sibling consistency — this was the only route in the
// tree without dynamic/runtime exports, silently relying on Next's
// GET-is-uncached default (its own no-store header shows the author cared
// about freshness). Match every sibling so a future caching-behavior change
// or a copy-paste of this file can't regress it.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    const summary = await getLlmUsageSummary();
    return NextResponse.json(summary, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "An unknown error occurred during usage summary retrieval.";
    // Return a specific error structure with context for better client handling
    return NextResponse.json({ error: `Failed to retrieve LLM usage summary. Check database connectivity or usage service health. Details: ${message}` }, { status: 500 });
  }
}
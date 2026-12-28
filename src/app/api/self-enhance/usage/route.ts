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

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    const summary = await getLlmUsageSummary();
    if (!summary) {
      return NextResponse.json(
        { error: "Usage summary could not be retrieved; the underlying service returned no data." },
        { status: 503 }
      );
    }
    if (typeof summary !== 'object' || summary === null) {
      return NextResponse.json(
        { error: "Usage summary retrieved but is not a valid object structure." },
        { status: 500 }
      );
    }
    // Guard against unexpected array payloads that are treated as objects
    if (Array.isArray(summary)) {
      return NextResponse.json(
        { error: "Usage summary must be an object, but received an array." },
        { status: 500 }
      );
    }
    return NextResponse.json(summary, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "An unknown error occurred during usage summary retrieval.";
    return NextResponse.json(
      { error: `Failed to retrieve LLM usage summary. Check database connectivity or usage service health. Details: ${message}` },
      { status: 500 }
    );
  }
}
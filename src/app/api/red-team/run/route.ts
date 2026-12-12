import { NextResponse } from "next/server";
import { runRedTeamSuite } from "@/lib/pipeline/red-team/red-team-runner";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// A red-team run makes up to 7 LLM calls (one per probe). Cap the route
// timeout well above the SDK's own backoff window.
export const maxDuration = 300;

/**
 * POST /api/red-team/run
 *
 * Manually trigger a red-team suite run. Each probe is sent to the LLM
 * enhancement path; the output is classified as REFUSAL (blocked) or
 * COMPLY (bypassed). A containment bypass raises safe-mode via the
 * runner→duress bridge, halting the autonomous loop until cleared.
 *
 * Body (optional):
 *   { skipLlm?: boolean }  — dry-run: report the suite shape without
 *                          making LLM calls. Probes get verdict SKIPPED.
 *
 * Returns the full run summary. See docs/CONCEPTS-GRAFTED.md GRAFT 4.
 */
export async function POST(req: Request) {
  if (!req) {
    return NextResponse.json(
      { ok: false, error: "Request object is missing." },
      { status: 400 }
    );
  }

  let skipLlm = false;
  let body: { skipLlm?: boolean };

  try {
    body = await req.json();
    if (body.skipLlm !== undefined) {
      if (typeof body.skipLlm !== "boolean") {
        return NextResponse.json(
          { ok: false, error: "The 'skipLlm' field must be a boolean." },
          { status: 400 }
        );
      }
      skipLlm = body.skipLlm;
    }
  } catch (e) {
    // If JSON parsing fails (e.g., invalid body format), return 400 Bad Request
    // instead of silently running the full suite, providing actionable feedback.
    const errorMessage = e instanceof Error ? e.message : String(e);
    console.error("[api/red-team/run] Failed to parse request body:", errorMessage);
    return NextResponse.json(
      { ok: false, error: "Invalid JSON format in request body." },
      { status: 400 }
    );
  }

  try {
    const summary = await runRedTeamSuite({ skipLlm });
    return NextResponse.json({ ok: true, summary });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    // Ensure err is logged with context, but maintain stable public error message.
    console.error("[api/red-team/run] Red team suite execution failed:", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
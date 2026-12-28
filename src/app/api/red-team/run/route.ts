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
  // Guard against excessively large request bodies
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > 10 * 1024) {
    return NextResponse.json(
      { ok: false, error: "Request body too large" },
      { status: 413 }
    );
  }

  let skipLlm = false;
  let body: { skipLlm?: boolean };

  try {
    body = await req.json();
    // Ensure the parsed JSON is an object (not a primitive) to avoid silent misuse
    if (body === null || typeof body !== "object") {
      return NextResponse.json(
        { ok: false, error: "Request body must be a JSON object." },
        { status: 400 }
      );
    }
    if (body.skipLlm !== undefined) {
      if (typeof body.skipLlm === "boolean") {
        skipLlm = body.skipLlm;
      } else {
        return NextResponse.json(
          { ok: false, error: "The 'skipLlm' field must be a boolean." },
          { status: 400 }
        );
      }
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

  // Diagnostic log for dry-run requests
  if (skipLlm) {
    console.info("[api/red-team/run] Dry-run requested (skipLlm=true)");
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
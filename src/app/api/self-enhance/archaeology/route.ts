import { NextResponse } from "next/server";
import { runArchaeology, readArchaeologyReport } from "@/lib/pipeline/autonomous/archaeology";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Archaeology — deterministic git-history mining (CAE port).
 *
 * The loop's memory (Lesson/MutationCorpus) only accumulates from
 * RUNTIME failures. This endpoint mines the repo's own git history —
 * the pre-loop human era — with the proven 3-path detector
 * (revert / self-fail / fix-pair), seeding cross-file failure themes
 * as Lesson rows (sourceType "archaeology") and writing a per-file
 * fragility/stability report to postmortems/archaeology-report.json.
 *
 * Deterministic end to end: zero LLM calls, safe to run while the LLM
 * gate is 429-blocked (arguably the best time — quota that can't be
 * spent on mutations costs nothing to spend on memory).
 *
 *   GET                → { report | null }
 *   POST { force? }    → { ok, report }
 *
 * Lives under /api/self-enhance/ on purpose: that subtree is in
 * PROTECTED_PREFIXES, so the loop can never rewrite the endpoint that
 * feeds its own long-term memory.
 */

export async function GET() {
  try {
    return NextResponse.json({ report: readArchaeologyReport() });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/archaeology:GET] Error reading report:", err);
    return NextResponse.json({ report: null, error: "internal error — see server log" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let force = false;
  let body: { force?: boolean } | null = null;

  try {
    body = await req.json();
  } catch (e) {
    // If JSON parsing fails (e.g., empty body or invalid JSON), treat as no force specified.
    console.warn("[api/self-enhance/archaeology:POST] Failed to parse request body, defaulting force=false.", e);
    // body remains null or undefined if parsing failed, force remains false.
  }

  if (body && typeof body === 'object' && body !== null) {
    const forceProvided = 'force' in body;
    const forceValue = body.force;

    if (forceProvided) {
      if (typeof forceValue === 'boolean') {
        force = forceValue;
      } else {
        // If 'force' is present but not a boolean, treat as invalid input for this endpoint's contract.
        // Since we cannot change the public API signature, we default to safe behavior (force=false)
        // but log the issue instead of throwing a client-facing error that might be swallowed.
        console.warn("[api/self-enhance/archaeology:POST] 'force' property provided but is not a boolean. Defaulting to force=false.");
      }
    }
  }

  try {
    const report = await runArchaeology(force);
    return NextResponse.json({ ok: true, report });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/archaeology:POST] Error running archaeology:", err);
    return NextResponse.json({ ok: false, error: "internal error — see server log" }, { status: 500 });
  }
}